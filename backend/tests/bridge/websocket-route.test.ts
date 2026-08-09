import { Writable } from "node:stream";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { createConnection, type AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeLoggerOptions } from "../../src/app.js";
import { AcknowledgementService, type AcknowledgementRepository } from "../../src/bridge/events/acknowledge.js";
import {
  ActiveChannelRegistry,
  SerializedChannelOperations,
} from "../../src/bridge/events/channel-session.js";
import type { ClaimedAuthoritativeEvent } from "../../src/bridge/events/claim-events.js";
import { ReplayService, type ReplayRepository } from "../../src/bridge/events/replay.js";
import type { SnapshotProvider } from "../../src/bridge/events/snapshot-provider.js";
import { ChannelCredentialError } from "../../src/bridge/security/channel-credentials.js";
import {
  createCleanupDispositionLatch,
  registerBridgeEventRoutes,
} from "../../src/routes/bridge-websocket.js";
import { LiveEventChannelRegistry } from "../../src/workers/outbox-dispatcher.js";
import type { ActiveSocketRegistry, ShutdownSocket } from "../../src/workers/worker-supervisor.js";

const serverId = "01989c70-0000-7000-8000-000000000001";
const socketPath = "/internal/skymp/v1/events/socket";
const credentialOne = "a".repeat(43);
const credentialTwo = "b".repeat(43);

class EmptyAcks implements AcknowledgementRepository {
  async getCursor(): Promise<bigint> { return 0n; }
  async reconcileAcknowledgement(): Promise<bigint> { return 0n; }
  async releaseClaims(): Promise<void> {}
}

class RecordingAcks extends EmptyAcks {
  readonly releases: Array<"retry" | "shutdown"> = [];
  override async releaseClaims(input: { disposition: "retry" | "shutdown" }): Promise<void> {
    this.releases.push(input.disposition);
  }
}

class EmptyReplay implements ReplayRepository {
  async canConsume(): Promise<boolean> { return true; }
  async getCursor(): Promise<bigint> { return 0n; }
  async readPage(input: { expectedSequence: bigint }): Promise<{ events: []; nextSequence: bigint }> {
    return { events: [], nextSequence: input.expectedSequence };
  }
  async listConsumerStreams(): Promise<[]> { return []; }
}

