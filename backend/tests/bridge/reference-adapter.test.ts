import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { signAuthoritativeEventV1, type ChannelKeyProvider } from "../../src/bridge/events/event-mac.js";
import { signSnapshotV1 } from "../../src/bridge/events/snapshot-provider.js";
import {
  ReferenceHttpSigner,
  createReferenceSkyMpAdapter,
  type AuthoritativeEventHandler,
  type DurableSequenceStore,
  type PendingActionRecord,
  type PendingActionStore,
  type ReferenceEventConnection,
  type ReferenceEventTransport,
  type ReferenceHttpRequest,
  type ReferenceHttpResponse,
  type ReferenceHttpTransport,
} from "../../src/reference-skymp-adapter/index.js";

const serverId = "01989c90-0000-7000-8000-000000000001";
const bindingId = "01989c90-0000-7000-8000-000000000101";
const characterId = "01989c90-0000-7000-8000-000000000201";
const streamId = "01989c90-0000-7000-8000-000000000301";
const secret = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const channelSecret = Buffer.alloc(32, 0x63);
const now = new Date("2026-08-04T12:00:00.000Z");
const ticket = Buffer.alloc(32, 0x41).toString("base64url");

const ids = [
  "01989c90-0000-7000-8000-000000000401",
  "01989c90-0000-7000-8000-000000000402",
  "01989c90-0000-7000-8000-000000000403",
  "01989c90-0000-7000-8000-000000000404",
  "01989c90-0000-7000-8000-000000000405",
];

const channelKeys: ChannelKeyProvider = {
  async getChannelKeys() {
    return { current: { version: "channel-v1", secret: channelSecret } };
  },
};

function jsonResponse(statusCode: number, value: unknown): ReferenceHttpResponse {
  return { statusCode, body: Buffer.from(JSON.stringify(value), "utf8") };
}

class ScriptedHttp implements ReferenceHttpTransport {
  readonly requests: ReferenceHttpRequest[] = [];
  readonly steps: Array<(request: ReferenceHttpRequest) => Promise<ReferenceHttpResponse>> = [];

  async request(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse> {
    this.requests.push(request);
    const step = this.steps.shift();
    if (!step) throw new Error("unexpected_http_request");
    return await step(request);
  }
}

class MemoryDurableStore implements DurableSequenceStore {
  readonly cursors = new Map<string, string>();
  readonly writes: Array<{ streamId: string; sequence: string }> = [];

  async load(stream: string): Promise<string | undefined> {
    return this.cursors.get(stream);
  }

  async transact<TResult>(
    stream: string,
    operation: (transaction: undefined, currentSequence: string) => Promise<{
      result: TResult;
      appliedSequence?: string;
    }>,
  ): Promise<TResult> {
    const outcome = await operation(undefined, this.cursors.get(stream) ?? "0");
    if (outcome.appliedSequence !== undefined) {
      this.writes.push({ streamId: stream, sequence: outcome.appliedSequence });
      this.cursors.set(stream, outcome.appliedSequence);
    }
    return outcome.result;
  }
}

class MemoryPendingActionStore implements PendingActionStore {
  readonly records = new Map<string, PendingActionRecord>();

  async save(record: PendingActionRecord): Promise<void> {
    this.records.set(record.handle, { ...record, exactBody: Buffer.from(record.exactBody) });
  }

  async load(handle: string): Promise<PendingActionRecord | undefined> {
    const record = this.records.get(handle);
    return record ? { ...record, exactBody: Buffer.from(record.exactBody) } : undefined;
  }

  async delete(handle: string): Promise<void> { this.records.delete(handle); }
}

class SyntheticConnection implements ReferenceEventConnection {
  readonly sent: string[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];

  constructor(readonly onFrame: (frame: string | Uint8Array) => void | Promise<void>) {}

