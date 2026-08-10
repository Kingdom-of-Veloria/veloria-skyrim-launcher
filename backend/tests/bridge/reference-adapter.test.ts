import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { signAuthoritativeEventV1, type ChannelKeyProvider } from "../../src/bridge/events/event-mac.js";
import { signSnapshotV1 } from "../../src/bridge/events/snapshot-provider.js";
import { EventApplier, RetainedAuthoritativeWallet } from "../../src/reference-skymp-adapter/event-applier.js";
import { ActionClient, BindingScopedActionClient } from "../../src/reference-skymp-adapter/action-client.js";
import { AdmissionClient, type RetainedAdmissionBinding } from "../../src/reference-skymp-adapter/admission-client.js";
import {
  ReferenceHttpSigner,
  createReferenceSkyMpAdapter,
  type AuthoritativeEventHandler,
  type DurableSequenceStore,
  type DurableStreamPosition,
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

const terminalUnparseableResponses = [
  [400, "empty", ""],
  [400, "malformed JSON", "{"],
  [400, "HTML", "<!doctype html><title>Bad Request</title>"],
  [413, "empty", ""],
  [413, "malformed JSON", "{"],
  [413, "HTML", "<!doctype html><title>Payload Too Large</title>"],
  [415, "empty", ""],
  [415, "malformed JSON", "{"],
  [415, "HTML", "<!doctype html><title>Unsupported Media Type</title>"],
] as const;

const retryableUnparseableResponses = [
  [429, "empty", ""],
  [429, "malformed JSON", "{"],
  [429, "HTML", "<!doctype html><title>Too Many Requests</title>"],
  [503, "empty", ""],
  [503, "malformed JSON", "{"],
  [503, "HTML", "<!doctype html><title>Service Unavailable</title>"],
] as const;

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
  readonly identities = new Map<string, string>();
  readonly writes: Array<{ streamId: string; sequence: string }> = [];

  async load(stream: string): Promise<DurableStreamPosition | undefined> {
    const sequence = this.cursors.get(stream);
    return sequence === undefined ? undefined : {
      sequence,
      ...(this.identities.get(stream) ? { identitySha256: this.identities.get(stream) } : {}),
    };
  }

  async transact<TResult>(
    stream: string,
    operation: (transaction: undefined, currentPosition: DurableStreamPosition) => Promise<{
      result: TResult;
      appliedPosition?: DurableStreamPosition;
    }>,
  ): Promise<TResult> {
    const currentSequence = this.cursors.get(stream) ?? "0";
    const identitySha256 = this.identities.get(stream);
    const outcome = await operation(undefined, {
      sequence: currentSequence,
      ...(identitySha256 ? { identitySha256 } : {}),
    });
    if (outcome.appliedPosition !== undefined) {
      this.writes.push({ streamId: stream, sequence: outcome.appliedPosition.sequence });
      this.cursors.set(stream, outcome.appliedPosition.sequence);
      if (outcome.appliedPosition.identitySha256) {
        this.identities.set(stream, outcome.appliedPosition.identitySha256);
      }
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
  const pendingActions = new MemoryPendingActionStore();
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
    pendingActions,
    clock: { now: () => new Date(now) },
    random: {
      nonce: () => `adapter-random-nonce-${String(++nonceIndex).padStart(4, "0")}`,
      uuidV7: () => ids[idIndex++]!,
    },
  });
  return { client, http, events, durableStore, pendingActions };
}

