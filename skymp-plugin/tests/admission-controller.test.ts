import { describe, expect, it } from "vitest";
import {
  ReferenceHttpSigner,
  type AdmissionBinding,
  type ReferenceHttpRequest,
  type ReferenceHttpTransport,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import {
  AdmissionController,
  SignedAdmissionChallengeClient,
  type AdmissionChallengeClient,
} from "../src/server/admission-controller.js";
import { SessionRegistry, type SessionResources } from "../src/server/session-registry.js";
import { createSafeLogger } from "../src/server/safe-log.js";
import type { SkyMpConnectionContext, SkyMpServerPort } from "../src/runtime/server-port.js";

const binding: AdmissionBinding = {
  bindingId: "01900000-0000-7000-8000-000000000001",
  character: { id: "01900000-0000-7000-8000-000000000002", displayName: "Dagmar" },
  expiresAt: "2030-01-01T00:00:00.000Z",
  eventStreamId: "01900000-0000-7000-8000-000000000003",
};

class ChallengeFailure extends Error {
  constructor(readonly code: string) { super(code); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

async function eventually(assertion: () => void): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { assertion(); return; } catch { await Promise.resolve(); }
  }
  assertion();
}

function createHarness(options: {
  rejectCode?: string;
  failFinalDisable?: boolean;
  failInitialDisable?: boolean;
  adoptBinding?: (binding: AdmissionBinding, actorReference: string) => AdmissionBinding;
} = {}) {
  let connectHandler: ((context: SkyMpConnectionContext) => Promise<void>) | undefined;
  let disconnectHandler: ((connectionId: string) => Promise<void>) | undefined;
  const messages: unknown[] = [];
  const disconnectReasons: string[] = [];
  const logs: string[] = [];
  const sync = deferred<SessionResources>();
  let eventCloses = 0;
  let actionCancels = 0;
  let synchronizationSignal: AbortSignal | undefined;
  let durableInputWasEnabled = false;
  let initialDisableAttempted = false;
  const registry = new SessionRegistry();

  const port: SkyMpServerPort = {
    onConnection: (handler) => { connectHandler = handler; },
    onDisconnect: (handler) => { disconnectHandler = handler; },
    onClientMessage: () => undefined,
    sendClientMessage: async (_connectionId, payload) => {
      if (
        options.failInitialDisable
        && !initialDisableAttempted
        && typeof payload === "object"
        && payload !== null
        && "type" in payload
        && payload.type === "veloria.durable-input.v1"
        && "enabled" in payload
        && payload.enabled === false
      ) {
        initialDisableAttempted = true;
        throw new Error("client_unavailable");
      }
      if (
        options.failFinalDisable
        && durableInputWasEnabled
        && typeof payload === "object"
        && payload !== null
        && "type" in payload
        && payload.type === "veloria.durable-input.v1"
        && "enabled" in payload
        && payload.enabled === false
      ) throw new Error("client_unavailable");
      messages.push(payload);
      if (
        typeof payload === "object"
        && payload !== null
        && "type" in payload
        && payload.type === "veloria.durable-input.v1"
        && "enabled" in payload
        && payload.enabled === true
      ) durableInputWasEnabled = true;
    },
    disconnect: async (_connectionId, reasonCode) => { disconnectReasons.push(reasonCode); },
    getWorldInstance: async () => "world:tamriel",
    isWithinInteractionRange: async () => false,
  };
  const challenges: AdmissionChallengeClient = {
    create: async () => ({
      schemaVersion: 1,
      challengeId: "01900000-0000-7000-8000-000000000010",
      deviceCode: "D".repeat(43),
      userCode: "ABCD-EFGH",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2030-01-01T00:00:00.000Z",
    }),
    redeem: async () => {
      if (options.rejectCode) throw new ChallengeFailure(options.rejectCode);
      return { schemaVersion: 1, status: "accepted", binding };
    },
  };
  const controller = new AdmissionController({
    port,
    challenges,
    registry,
    logger: createSafeLogger(logs.push.bind(logs)),
    adoptBinding: options.adoptBinding,
    synchronize: async (_session, signal) => {
      synchronizationSignal = signal;
      return sync.promise;
    },
    wait: async () => undefined,
  });

  return {
    start: () => controller.start(),
    beginConnect: async () => {
      await connectHandler?.({
        connectionId: "connection-1",
        connectionGuid: "76561198000000001",
        actorReference: "actor:7",
        worldInstance: "world:tamriel",
      });
    },
    connect: async () => {
      await connectHandler?.({
        connectionId: "connection-1",
        connectionGuid: "76561198000000001",
        actorReference: "actor:7",
        worldInstance: "world:tamriel",
      });
      await eventually(() => expect(states()).toContain("synchronizing"));
    },
    disconnect: async () => { await disconnectHandler?.("connection-1"); },
    finishSynchronization: () => sync.resolve({
      closeEventChannel: async () => { eventCloses += 1; },
      cancelPreparedActions: async () => { actionCancels += 1; },
    }),
    states,
    messages: () => messages,
    disconnectReasons: () => disconnectReasons,
    registry,
    cleanupCounts: () => ({ eventCloses, actionCancels }),
    synchronizationSignal: () => synchronizationSignal,
    pendingCount: () => controller.pendingAdmissionCount,
    stop: () => controller.stop(),
  };

  function states(): string[] {
    return logs.map((line) => JSON.parse(line) as { state?: string })
      .map((entry) => entry.state)
      .filter((state): state is string => state !== undefined);
  }
}

describe("AdmissionController", () => {
  it("adopts the signed redemption binding before retaining runtime authority", async () => {
    const adopted = { ...binding, character: { ...binding.character, displayName: "Canonical Dagmar" } };
    const calls: unknown[] = [];
    const harness = createHarness({
      adoptBinding: (candidate, actorReference) => {
        calls.push([candidate, actorReference]);
        return adopted;
      },
    });
    harness.start();
    await harness.connect();

    expect(calls).toEqual([[binding, "actor:7"]]);
    expect(harness.registry.get("connection-1")?.bindingId).toBe(adopted.bindingId);
    expect(harness.registry.get("connection-1")?.characterId).toBe(adopted.character.id);
  });

  it("does not become ready before approval and initial synchronization", async () => {
    const harness = createHarness();
    harness.start();
    await harness.connect();

    expect(harness.states()).toEqual(["starting", "connecting", "admitting", "synchronizing"]);
    expect(harness.registry.get("connection-1")?.state).toBe("synchronizing");
    expect(harness.messages()).toContainEqual({ type: "veloria.durable-input.v1", enabled: false });
    expect(harness.messages()).toContainEqual({
      type: "veloria.account-link.prompt.v1",
      schemaVersion: 1,
      userCode: "ABCD-EFGH",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(JSON.stringify(harness.messages())).not.toContain("D".repeat(43));
  });

  it("becomes ready only after synchronization completes", async () => {
    const harness = createHarness();
    harness.start();
    await harness.connect();
    harness.finishSynchronization();
    await eventually(() => expect(harness.registry.get("connection-1")?.state).toBe("ready"));

    expect(harness.states().at(-1)).toBe("ready");
    expect(harness.messages().at(-1)).toEqual({ type: "veloria.durable-input.v1", enabled: true });
    expect(harness.pendingCount()).toBe(0);
  });

  it("starts synchronization with a live lifecycle cancellation signal", async () => {
    const harness = createHarness();
    harness.start();
    await harness.connect();

    expect(harness.synchronizationSignal()?.aborted).toBe(false);
    await harness.disconnect();
    expect(harness.synchronizationSignal()?.aborted).toBe(true);
  });

  it("rejects an expired challenge without retaining a session", async () => {
    const harness = createHarness({ rejectCode: "challenge_expired" });
    harness.start();
    await connectExpectingRejection(harness);

    expect(harness.disconnectReasons()).toEqual(["admission_rejected"]);
    expect(harness.registry.size).toBe(0);
    expect(harness.pendingCount()).toBe(0);
    expect(harness.states()).toEqual(["starting", "connecting", "admitting", "rejected"]);
  });

  it("fails closed when durable input cannot be disabled before admission", async () => {
    const harness = createHarness({ failInitialDisable: true });
    harness.start();
    await harness.beginConnect();
    await eventually(() => expect(harness.disconnectReasons()).toContain("admission_rejected"));

    expect(harness.registry.size).toBe(0);
    expect(harness.pendingCount()).toBe(0);
  });

  it("handles repeated disconnect and shutdown cleanup idempotently", async () => {
    const harness = createHarness();
    harness.start();
    await harness.connect();
    harness.finishSynchronization();
    await eventually(() => expect(harness.registry.get("connection-1")?.state).toBe("ready"));

    await Promise.all([harness.disconnect(), harness.disconnect()]);
    await harness.stop();
    await harness.stop();

    expect(harness.registry.size).toBe(0);
    expect(harness.cleanupCounts()).toEqual({ eventCloses: 1, actionCancels: 1 });
    expect(harness.messages().at(-1)).toEqual({ type: "veloria.durable-input.v1", enabled: false });
  });

  it("still closes server resources when the disconnected client cannot be notified", async () => {
    const harness = createHarness({ failFinalDisable: true });
    harness.start();
    await harness.connect();
    harness.finishSynchronization();
    await eventually(() => expect(harness.registry.get("connection-1")?.state).toBe("ready"));

    await expect(harness.disconnect()).resolves.toBeUndefined();

    expect(harness.registry.size).toBe(0);
    expect(harness.cleanupCounts()).toEqual({ eventCloses: 1, actionCancels: 1 });
  });
});

describe("SignedAdmissionChallengeClient", () => {
  it("creates and redeems challenges through HMAC-signed internal requests", async () => {
    const requests: ReferenceHttpRequest[] = [];
    const responses = [
      {
        schemaVersion: 1,
        challengeId: "01900000-0000-7000-8000-000000000010",
        deviceCode: "D".repeat(43),
        userCode: "ABCD-EFGH",
        verificationUri: "https://account.kingdomsofveloria.com/link-game",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
      { schemaVersion: 1, status: "accepted", binding },
    ];
    const http: ReferenceHttpTransport = {
      request: async (request) => {
        requests.push(request);
        return { statusCode: requests.length === 1 ? 201 : 200, body: jsonBytes(responses.shift()) };
      },
    };
    const client = new SignedAdmissionChallengeClient({
      signer: new ReferenceHttpSigner({
        serverId: "01900000-0000-7000-8000-000000000099",
        keyVersion: "v1",
        secret: Buffer.alloc(32, 0x61),
        clock: { now: () => new Date("2026-08-09T12:00:00.000Z") },
        random: { nonce: () => `task-four-admission-nonce-${requests.length + 1}` },
      }),
      http,
    });

    const created = await client.create({ connectionGuid: "76561198000000001" });
    const redeemed = await client.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000001",
      actorReference: "actor:7",
    });

    expect(redeemed).toEqual({ schemaVersion: 1, status: "accepted", binding });
    expect(requests.map(({ method, target }) => ({ method, target }))).toEqual([
      { method: "POST", target: "/internal/skymp/v1/admission-challenges" },
      { method: "POST", target: "/internal/skymp/v1/admission-challenges/redeem" },
    ]);
    for (const request of requests) {
      expect(request.headers["x-kov-signature"]).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(request.headers["x-kov-server-id"]).toBe("01900000-0000-7000-8000-000000000099");
    }
    expect(JSON.parse(requests[1]!.body.toString("utf8"))).toEqual({
      schemaVersion: 1,
      deviceCode: "D".repeat(43),
      connectionGuid: "76561198000000001",
      actorReference: "actor:7",
    });
  });

  it("rejects an expanded challenge response", async () => {
    const http: ReferenceHttpTransport = {
      request: async () => ({
        statusCode: 201,
        body: jsonBytes({
          schemaVersion: 1,
          challengeId: "01900000-0000-7000-8000-000000000010",
          deviceCode: "D".repeat(43),
          userCode: "ABCD-EFGH",
          verificationUri: "https://account.kingdomsofveloria.com/link-game",
          expiresAt: "2030-01-01T00:00:00.000Z",
          requestSecret: "must-not-cross-boundary",
        }),
      }),
    };
    const client = new SignedAdmissionChallengeClient({
      signer: new ReferenceHttpSigner({
        serverId: "01900000-0000-7000-8000-000000000099",
        keyVersion: "v1",
        secret: Buffer.alloc(32, 0x61),
      }),
      http,
    });

    await expect(client.create({ connectionGuid: "76561198000000001" })).rejects.toThrow(
      "challenge_response_invalid",
    );
  });

  it("rejects a redemption body whose status disagrees with HTTP status", async () => {
    const http: ReferenceHttpTransport = {
      request: async () => ({ statusCode: 202, body: jsonBytes({
        schemaVersion: 1,
        status: "accepted",
        binding,
      }) }),
    };
    const client = new SignedAdmissionChallengeClient({
      signer: new ReferenceHttpSigner({
        serverId: "01900000-0000-7000-8000-000000000099",
        keyVersion: "v1",
        secret: Buffer.alloc(32, 0x61),
      }),
      http,
    });

    await expect(client.redeem({
      deviceCode: "D".repeat(43),
      connectionGuid: "76561198000000001",
      actorReference: "actor:7",
    })).rejects.toThrow("challenge_response_invalid");
  });
});

async function connectExpectingRejection(harness: ReturnType<typeof createHarness>): Promise<void> {
  harness.start();
  const connect = harness.connect();
  await eventually(() => expect(harness.disconnectReasons()).toContain("admission_rejected"));
  await connect.catch(() => undefined);
}

function jsonBytes(value: unknown): Uint8Array {
  return Buffer.from(JSON.stringify(value), "utf8");
}