  async send(frame: string): Promise<void> { this.sent.push(frame); }
  async close(code?: number, reason?: string): Promise<void> { this.closes.push({ code, reason }); }
  async emit(frame: unknown): Promise<void> { await this.onFrame(JSON.stringify(frame)); }
}

class SyntheticEvents implements ReferenceEventTransport {
  readonly connections: SyntheticConnection[] = [];
  readonly opens: object[] = [];

  async connect(input: {
    target: string;
    headers: Readonly<Record<string, string>>;
    onFrame(frame: string | Uint8Array): void | Promise<void>;
  }): Promise<ReferenceEventConnection> {
    this.opens.push({ target: input.target, headers: input.headers });
    const connection = new SyntheticConnection(input.onFrame);
    this.connections.push(connection);
    return connection;
  }
}

function harness() {
  const http = new ScriptedHttp();
  const events = new SyntheticEvents();
  const durableStore = new MemoryDurableStore();
  let idIndex = 0;
  let nonceIndex = 0;
  const client = createReferenceSkyMpAdapter({
    serverId,
    keyVersion: "v1",
    requestSecret: secret,
    channelKeys,
    http,
    events,
    durableStore,
    pendingActions: new MemoryPendingActionStore(),
    clock: { now: () => new Date(now) },
    random: {
      nonce: () => `adapter-random-nonce-${String(++nonceIndex).padStart(4, "0")}`,
      uuidV7: () => ids[idIndex++]!,
    },
  });
  return { client, http, events, durableStore };
}

function admission() {
  return {
    bindingId,
    character: { id: characterId, displayName: "River of Ash" },
    expiresAt: "2026-08-04T12:05:00.000Z",
    eventStreamId: streamId,
  };
}

function admitStep(http: ScriptedHttp) {
  http.steps.push(async () => jsonResponse(200, admission()));
}

function channelStep(http: ScriptedHttp, credential = Buffer.alloc(32, 0x51).toString("base64url")) {
  http.steps.push(async () => jsonResponse(201, {
    credential,
    expiresAt: "2026-08-04T12:01:00.000Z",
    scopes: ["events:read", "events:ack"],
  }));
}

async function signedEvent(sequence: number) {
  return await signAuthoritativeEventV1({
    eventId: `01989c90-0000-7000-8000-${String(500 + sequence).padStart(12, "0")}`,
    streamId,
    sequence: String(sequence),
    schemaVersion: 1,
    eventType: "bridge.observation.accepted.v1",
    createdAt: new Date(now.getTime() + sequence * 1_000).toISOString(),
    payload: {
      version: 1,
      actionType: "bridge.observation.v1",
      aggregateVersion: String(sequence),
      bindingId,
      characterId,
      observationKind: "presence",
    },
  }, channelKeys);
}

async function signedEvents(first: number, last: number) {
  return await Promise.all(Array.from(
    { length: last - first + 1 },
    async (_value, index) => await signedEvent(first + index),
  ));
}

function recordingHandler(log: string[] = []): AuthoritativeEventHandler {
  return {
    async applyEvent(event) { log.push(`event:${event.sequence}`); },
    async applySnapshot(snapshot) { log.push(`snapshot:${snapshot.throughSequence}`); },
  };
}

describe("reference SkyMP HTTP signing", () => {
  it("reuses the Task 3 HMAC fixture and signs exact serialized bytes", async () => {
    const fixture = JSON.parse(await readFile(
      new URL("../fixtures/skymp-hmac-v1.json", import.meta.url), "utf8",
    )) as { secretBase64Url: string; vectors: Array<Record<string, string>> };
    const vector = fixture.vectors[1]!;
    const signer = new ReferenceHttpSigner({
      serverId: vector.serverId!,
      keyVersion: vector.keyVersion!,
      secret: Buffer.from(fixture.secretBase64Url, "base64url"),
      clock: { now: () => new Date(Number(vector.timestamp) * 1_000) },
      random: { nonce: () => vector.nonce! },
    });
    const body = Buffer.from(vector.bodyBase64!, "base64");
    const request = signer.sign(vector.method!, vector.normalizedTarget!, body);

    expect(request.body).toEqual(body);
    expect(request.headers["x-kov-signature"]).toBe(vector.signature);
    expect(request.headers["x-kov-nonce"]).toBe(vector.nonce);
  });

  it("uses a fresh unpredictable nonce for every signed request", () => {
    const signer = new ReferenceHttpSigner({ serverId, keyVersion: "v1", secret });
    const first = signer.sign("POST", "/internal/skymp/v1/actions", Buffer.from("{}"));
    const second = signer.sign("POST", "/internal/skymp/v1/actions", Buffer.from("{}"));
    expect(first.headers["x-kov-nonce"]).toMatch(/^[A-Za-z0-9_-]{32,}$/u);
    expect(second.headers["x-kov-nonce"]).not.toBe(first.headers["x-kov-nonce"]);
  });
});

describe("reference SkyMP admission and actions", () => {
  it("consumes an opaque ticket once and trusts only server-issued binding identities", async () => {
    const { client, http } = harness();
    admitStep(http);
    http.steps.push(async () => jsonResponse(403, { code: "admission_denied" }));

    await expect(client.admit(ticket, "actor:river-01")).resolves.toEqual(admission());
    await expect(client.admit(ticket, "actor:river-02")).rejects.toMatchObject({ code: "admission_denied" });
    expect(JSON.parse(http.requests[0]!.body.toString("utf8"))).toEqual({
      actorReference: "actor:river-01",
      ticket,
    });
  });

  it("generates UUIDv7 intent IDs once and retries response loss with identical bytes", async () => {
    const { client, http } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    let committedBody: Buffer | undefined;
    http.steps.push(async (request) => {
      committedBody = Buffer.from(request.body);
      throw new Error("synthetic_response_lost");
    });
    http.steps.push(async (request) => {
      const envelope = JSON.parse(request.body.toString("utf8")) as { correlationId: string };
      return jsonResponse(200, {
        version: 1,
        code: "accepted",
        actionType: "bridge.observation.v1",
        actionVersion: 1,
        correlationId: envelope.correlationId,
        result: { observed: true, aggregateVersion: "1" },
      });
    });

    await expect(client.submit(bindingId, {
      actionType: "bridge.observation.v1",
      actionVersion: 1,
      targets: [{ type: "world", reference: "world:veloria" }],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" },
    })).resolves.toMatchObject({ code: "accepted", result: { aggregateVersion: "1" } });

    const attempts = http.requests.filter((request) => request.target === "/internal/skymp/v1/actions");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.body).toEqual(committedBody);
    expect(attempts[1]!.body).toEqual(committedBody);
    expect(attempts[1]!.headers["x-kov-nonce"]).not.toBe(attempts[0]!.headers["x-kov-nonce"]);
    const envelope = JSON.parse(committedBody!.toString("utf8")) as Record<string, unknown>;
    expect(envelope).toMatchObject({
      bindingId,
      idempotencyKey: ids[0],
      correlationId: ids[1],
      observation: { actorReference: "actor:river-01" },
    });
    expect(envelope.idempotencyKey).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]+$/u);
    expect(envelope.correlationId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]+$/u);
  });

  it("reuses a prepared intent after two ambiguous response losses", async () => {
    const { client, http } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    const action = {
      actionType: "bridge.observation.v1" as const,
      actionVersion: 1 as const,
      targets: [{ type: "world" as const, reference: "world:veloria" }],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" as const },
    };
    const prepared = await client.prepare(bindingId, action);
    http.steps.push(
      async () => { throw new Error("synthetic_response_lost_one"); },
      async () => { throw new Error("synthetic_response_lost_two"); },
    );
    await expect(client.submit(bindingId, prepared)).rejects.toThrow("synthetic_response_lost_two");
    http.steps.push(async (request) => {
      const envelope = JSON.parse(request.body.toString("utf8")) as { correlationId: string };
      return jsonResponse(200, {
        version: 1,
        code: "accepted",
        actionType: "bridge.observation.v1",
        actionVersion: 1,
        correlationId: envelope.correlationId,
        result: { observed: true, aggregateVersion: "1" },
      });
    });
    await expect(client.submit(bindingId, prepared)).resolves.toMatchObject({ code: "accepted" });

    const attempts = http.requests.filter((request) => request.target === "/internal/skymp/v1/actions");
    expect(attempts).toHaveLength(3);
    expect(attempts[1]!.body).toEqual(attempts[0]!.body);
    expect(attempts[2]!.body).toEqual(attempts[0]!.body);
    expect(new Set(attempts.map((request) => request.headers["x-kov-nonce"])).size).toBe(3);
  });

  it("rejects client-supplied trusted IDs and actor identity fields before transport", async () => {
    const { client, http } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    const malicious = {
      actionType: "bridge.observation.v1",
      actionVersion: 1,
      targets: [],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" },
      idempotencyKey: ids[4],
      correlationId: ids[4],
      characterId,
      actorReference: "actor:forged",
    };
    await expect(client.submit(bindingId, malicious as never)).rejects.toMatchObject({ code: "action_invalid" });
    expect(http.requests).toHaveLength(1);
  });
});