function trustedActionHarness() {
  const http = new ScriptedHttp();
  const pendingActions = new MemoryPendingActionStore();
  const bindings = new Map<string, RetainedAdmissionBinding>();
  let idIndex = 0;
  let nonceIndex = 0;
  const random = {
    nonce: () => `adapter-random-nonce-${String(++nonceIndex).padStart(4, "0")}`,
    uuidV7: () => ids[idIndex++]!,
  };
  const signer = new ReferenceHttpSigner({
    serverId,
    keyVersion: "v1",
    secret,
    clock: { now: () => new Date(now) },
    random,
  });
  return {
    admission: new AdmissionClient({ signer, http, bindings }),
    http,
    pendingActions,
    openSession(): BindingScopedActionClient {
      const retainedBinding = [...bindings.values()][0];
      if (!retainedBinding || bindings.size !== 1) throw new Error("binding_session_fixture_invalid");
      return new BindingScopedActionClient({
        signer,
        http,
        random,
        clock: { now: () => new Date(now) },
        binding: retainedBinding,
        pendingActions,
      });
    },
    retainedAuthorityForTest(): RetainedAdmissionBinding {
      const retainedBinding = [...bindings.values()][0];
      if (!retainedBinding || bindings.size !== 1) throw new Error("binding_session_fixture_invalid");
      return retainedBinding;
    },
  };
}

function compileTimeEconomyCommandBoundary(session: BindingScopedActionClient): void {
  // @ts-expect-error A binding selector is not part of the public economy command API.
  void session.createEconomyTransferEnvelope(bindingId, {
    targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
  });
  void session.createEconomyTransferEnvelope({
    targetActorReference: "actor:ember-02",
    worldInstance: "world:veloria",
    amountMinor: "100",
    // @ts-expect-error Source authority cannot be supplied by an action caller.
    sourceActorReference: "actor:forged-source",
  });
}
void compileTimeEconomyCommandBoundary;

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

async function signedEconomyEvent(
  eventSequence: number,
  walletVersion: string,
  balanceMinor: string,
  intendedCharacterId = characterId,
  overrides: Partial<{
    amountMinor: string;
    direction: "debit" | "credit";
    transactionId: string;
  }> = {},
) {
  return await signAuthoritativeEventV1({
    eventId: `01989c90-0000-7000-8000-${String(700 + eventSequence).padStart(12, "0")}`,
    streamId,
    sequence: String(eventSequence),
    schemaVersion: 1,
    eventType: "economy.transfer.committed.v1",
    createdAt: new Date(now.getTime() + eventSequence * 1_000).toISOString(),
    payload: {
      version: 1,
      actionType: "economy.transfer.v1",
      aggregateVersion: String(eventSequence),
      amountMinor: overrides.amountMinor ?? "100",
      balanceMinor,
      characterId: intendedCharacterId,
      direction: overrides.direction ?? "debit",
      transactionId: overrides.transactionId ?? "01989c90-0000-7000-8000-000000000799",
      walletVersion,
    },
  }, channelKeys);
}