class BlockingReplay extends EmptyReplay {
  #release!: () => void;
  #started!: () => void;
  readonly started = new Promise<void>((resolve) => { this.#started = resolve; });
  readonly gate = new Promise<void>((resolve) => { this.#release = resolve; });
  release(): void { this.#release(); }
  override async readPage(input: { expectedSequence: bigint }): Promise<{ events: []; nextSequence: bigint }> {
    this.#started();
    await this.gate;
    return { events: [], nextSequence: input.expectedSequence };
  }
}

class CapturingSocketRegistry {
  socket: ShutdownSocket | undefined;
  track(socket: ShutdownSocket): () => void {
    this.socket = socket;
    return () => { if (this.socket === socket) this.socket = undefined; };
  }
}

class OneTimeCredentials {
  readonly available = new Set([credentialOne, credentialTwo]);
  readonly reserved = new Set<string>();
  readonly consumed: string[] = [];

  async reserve(input: { credential: string; serverId: string; environment: "test" | "production" }) {
    if (input.serverId !== serverId || !this.available.has(input.credential) || this.reserved.has(input.credential)) {
      throw new ChannelCredentialError();
    }
    this.reserved.add(input.credential);
    let active = true;
    const authenticated = { serverId, environment: input.environment, scopes: ["events:read", "events:ack"] as const };
    return {
      ...authenticated,
      commit: async () => {
        if (!active || !this.reserved.delete(input.credential) || !this.available.delete(input.credential)) {
          throw new ChannelCredentialError();
        }
        active = false;
        this.consumed.push(input.credential);
        return authenticated;
      },
      release: async () => {
        if (!active) return;
        active = false;
        this.reserved.delete(input.credential);
      },
    };
  }
}

class DeferredFirstCredential extends OneTimeCredentials {
  #release!: () => void;
  #gate = new Promise<void>((resolve) => { this.#release = resolve; });
  #started!: () => void;
  readonly started = new Promise<void>((resolve) => { this.#started = resolve; });
  #calls = 0;

  release(): void { this.#release(); }

  override async reserve(input: { credential: string; serverId: string; environment: "test" | "production" }) {
    this.#calls += 1;
    if (this.#calls === 1) {
      this.#started();
      await this.#gate;
    }
    return super.reserve(input);
  }
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function routeApp(
  credentials = new OneTimeCredentials(),
  registry = new ActiveChannelRegistry(1),
  overrides: {
    acknowledgements?: AcknowledgementService;
    replay?: ReplayService;
    socketRegistry?: ActiveSocketRegistry;
    liveChannels?: LiveEventChannelRegistry;
  } = {},
) {
  const app = Fastify({ logger: false });
  apps.push(app);
  await registerBridgeEventRoutes(app, {
    mode: "test",
    clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
    credentials,
    acknowledgements: overrides.acknowledgements ?? new AcknowledgementService(new EmptyAcks()),
    replay: overrides.replay ?? new ReplayService(new EmptyReplay()),
    registry,
    socketRegistry: overrides.socketRegistry,
    liveChannels: overrides.liveChannels,
  });
  await app.ready();
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, credentials };
}

function upgradeContext(credential: string) {
  const headers = {
    authorization: `BridgeChannel ${credential}`,
    "x-kov-server-id": serverId,
  };
  return {
    headers,
    rawHeaders: ["authorization", headers.authorization, "x-kov-server-id", serverId],
  };
}

type InjectedSocket = Awaited<ReturnType<FastifyInstance["injectWS"]>>;
const require = createRequire(import.meta.url);
const websocketModule = require.resolve("ws", { paths: [dirname(require.resolve("@fastify/websocket"))] });
const WebSocketClient = require(websocketModule) as new (
  address: string,
  options: { headers?: Record<string, string> },
) => InjectedSocket;

function beginConnection(app: FastifyInstance, credential?: string): {
  socket: InjectedSocket;
  opened: Promise<InjectedSocket>;
} {
  const address = app.server.address() as AddressInfo;
  const headers = credential === undefined ? { "x-kov-server-id": serverId } : upgradeContext(credential).headers;
  const socket = new WebSocketClient(`ws://127.0.0.1:${address.port}${socketPath}`, { headers });
  const opened = new Promise<InjectedSocket>((resolve, reject) => {
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
  return { socket, opened };
}

function connect(app: FastifyInstance, credential?: string): Promise<InjectedSocket> {
  return beginConnection(app, credential).opened;
}

async function connectAfterSlotRelease(app: FastifyInstance, credential: string): Promise<InjectedSocket> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await connect(app, credential);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("429")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("channel slot was not released");
}

function nextMessage(socket: InjectedSocket): Promise<string> {
  return new Promise((resolve) => socket.once("message", (value) => resolve(value.toString())));
}

function nextClose(socket: InjectedSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
}

describe("SkyMP WebSocket route", () => {
  it("does not consume a credential for ordinary HTTP or a failed upgrade, then accepts the real WebSocket path", async () => {
    const { app, credentials } = await routeApp();
    const ordinary = await app.inject({ method: "GET", url: socketPath, headers: upgradeContext(credentialOne).headers });
    expect(ordinary.statusCode).not.toBe(101);
    await expect(connect(app)).rejects.toThrow("Unexpected server response: 401");
    expect(credentials.consumed).toEqual([]);

    const socket = await connect(app, credentialOne);
    const message = nextMessage(socket);
    socket.send(JSON.stringify({ type: "heartbeat", version: 1, sentAt: "2026-08-04T12:00:00.000Z" }));
    await expect(message).resolves.toBe(JSON.stringify({
      type: "heartbeat", version: 1, sentAt: "2026-08-04T12:00:00.000Z",
    }));
    expect(credentials.consumed).toEqual([credentialOne]);
    socket.close();
  });

  it("rejects a syntactically present invalid credential before the WebSocket upgrade is accepted", async () => {
    const { app, credentials } = await routeApp();
    await expect(connect(app, "c".repeat(43))).rejects.toThrow("Unexpected server response: 401");
    expect(credentials.consumed).toEqual([]);
  });

  it("does not consume a valid credential when the protocol handshake itself is malformed", async () => {
    const { app, credentials } = await routeApp();
    const address = app.server.address() as AddressInfo;
    const response = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(address.port, "127.0.0.1");
      let received = "";
      socket.setEncoding("utf8");
      socket.once("connect", () => socket.write([
        `GET ${socketPath} HTTP/1.1`,
        `Host: 127.0.0.1:${address.port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: malformed",
        `Authorization: BridgeChannel ${credentialOne}`,
        `x-kov-server-id: ${serverId}`,
        "",
        "",
      ].join("\r\n")));
      socket.on("data", (chunk: string) => { received += chunk; });
      socket.once("end", () => resolve(received));
      socket.once("error", reject);
    });
    expect(response).toContain("HTTP/1.1 400 Bad Request");
    expect(credentials.consumed).toEqual([]);
    const accepted = await connect(app, credentialOne);
    await expect.poll(() => credentials.consumed).toEqual([credentialOne]);
    accepted.close();
  });

  it("enforces the per-server connection limit without consuming the rejected credential or leaking a slot", async () => {
    const { app, credentials } = await routeApp();
    const first = await connect(app, credentialOne);
    await expect.poll(() => credentials.consumed).toEqual([credentialOne]);
    await expect(connect(app, credentialTwo)).rejects.toThrow("Unexpected server response: 429");
    expect(credentials.consumed).toEqual([credentialOne]);

    const firstClosed = nextClose(first);
    first.close();
    await firstClosed;
    const replacement = await connect(app, credentialTwo);
    await expect.poll(() => credentials.consumed).toEqual([credentialOne, credentialTwo]);
    replacement.close();
  });

  it("does not leak a slot or reusable credential when peer disconnect races credential consumption", async () => {
    const credentials = new DeferredFirstCredential();
    const { app } = await routeApp(credentials);
    const interrupted = beginConnection(app, credentialOne);
    await credentials.started;
    interrupted.socket.terminate();
    await expect(interrupted.opened).rejects.toThrow();
    credentials.release();
    await expect.poll(() => [...credentials.reserved]).toEqual([]);
    expect(credentials.consumed).toEqual(
      credentials.available.has(credentialOne) ? [] : [credentialOne],
    );
    const replacement = await connectAfterSlotRelease(app, credentialTwo);
    await expect.poll(() => credentials.consumed.at(-1)).toBe(credentialTwo);
    replacement.close();
  });

  it("keeps the first observed cleanup disposition", () => {
    const latch = createCleanupDispositionLatch();

    expect(latch("retry")).toBe("retry");
    expect(latch("shutdown")).toBe("retry");
  });

  it("releases claims once when peer failure and supervisor shutdown race", async () => {
    const acknowledgements = new RecordingAcks();
    const replay = new BlockingReplay();
    const socketRegistry = new CapturingSocketRegistry();
    const liveChannels = new LiveEventChannelRegistry();
    const { app } = await routeApp(new OneTimeCredentials(), new ActiveChannelRegistry(1), {
      acknowledgements: new AcknowledgementService(acknowledgements),
      replay: new ReplayService(replay),
      socketRegistry: socketRegistry as never,
      liveChannels,
    });
    const socket = await connect(app, credentialOne);
    await expect.poll(() => liveChannels.serverIds()).toEqual([serverId]);
    const claim: ClaimedAuthoritativeEvent = {
      event: {
        eventId: "01989c70-0000-7000-8000-000000000901",
        streamId: "01989c70-0000-7000-8000-000000000902",
        sequence: "1",
        schemaVersion: 1,
        eventType: "bridge.observation.accepted.v1",
        createdAt: "2026-08-04T12:00:00.000Z",
        payload: { version: 1, actionType: "bridge.observation.v1", aggregateVersion: "1",
          bindingId: "01989c70-0000-7000-8000-000000000903",
          characterId: "01989c70-0000-7000-8000-000000000904", observationKind: "presence" },
        payloadSha256: "a".repeat(64),
        keyVersion: "channel-v1",
        mac: Buffer.alloc(32, 1).toString("base64url"),
      },
      leaseOwner: "01989c70-0000-7000-8000-000000000905",
      leaseToken: "01989c70-0000-7000-8000-000000000906",
      leaseExpiresAt: new Date("2026-08-04T12:01:00.000Z"),
      deliveryAttempts: 1,
    };
    await liveChannels.deliver(serverId, [claim]);
    socket.send(JSON.stringify({
      type: "replay_request", version: 1, streamId: claim.event.streamId, expectedSequence: "1",
    }));
    await replay.started;

    const peerClosed = nextClose(socket);
    socket.terminate();
    await peerClosed;
    const shutdown = socketRegistry.socket!.close(1013, "temporarily_unavailable");
    replay.release();
    await shutdown;

    expect(acknowledgements.releases).toHaveLength(1);
    expect(["retry", "shutdown"]).toContain(acknowledgements.releases[0]);
  });

  it("accepts forwarded HTTPS only from a trusted proxy", async () => {
    const app = Fastify({ logger: false, trustProxy: ["10.0.0.0/8"] });
    apps.push(app);
    await registerBridgeEventRoutes(app, {
      mode: "production",
      clock: { now: () => new Date() },
      credentials: new OneTimeCredentials(),
      acknowledgements: new AcknowledgementService(new EmptyAcks()),
      replay: new ReplayService(new EmptyReplay()),
    });
    const url = "/internal/skymp/v1/events?streamId=01989c70-0000-7000-8000-000000000101&expectedSequence=1";
    const trusted = await app.inject({ method: "GET", url, remoteAddress: "10.1.2.3", headers: { "x-forwarded-proto": "https" } });
    const untrusted = await app.inject({ method: "GET", url, remoteAddress: "203.0.113.8", headers: { "x-forwarded-proto": "https" } });
    expect(trusted.statusCode).toBe(401);
    expect(untrusted.statusCode).toBe(426);
  });

  it("continues and explicitly acknowledges durable snapshot recovery over authenticated HTTP", async () => {
    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook("preValidation", async (request) => {
      Object.defineProperty(request, "skyMpServer", {
        value: { id: serverId },
        enumerable: false,
      });
    });
    const acknowledgements: object[] = [];
    const snapshots = {
      recover: async () => { throw new Error("unexpected_recover"); },
      continueRecovery: async () => ({
        events: [],
        recoveryId: "01989c70-0000-7000-8000-000000000901",
        deliveredThroughSequence: "105",
        requiresAcknowledgement: true as const,
      }),
      acknowledge: async (input: object) => {
        acknowledgements.push(input);
        return "105";
      },
    } as unknown as SnapshotProvider;
    await registerBridgeEventRoutes(app, {
      mode: "test",
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      credentials: new OneTimeCredentials(),
      acknowledgements: new AcknowledgementService(new EmptyAcks()),
      replay: new ReplayService(new EmptyReplay()),
      snapshots,
    });
    const streamId = "01989c70-0000-7000-8000-000000000101";
    const page = await app.inject({
      method: "GET",
      url: `/internal/skymp/v1/events?streamId=${streamId}&expectedSequence=106`,
    });
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({
      recoveryId: "01989c70-0000-7000-8000-000000000901",
      deliveredThroughSequence: "105",
      requiresAcknowledgement: true,
    });
    const ack = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/events/recovery/ack",
      headers: { "content-type": "application/json" },
      payload: {
        version: 1,
        recoveryId: "01989c70-0000-7000-8000-000000000901",
        streamId,
        throughSequence: "105",
      },
    });
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toEqual({ version: 1, streamId, acknowledgedSequence: "105" });
    expect(acknowledgements).toEqual([expect.objectContaining({
      serverId,
      streamId,
      recoveryId: "01989c70-0000-7000-8000-000000000901",
      throughSequence: "105",
    })]);
  });
});

describe("serialized channel operations", () => {
  it("runs resume and incoming frames one at a time in arrival order", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const operations = new SerializedChannelOperations(() => { throw new Error("unexpected"); });
    const resume = operations.enqueue(async () => { order.push("resume:start"); await gate; order.push("resume:end"); });
    const frame = operations.enqueue(() => { order.push("frame"); });
    await Promise.resolve();
    expect(order).toEqual(["resume:start"]);
    release();
    await Promise.all([resume, frame]);
    expect(order).toEqual(["resume:start", "resume:end", "frame"]);
  });

  it("handles a rejection once and prevents later operations", async () => {
    const failures: unknown[] = [];
    const calls: string[] = [];
    const operations = new SerializedChannelOperations((error) => { failures.push(error); });
    await Promise.all([
      operations.enqueue(() => { throw new Error("boom"); }),
      operations.enqueue(() => { calls.push("after"); }),
    ]);
    expect(failures).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

describe("bridge logger redaction", () => {
  it("redacts the request target and authorization through the actual Fastify logger", async () => {
    let output = "";
    const stream = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } });
    const app = Fastify({ logger: { ...bridgeLoggerOptions, stream } });
    apps.push(app);
    app.get("/probe", async (request) => {
      request.log.info({ req: { url: request.url, headers: request.headers } }, "probe");
      return { ok: true };
    });
    await app.inject({ method: "GET", url: "/probe?credential=top-secret", headers: { authorization: "Bearer hidden" } });
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("top-secret");
    expect(output).not.toContain("Bearer hidden");
  });
});