describe("reference SkyMP authoritative event application", () => {
  it("validates event MACs and closes without applying or acknowledging a tampered event", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    const valid = await signedEvent(1);
    await events.connections[0]!.emit({ type: "event", version: 1, event: { ...valid, mac: Buffer.alloc(32, 0x7f).toString("base64url") } });

    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.sent).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("persists before ACK, suppresses duplicates, and pauses a gap for replay", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler(log));
    const connection = events.connections[0]!;
    const one = await signedEvent(1);
    http.steps.push(async () => jsonResponse(200, {
      version: 1,
      streamId,
      expectedSequence: "2",
      events: [await signedEvent(2)],
    }));
    await connection.emit({ type: "event", version: 1, event: one });
    await connection.emit({ type: "event", version: 1, event: one });
    await connection.emit({ type: "event", version: 1, event: await signedEvent(3) });
    await connection.emit({ type: "event", version: 1, event: await signedEvent(4) });

    expect(log).toEqual(["event:1"]);
    expect(durableStore.writes).toEqual([{ streamId, sequence: "1" }]);
    expect(connection.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "ack", version: 1, streamId, sequence: "1" },
      { type: "ack", version: 1, streamId, sequence: "1" },
      { type: "replay_request", version: 1, streamId, expectedSequence: "2" },
    ]);
    await connection.emit({ type: "event", version: 1, event: await signedEvent(2) });
    await connection.emit({ type: "event", version: 1, event: await signedEvent(3) });
    expect(log).toEqual(["event:1", "event:2", "event:3"]);
  });

  it("rejects a MAC-valid recovered event from another stream", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const otherStream = "01989c90-0000-7000-8000-000000000399";
    const crossStream = await signAuthoritativeEventV1({
      eventId: "01989c90-0000-7000-8000-000000000599",
      streamId: otherStream,
      sequence: "1",
      schemaVersion: 1,
      eventType: "bridge.observation.accepted.v1",
      createdAt: new Date(now.getTime() + 1_000).toISOString(),
      payload: {
        version: 1,
        actionType: "bridge.observation.v1",
        aggregateVersion: "1",
        bindingId,
        characterId,
        observationKind: "presence",
      },
    }, channelKeys);
    http.steps.push(async () => jsonResponse(200, {
      version: 1,
      streamId,
      expectedSequence: "1",
      events: [crossStream],
    }));
    await client.connectEvents(binding, recordingHandler(log));
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(log).toEqual([]);
    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("routes ordinary recovery through socket replay and ACKs only after durable application", async () => {
    const order: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    http.steps.push(async () => jsonResponse(200, {
      version: 1,
      streamId,
      expectedSequence: "1",
      events: [await signedEvent(1)],
    }));
    await client.connectEvents(binding, {
      async applyEvent(event) { order.push(`event:${event.sequence}`); },
      async applySnapshot(snapshot) { order.push(`snapshot:${snapshot.throughSequence}`); },
    });
    const connection = events.connections[0]!;
    const originalSend = connection.send.bind(connection);
    connection.send = async (frame: string) => {
      order.push(`ack:${durableStore.cursors.get(streamId) ?? "none"}`);
      await originalSend(frame);
    };
    await connection.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(order).toEqual(["ack:none"]);
    expect(connection.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "replay_request", version: 1, streamId, expectedSequence: "1" },
    ]);
    await connection.emit({ type: "event", version: 1, event: await signedEvent(1) });

    expect(order).toEqual(["ack:none", "event:1", "ack:1"]);
    expect(connection.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "replay_request", version: 1, streamId, expectedSequence: "1" },
      { type: "ack", version: 1, streamId, sequence: "1" },
    ]);
  });

  it("verifies and applies a signed snapshot, durably advances, then acknowledges recovery", async () => {
    const order: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const snapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, observations: 5 },
    }, channelKeys);
    http.steps.push(async (request) => {
      order.push("recovery:loaded");
      expect(request.method).toBe("GET");
      return jsonResponse(200, {
        version: 1,
        streamId,
        expectedSequence: "1",
        snapshot,
        events: [],
        recoveryId: ids[3],
        deliveredThroughSequence: "5",
        requiresAcknowledgement: true,
      });
    });
    http.steps.push(async (request) => {
      order.push("recovery:ack");
      expect(durableStore.cursors.get(streamId)).toBe("5");
      expect(JSON.parse(request.body.toString("utf8"))).toEqual({
        recoveryId: ids[3], streamId, throughSequence: "5", version: 1,
      });
      return jsonResponse(200, { version: 1, streamId, acknowledgedSequence: "5" });
    });
    http.steps.push(async (request) => {
      expect(request.target).toContain("expectedSequence=6");
      return jsonResponse(200, { version: 1, streamId, expectedSequence: "6", events: [] });
    });
    await client.connectEvents(binding, {
      async applyEvent(event) { order.push(`event:${event.sequence}`); },
      async applySnapshot(value) { order.push(`snapshot:${value.throughSequence}`); },
    });
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(order).toEqual(["recovery:loaded", "snapshot:5", "recovery:ack"]);
    expect(durableStore.writes).toEqual([{ streamId, sequence: "5" }]);
  });

  it("continues snapshot recovery through a full page, remainder, and empty terminal page", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const snapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, observations: 5 },
    }, channelKeys);
    const recoveryId = ids[3]!;
    const pages = [
      { expected: "1", delivered: "5", snapshot, events: [] },
      { expected: "6", delivered: "105", events: await signedEvents(6, 105) },
      { expected: "106", delivered: "107", events: await signedEvents(106, 107) },
    ];
    for (const page of pages) {
      http.steps.push(async (request) => {
        expect(request.target).toContain(`expectedSequence=${page.expected}`);
        return jsonResponse(200, {
          version: 1,
          streamId,
          expectedSequence: page.expected,
          ...(page.snapshot ? { snapshot: page.snapshot } : {}),
          events: page.events,
          recoveryId,
          deliveredThroughSequence: page.delivered,
          requiresAcknowledgement: true,
        });
      });
      http.steps.push(async (request) => {
        expect(JSON.parse(request.body.toString("utf8"))).toMatchObject({
          recoveryId, streamId, throughSequence: page.delivered,
        });
        return jsonResponse(200, {
          version: 1, streamId, acknowledgedSequence: page.delivered,
        });
      });
    }
    http.steps.push(async (request) => {
      expect(request.target).toContain("expectedSequence=108");
      return jsonResponse(200, { version: 1, streamId, expectedSequence: "108", events: [] });
    });
    await client.connectEvents(binding, recordingHandler(log));
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(log[0]).toBe("snapshot:5");
    expect(log.slice(1)).toEqual(Array.from({ length: 102 }, (_value, index) => `event:${index + 6}`));
    expect(durableStore.cursors.get(streamId)).toBe("107");
    expect(http.steps).toEqual([]);
  });

  it("requests every full ordinary socket replay page without overlapping", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "1", events: await signedEvents(1, 100),
    }));
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "101", events: await signedEvents(101, 105),
    }));
    await client.connectEvents(binding, recordingHandler(log));
    const connection = events.connections[0]!;
    await connection.emit({ type: "error", version: 1, code: "replay_gap" });
    for (const event of await signedEvents(1, 100)) {
      await connection.emit({ type: "event", version: 1, event });
    }
    for (const event of await signedEvents(101, 105)) {
      await connection.emit({ type: "event", version: 1, event });
    }

    expect(log).toHaveLength(105);
    expect(durableStore.cursors.get(streamId)).toBe("105");
    expect(connection.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "replay_request"))
      .toEqual([
        { type: "replay_request", version: 1, streamId, expectedSequence: "1" },
        { type: "replay_request", version: 1, streamId, expectedSequence: "101" },
      ]);
    expect(http.steps).toEqual([]);
  });

  it("resumes an acknowledged snapshot recovery from the durable cursor after reconnect", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const snapshot = await signSnapshotV1({
      schemaVersion: 1, streamId, throughSequence: "5", aggregateVersion: "5",
      payload: { version: 1, observations: 5 },
    }, channelKeys);
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "1", snapshot, events: [],
      recoveryId: ids[3], deliveredThroughSequence: "5", requiresAcknowledgement: true,
    }));
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, acknowledgedSequence: "5",
    }));
    http.steps.push(async () => { throw new Error("synthetic_disconnect_mid_recovery"); });
    await client.connectEvents(binding, recordingHandler(log));
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
    expect(durableStore.cursors.get(streamId)).toBe("5");

    channelStep(http, Buffer.alloc(32, 0x54).toString("base64url"));
    http.steps.push(async (request) => {
      expect(request.target).toContain("expectedSequence=6");
      return jsonResponse(200, {
        version: 1, streamId, expectedSequence: "6", events: [await signedEvent(6)],
        recoveryId: ids[3], deliveredThroughSequence: "6", requiresAcknowledgement: true,
      });
    });
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, acknowledgedSequence: "6",
    }));
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "7", events: [],
    }));
    await client.connectEvents(binding, recordingHandler(log));
    await events.connections[1]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(log).toEqual(["snapshot:5", "event:6"]);
    expect(durableStore.cursors.get(streamId)).toBe("6");
  });

  it("fails closed when a recovery page makes no durable progress", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    http.steps.push(async () => jsonResponse(200, {
      version: 1,
      streamId,
      expectedSequence: "1",
      events: [],
      recoveryId: ids[3],
      deliveredThroughSequence: "0",
      requiresAcknowledgement: true,
    }));
    await client.connectEvents(binding, recordingHandler());
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "snapshot_invalid" }]);
    expect(http.requests.filter((request) => request.target.includes("recovery/ack"))).toEqual([]);
  });

  it("reconnects from the durable cursor without duplicate aggregate mutation and closes the binding", async () => {
    const log: string[] = [];
    const { client, http, events } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http, Buffer.alloc(32, 0x52).toString("base64url"));
    const first = await client.connectEvents(binding, recordingHandler(log));
    await events.connections[0]!.emit({ type: "event", version: 1, event: await signedEvent(1) });
    await first.close();
    channelStep(http, Buffer.alloc(32, 0x53).toString("base64url"));
    await client.connectEvents(binding, recordingHandler(log));
    await events.connections[1]!.emit({ type: "event", version: 1, event: await signedEvent(1) });
    http.steps.push(async () => jsonResponse(200, { closed: true }));
    await client.close(bindingId);

    expect(log).toEqual(["event:1"]);
    expect(events.connections[1]!.closes).toEqual([{ code: 1000, reason: "binding_closed" }]);
    expect(http.requests.at(-1)?.target).toBe(`/internal/skymp/v1/connections/${bindingId}/close`);
  });
});