async function signedCharacterSnapshot(
  throughSequence: string,
  walletVersion: string,
  balanceMinor: string,
  intendedCharacterId = characterId,
) {
  return await signSnapshotV1({
    schemaVersion: 1,
    streamId,
    throughSequence,
    aggregateVersion: throughSequence,
    payload: {
      version: 1,
      snapshotType: "character.state.snapshot.v1",
      characterId: intendedCharacterId,
      wallet: { balanceMinor, walletVersion },
      inventory: { inventoryVersion: "1", stacks: [] },
      streamSequence: throughSequence,
      generatedAt: now.toISOString(),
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
  it("adopts a binding already verified by the signed device-code redemption flow", () => {
    const { client, http } = harness();
    const verified = admission();

    const adopted = client.adoptAdmission(verified, "actor:river-01");
    expect(adopted).toEqual(verified);
    expect(client.adoptAdmission(verified, "actor:river-01")).toBe(adopted);
    expect(() => client.adoptAdmission(verified, "actor:forged")).toThrow("binding_already_retained");
    expect(client.economy(adopted)).toBeDefined();
    expect(client.inventory(adopted)).toBeDefined();
    expect(http.requests).toEqual([]);
  });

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

  it("retains exact observation bytes across ambiguous network, 429, and 503 failures", async () => {
    const { client, http, pendingActions } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    const prepared = await client.prepare(bindingId, {
      actionType: "bridge.observation.v1",
      actionVersion: 1,
      targets: [{ type: "world", reference: "world:veloria" }],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" },
    });
    const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
    http.steps.push(
      async () => { throw new Error("synthetic_response_lost_one"); },
      async () => { throw new Error("synthetic_response_lost_two"); },
      async () => jsonResponse(429, { code: "rate_limited" }),
      async () => jsonResponse(503, { code: "temporarily_unavailable" }),
    );

    await expect(client.submit(bindingId, prepared)).rejects.toThrow("synthetic_response_lost_two");
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
    await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({ code: "rate_limited", statusCode: 429 });
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
    await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({
      code: "temporarily_unavailable", statusCode: 503,
    });
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);

    const attempts = http.requests.filter((request) => request.target === "/internal/skymp/v1/actions");
    expect(attempts.map((request) => request.body)).toEqual([exactBody, exactBody, exactBody, exactBody]);
    expect(new Set(attempts.map((request) => request.headers["x-kov-nonce"])).size).toBe(4);
    expect(new Set(attempts.map((request) => request.headers["x-kov-signature"])).size).toBe(4);
  });

  it.each([
    [400, "request_invalid"],
    [413, "request_too_large"],
    [415, "unsupported_media_type"],
  ])("clears generic observation pending state after terminal HTTP %i", async (statusCode, code) => {
    const { client, http, pendingActions } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    const prepared = await client.prepare(bindingId, {
      actionType: "bridge.observation.v1",
      actionVersion: 1,
      targets: [{ type: "world", reference: "world:veloria" }],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" },
    });
    const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
    http.steps.push(async () => jsonResponse(statusCode, { code }));

    await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({ code, statusCode });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
    expect(http.requests.at(-1)?.body).toEqual(exactBody);
  });

  it.each(terminalUnparseableResponses)(
    "clears generic observation pending state after terminal HTTP %i with body kind: %s",
    async (statusCode, _bodyKind, body) => {
      const { client, http, pendingActions } = harness();
      admitStep(http);
      await client.admit(ticket, "actor:river-01");
      const prepared = await client.prepare(bindingId, {
        actionType: "bridge.observation.v1",
        actionVersion: 1,
        targets: [{ type: "world", reference: "world:veloria" }],
        worldInstance: "world:veloria",
        observedAt: now.toISOString(),
        intent: { observationKind: "presence" },
      });
      const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
      http.steps.push(async () => ({ statusCode, body: Buffer.from(body, "utf8") }));

      await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({
        code: "response_invalid", statusCode,
      });
      expect(pendingActions.records.has(prepared.handle)).toBe(false);
      expect(http.requests.at(-1)?.body).toEqual(exactBody);
    },
  );

  it.each(retryableUnparseableResponses)(
    "retains generic observation pending state after retryable HTTP %i with body kind: %s",
    async (statusCode, _bodyKind, body) => {
      const { client, http, pendingActions } = harness();
      admitStep(http);
      await client.admit(ticket, "actor:river-01");
      const prepared = await client.prepare(bindingId, {
        actionType: "bridge.observation.v1",
        actionVersion: 1,
        targets: [{ type: "world", reference: "world:veloria" }],
        worldInstance: "world:veloria",
        observedAt: now.toISOString(),
        intent: { observationKind: "presence" },
      });
      const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
      http.steps.push(async () => ({ statusCode, body: Buffer.from(body, "utf8") }));

      await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({
        code: "response_invalid", statusCode,
      });
      expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
      expect(http.requests.at(-1)?.body).toEqual(exactBody);
    },
  );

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

  it("builds an economy envelope from retained source authority and retries its exact bytes", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();

    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02",
      worldInstance: "world:veloria",
      amountMinor: "100",
    });
    const retained = pendingActions.records.get(prepared.handle);
    const expectedBody = Buffer.from(
      `{"actionType":"economy.transfer.v1","actionVersion":1,"bindingId":"${bindingId}",` +
      `"contractVersion":1,"correlationId":"${ids[1]}","idempotencyKey":"${ids[0]}",` +
      `"intent":{"amountMinor":"100"},"observation":{"actorReference":"actor:river-01",` +
      `"observedAt":"${now.toISOString()}","worldInstance":"world:veloria"},` +
      `"targets":[{"reference":"actor:ember-02","type":"actor"}]}`,
      "utf8",
    );
    expect(retained).toEqual({
      handle: ids[0], bindingId, correlationId: ids[1], exactBody: expectedBody,
    });

    http.steps.push(
      async (request) => {
        expect(request.body).toEqual(expectedBody);
        throw new Error("synthetic_response_lost");
      },
      async (request) => {
        expect(request.body).toEqual(expectedBody);
        return jsonResponse(200, {
          version: 1,
          code: "accepted",
          actionType: "economy.transfer.v1",
          actionVersion: 1,
          correlationId: ids[1],
          result: {
            transactionId: ids[2], amountMinor: "100", balanceMinor: "400", walletVersion: "2",
          },
        });
      },
    );
    await expect(actions.submit(prepared)).resolves.toMatchObject({
      actionType: "economy.transfer.v1",
      code: "accepted",
      result: { amountMinor: "100", balanceMinor: "400", walletVersion: "2" },
    });
    const attempts = http.requests.filter((request) => request.target === "/internal/skymp/v1/actions");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.body).toEqual(attempts[0]!.body);
    expect(attempts[1]!.headers["x-kov-nonce"]).not.toBe(attempts[0]!.headers["x-kov-nonce"]);
  });

  it.each([
    ["sourceActorReference", "actor:forged-source"],
    ["sourceCharacterId", characterId],
    ["targetCharacterId", "01989c90-0000-7000-8000-000000000299"],
    ["balanceMinor", "999999"],
    ["idempotencyKey", ids[4]],
    ["bindingId", "01989c90-0000-7000-8000-000000000199"],
  ])("rejects an economy caller supplied %s before creating pending state", async (field, value) => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    await expect(actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02",
      worldInstance: "world:veloria",
      amountMinor: "100",
      [field]: value,
    } as never)).rejects.toMatchObject({ code: "action_invalid" });
    expect(pendingActions.records.size).toBe(0);
    expect(http.requests).toHaveLength(1);
  });

  it("rejects a positional binding selector instead of switching retained source authority", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    await expect((actions.createEconomyTransferEnvelope as unknown as (
      selectedBindingId: string,
      command: { targetActorReference: string; worldInstance: string; amountMinor: string },
    ) => Promise<unknown>)("01989c90-0000-7000-8000-000000000199", {
      targetActorReference: "actor:ember-02",
      worldInstance: "world:veloria",
      amountMinor: "100",
    })).rejects.toMatchObject({ code: "action_invalid" });
    expect(pendingActions.records.size).toBe(0);
    expect(http.requests).toHaveLength(1);
  });

  it("copies retained binding authority into runtime-private session state", async () => {
    const {
      admission: admissions, http, pendingActions, openSession, retainedAuthorityForTest,
    } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    expect(JSON.stringify(actions)).not.toContain(bindingId);
    expect(JSON.stringify(actions)).not.toContain("actor:river-01");

    retainedAuthorityForTest().actorReference = "actor:forged-after-session";
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    const envelope = JSON.parse(
      Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody).toString("utf8"),
    ) as { bindingId: string; observation: { actorReference: string } };
    expect(envelope.bindingId).toBe(bindingId);
    expect(envelope.observation.actorReference).toBe("actor:river-01");
  });

  it("retains exact economy retry bytes across ambiguous network, 429, and 503 until a validated result", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02",
      worldInstance: "world:veloria",
      amountMinor: "100",
    });
    const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
    http.steps.push(
      async () => { throw new Error("synthetic_response_lost_one"); },
      async () => { throw new Error("synthetic_response_lost_two"); },
      async () => jsonResponse(429, { code: "rate_limited" }),
      async () => jsonResponse(503, { code: "temporarily_unavailable" }),
      async () => jsonResponse(200, {
        version: 1,
        code: "accepted",
        actionType: "economy.transfer.v1",
        actionVersion: 1,
        correlationId: ids[1],
        result: {
          transactionId: ids[2], amountMinor: "100", balanceMinor: "400", walletVersion: "2",
        },
      }),
    );

    await expect(actions.submit(prepared)).rejects.toThrow("synthetic_response_lost_two");
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
    await expect(actions.submit(prepared)).rejects.toMatchObject({ code: "rate_limited", statusCode: 429 });
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
    await expect(actions.submit(prepared)).rejects.toMatchObject({ code: "temporarily_unavailable", statusCode: 503 });
    expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
    await expect(actions.submit(prepared)).resolves.toMatchObject({ code: "accepted" });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);

    const attempts = http.requests.filter((request) => request.target === "/internal/skymp/v1/actions");
    expect(attempts).toHaveLength(5);
    expect(attempts.map((request) => request.body)).toEqual([
      exactBody, exactBody, exactBody, exactBody, exactBody,
    ]);
    expect(new Set(attempts.map((request) => request.headers["x-kov-nonce"])).size).toBe(5);
    expect(new Set(attempts.map((request) => request.headers["x-kov-signature"])).size).toBe(5);
    expect(attempts.map((request) => JSON.parse(request.body.toString("utf8"))).map((envelope) => envelope.idempotencyKey))
      .toEqual([ids[0], ids[0], ids[0], ids[0], ids[0]]);
  });

  it.each([
    [400, "request_invalid"],
    [413, "request_too_large"],
    [415, "unsupported_media_type"],
  ])("clears economy pending state after terminal HTTP %i", async (statusCode, code) => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
    http.steps.push(async () => jsonResponse(statusCode, { code }));

    await expect(actions.submit(prepared)).rejects.toMatchObject({ code, statusCode });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
    expect(http.requests.at(-1)?.body).toEqual(exactBody);
  });

  it.each(terminalUnparseableResponses)(
    "clears economy pending state after terminal HTTP %i with body kind: %s",
    async (statusCode, _bodyKind, body) => {
      const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
      admitStep(http);
      await admissions.admit(ticket, "actor:river-01");
      const actions = openSession();
      const prepared = await actions.createEconomyTransferEnvelope({
        targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
      });
      const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
      http.steps.push(async () => ({ statusCode, body: Buffer.from(body, "utf8") }));

      await expect(actions.submit(prepared)).rejects.toMatchObject({ code: "response_invalid", statusCode });
      expect(pendingActions.records.has(prepared.handle)).toBe(false);
      expect(http.requests.at(-1)?.body).toEqual(exactBody);
    },
  );

  it.each(retryableUnparseableResponses)(
    "retains economy pending state after retryable HTTP %i with body kind: %s",
    async (statusCode, _bodyKind, body) => {
      const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
      admitStep(http);
      await admissions.admit(ticket, "actor:river-01");
      const actions = openSession();
      const prepared = await actions.createEconomyTransferEnvelope({
        targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
      });
      const exactBody = Buffer.from(pendingActions.records.get(prepared.handle)!.exactBody);
      http.steps.push(async () => ({ statusCode, body: Buffer.from(body, "utf8") }));

      await expect(actions.submit(prepared)).rejects.toMatchObject({ code: "response_invalid", statusCode });
      expect(pendingActions.records.get(prepared.handle)?.exactBody).toEqual(exactBody);
      expect(http.requests.at(-1)?.body).toEqual(exactBody);
    },
  );

  it("deletes retained economy bytes only when its binding-scoped session explicitly cancels", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    expect(pendingActions.records.has(prepared.handle)).toBe(true);
    await actions.cancel(prepared);
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
    expect(http.requests).toHaveLength(1);
  });

  it("preserves structured observation conflicts instead of treating every 409 as an action result", async () => {
    const { client, http, pendingActions } = harness();
    admitStep(http);
    await client.admit(ticket, "actor:river-01");
    const prepared = await client.prepare(bindingId, {
      actionType: "bridge.observation.v1",
      actionVersion: 1,
      targets: [{ type: "world", reference: "world:veloria" }],
      worldInstance: "world:veloria",
      observedAt: now.toISOString(),
      intent: { observationKind: "presence" },
    });
    http.steps.push(async () => jsonResponse(409, { code: "conflict" }));

    await expect(client.submit(bindingId, prepared)).rejects.toMatchObject({ code: "conflict", statusCode: 409 });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
  });

  it("preserves structured economy conflicts instead of accepting them as durable rejection results", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    http.steps.push(async () => jsonResponse(409, { code: "conflict" }));

    await expect(actions.submit(prepared)).rejects.toMatchObject({ code: "conflict", statusCode: 409 });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
  });

  it("accepts a 409 only for a schema-valid durable economy rejection", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    http.steps.push(async () => jsonResponse(409, {
      version: 1,
      code: "insufficient_funds",
      actionType: "economy.transfer.v1",
      actionVersion: 1,
      correlationId: ids[1],
      result: { amountMinor: "100" },
    }));

    await expect(actions.submit(prepared)).resolves.toMatchObject({
      code: "insufficient_funds", actionType: "economy.transfer.v1", result: { amountMinor: "100" },
    });
    expect(pendingActions.records.has(prepared.handle)).toBe(false);
  });

  it("retains the pending economy command when terminal status and result body disagree", async () => {
    const { admission: admissions, http, pendingActions, openSession } = trustedActionHarness();
    admitStep(http);
    await admissions.admit(ticket, "actor:river-01");
    const actions = openSession();
    const prepared = await actions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    http.steps.push(
      async () => jsonResponse(409, {
        version: 1,
        code: "accepted",
        actionType: "economy.transfer.v1",
        actionVersion: 1,
        correlationId: ids[1],
        result: {
          transactionId: ids[2], amountMinor: "100", balanceMinor: "400", walletVersion: "2",
        },
      }),
      async () => jsonResponse(200, {
        version: 1,
        code: "balance_limit_exceeded",
        actionType: "economy.transfer.v1",
        actionVersion: 1,
        correlationId: ids[1],
        result: { amountMinor: "100" },
      }),
    );

    await expect(actions.submit(prepared)).rejects.toThrow("action_response_invalid");
    expect(pendingActions.records.has(prepared.handle)).toBe(true);
    await expect(actions.submit(prepared)).rejects.toThrow("action_response_invalid");
    expect(pendingActions.records.has(prepared.handle)).toBe(true);
  });
});

describe("reference SkyMP authoritative event application", () => {
  it("converges event-first wallet state by absolute version and fails closed on an equal-version conflict", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore, pendingActions } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler(log));
    const connection = events.connections[0]!;

    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(1, "2", "400") });
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "400", walletVersion: "2",
    });

    const economyActions = new BindingScopedActionClient({
      signer: new ReferenceHttpSigner({ serverId, keyVersion: "v1", secret, clock: { now: () => now },
        random: { nonce: () => "event-first-economy-nonce-000001" } }),
      http,
      random: { uuidV7: () => ids[4]! },
      clock: { now: () => now },
      binding: { binding, actorReference: "actor:river-01" },
      pendingActions,
    });
    const prepared = await economyActions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    http.steps.push(async (request) => {
      const body = JSON.parse(request.body.toString("utf8")) as { correlationId: string };
      return jsonResponse(200, {
        version: 1, code: "accepted", actionType: "economy.transfer.v1", actionVersion: 1,
        correlationId: body.correlationId,
        result: { transactionId: ids[4], amountMinor: "100", balanceMinor: "400", walletVersion: "2" },
      });
    });
    await client.submit(binding.bindingId, prepared);
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "400", walletVersion: "2",
    });

    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(2, "3", "300") });
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(2, "3", "300") });
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(3, "2", "999") });
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(4, "3", "300") });
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "300", walletVersion: "3",
    });
    expect(durableStore.cursors.get(streamId)).toBe("4");

    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(5, "3", "301") });
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "300", walletVersion: "3",
    });
    expect(durableStore.cursors.get(streamId)).toBe("4");
    expect(connection.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("converges response-first wallet state without applying the later event twice", async () => {
    const { client, http, events, pendingActions } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    const economyActions = new BindingScopedActionClient({
      signer: new ReferenceHttpSigner({ serverId, keyVersion: "v1", secret, clock: { now: () => now },
        random: { nonce: () => "response-first-economy-nonce-0001" } }),
      http,
      random: { uuidV7: () => ids[0]! },
      clock: { now: () => now },
      binding: { binding, actorReference: "actor:river-01" },
      pendingActions,
    });
    const prepared = await economyActions.createEconomyTransferEnvelope({
      targetActorReference: "actor:ember-02", worldInstance: "world:veloria", amountMinor: "100",
    });
    http.steps.push(async (request) => {
      const body = JSON.parse(request.body.toString("utf8")) as { correlationId: string };
      return jsonResponse(200, {
        version: 1, code: "accepted", actionType: "economy.transfer.v1", actionVersion: 1,
        correlationId: body.correlationId,
        result: { transactionId: ids[2], amountMinor: "100", balanceMinor: "400", walletVersion: "2" },
      });
    });
    await client.submit(binding.bindingId, prepared);
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    await events.connections[0]!.emit({
      type: "event", version: 1, event: await signedEconomyEvent(1, "2", "400"),
    });

    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "400", walletVersion: "2",
    });
  });

  it("fails closed when a duplicate stream position carries a conflicting equal wallet version", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    const connection = events.connections[0]!;
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(1, "2", "400") });
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(1, "2", "401") });

    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "400", walletVersion: "2",
    });
    expect(durableStore.cursors.get(streamId)).toBe("1");
    expect(connection.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it.each([
    ["transaction", { transactionId: "01989c90-0000-7000-8000-000000000798" }],
    ["direction", { direction: "credit" as const }],
    ["amount", { amountMinor: "101" }],
  ])("rejects a same-position economy event with changed %s identity", async (_field, overrides) => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    const connection = events.connections[0]!;
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(1, "2", "400") });
    await connection.emit({
      type: "event", version: 1, event: await signedEconomyEvent(1, "2", "400", characterId, overrides),
    });

    expect(durableStore.cursors.get(streamId)).toBe("1");
    expect(connection.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("rejects a same-position observation event with a changed signed payload", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    const connection = events.connections[0]!;
    const original = await signedEvent(1);
    await connection.emit({ type: "event", version: 1, event: original });
    const changed = await signAuthoritativeEventV1({
      eventId: original.eventId,
      streamId: original.streamId,
      sequence: original.sequence,
      schemaVersion: 1,
      eventType: "bridge.observation.accepted.v1",
      createdAt: original.createdAt,
      payload: {
        version: 1,
        actionType: "bridge.observation.v1",
        aggregateVersion: "1",
        bindingId,
        characterId,
        observationKind: "interaction",
      },
    }, channelKeys);
    await connection.emit({ type: "event", version: 1, event: changed });

    expect(durableStore.cursors.get(streamId)).toBe("1");
    expect(connection.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("accepts only the exact current snapshot identity and rejects older snapshots", async () => {
    const durableStore = new MemoryDurableStore();
    const applier = new EventApplier({
      channelKeys,
      durableStore,
      wallet: new RetainedAuthoritativeWallet(characterId),
      handler: recordingHandler(),
    });
    const current = await signedCharacterSnapshot("5", "4", "700");
    await expect(applier.applySnapshot(current, streamId)).resolves.toBe("applied");
    await expect(applier.applySnapshot(current, streamId)).resolves.toBe("duplicate");

    const samePositionDifferentIdentity = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { ...current.payload, generatedAt: "2026-08-04T12:00:01.000Z" },
    }, channelKeys);
    await expect(applier.applySnapshot(samePositionDifferentIdentity, streamId))
      .rejects.toThrow("snapshot_invalid");
    await expect(applier.applySnapshot(await signedCharacterSnapshot("4", "3", "800"), streamId))
      .rejects.toThrow("snapshot_invalid");
    expect(durableStore.cursors.get(streamId)).toBe("5");
  });

  it("rejects a MAC-valid economy event for a character other than the retained admission", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    await client.connectEvents(binding, recordingHandler());
    await events.connections[0]!.emit({
      type: "event",
      version: 1,
      event: await signedEconomyEvent(1, "2", "400", "01989c90-0000-7000-8000-000000000299"),
    });

    expect(client.walletState(binding.bindingId)).toBeUndefined();
    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("applies a wallet snapshot absolutely, ignores an older wallet version, and detects an equal-version conflict", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const walletSnapshot = await signedCharacterSnapshot("5", "4", "700");
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "1", snapshot: walletSnapshot, events: [],
      recoveryId: ids[3], deliveredThroughSequence: "5", requiresAcknowledgement: true,
    }));
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, acknowledgedSequence: "5",
    }));
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "6", events: [],
    }));
    await client.connectEvents(binding, recordingHandler());
    const connection = events.connections[0]!;
    await connection.emit({ type: "error", version: 1, code: "replay_gap" });
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "700", walletVersion: "4",
    });

    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(6, "3", "999") });
    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(7, "4", "700") });
    expect(client.walletState(binding.bindingId)).toEqual({
      characterId, balanceMinor: "700", walletVersion: "4",
    });
    expect(durableStore.cursors.get(streamId)).toBe("7");

    await connection.emit({ type: "event", version: 1, event: await signedEconomyEvent(8, "4", "701") });
    expect(durableStore.cursors.get(streamId)).toBe("7");
    expect(connection.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("rejects a signed wallet snapshot for a character other than the retained admission", async () => {
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const wrongCharacterSnapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: {
        version: 1,
        snapshotType: "economy.wallet.snapshot.v1",
        characterId: "01989c90-0000-7000-8000-000000000299",
        balanceMinor: "400",
        walletVersion: "2",
        streamSequence: "5",
        generatedAt: now.toISOString(),
      },
    }, channelKeys);
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "1", snapshot: wrongCharacterSnapshot, events: [],
      recoveryId: ids[3], deliveredThroughSequence: "5", requiresAcknowledgement: true,
    }));
    await client.connectEvents(binding, recordingHandler());
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(client.walletState(binding.bindingId)).toBeUndefined();
    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "snapshot_invalid" }]);
  });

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

  it("rejects a signed characterless snapshot in a wallet-enabled recovery session", async () => {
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
    http.steps.push(async () => jsonResponse(200, {
      version: 1, streamId, expectedSequence: "1", snapshot, events: [],
      recoveryId: ids[3], deliveredThroughSequence: "5", requiresAcknowledgement: true,
    }));
    await client.connectEvents(binding, recordingHandler());
    await events.connections[0]!.emit({ type: "error", version: 1, code: "replay_gap" });

    expect(client.walletState(binding.bindingId)).toBeUndefined();
    expect(durableStore.writes).toEqual([]);
    expect(events.connections[0]!.closes).toEqual([{ code: 1008, reason: "snapshot_invalid" }]);
    expect(http.requests.some((request) => request.target.includes("recovery/ack"))).toBe(false);
  });

  it("continues snapshot recovery through a full page, remainder, and empty terminal page", async () => {
    const log: string[] = [];
    const { client, http, events, durableStore } = harness();
    admitStep(http);
    const binding = await client.admit(ticket, "actor:river-01");
    channelStep(http);
    const snapshot = await signedCharacterSnapshot("5", "2", "400");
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
    const snapshot = await signedCharacterSnapshot("5", "2", "400");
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
