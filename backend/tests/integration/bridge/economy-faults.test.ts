import { createHash } from "node:crypto";
import Fastify from "fastify";
import { Redis } from "ioredis";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionRegistry } from "../../../src/bridge/actions/action-registry.js";
import { createEconomyTransferRegistration } from "../../../src/bridge/actions/economy-transfer.js";
import { MySqlSkyMpActionService, type SkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "../../../src/bridge/events/acknowledge.js";
import { EventChannelSession } from "../../../src/bridge/events/channel-session.js";
import type { AuthoritativeEvent } from "../../../src/bridge/events/event-contract.js";
import {
  EventApplier,
  RetainedAuthoritativeWallet,
  type AuthoritativeEventHandler,
  type DurableSequenceStore,
  type DurableStreamPosition,
} from "../../../src/reference-skymp-adapter/event-applier.js";
import { MySqlReplayRepository, ReplayService } from "../../../src/bridge/events/replay.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  SnapshotMacVerifier,
} from "../../../src/bridge/events/snapshot-provider.js";
import { InProcessBridgeMetrics } from "../../../src/bridge/observability/metrics.js";
import type { ActionEnvelopeV1 } from "../../../src/bridge/protocol/action-envelope.js";
import { countMissingWallets, createMissingWallets } from "../../../src/bridge/repositories/economy.js";
import { createSkyMpServer, findSkyMpServer } from "../../../src/bridge/repositories/servers.js";
import type { ActionRateLimitStore } from "../../../src/bridge/security/action-rate-limit.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { IoredisStore } from "../../../src/redis/ioredis-store.js";
import type { RedisStore } from "../../../src/redis/redis-store.js";
import { registerSkyMpActionRoutes } from "../../../src/routes/internal/skymp-actions.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-05T12:00:00.000Z");
const bindingExpiry = new Date("2027-08-05T12:00:00.000Z");
const workingChannelKeys = {
  async getChannelKeys() {
    return { current: { version: "economy-fault-v1", secret: Buffer.alloc(32, 0x46) } };
  },
};

interface Participant {
  id: string;
  bindingId: string;
  streamId: string;
  actorReference: string;
}

interface Fixture {
  serverId: string;
  source: Participant;
  target: Participant;
}

let database: TestMariaDb;
let identifier = 20_000;

function uuid(): string {
  return `019b3000-0000-7000-8000-${String(identifier++).padStart(12, "0")}`;
}

class HintRedis implements RedisStore {
  readonly values = new Map<string, string>();
  async setIfAbsent(key: string, value: string) {
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }
  async get(key: string) { return this.values.get(key) ?? null; }
  async delete(key: string) { this.values.delete(key); }
  async ping() { return true; }
  async close() {}
}

class AllowEveryIntent implements ActionRateLimitStore {
  async consume() { return { allowed: true, retryAfterSeconds: 0 }; }
}

class MemoryDurableStore implements DurableSequenceStore<void> {
  readonly positions = new Map<string, DurableStreamPosition>();

  async load(streamId: string) { return this.positions.get(streamId); }

  async transact<TResult>(
    streamId: string,
    operation: (
      transaction: void,
      currentPosition: DurableStreamPosition,
    ) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>,
  ): Promise<TResult> {
    const completed = await operation(undefined, this.positions.get(streamId) ?? { sequence: "0" });
    if (completed.appliedPosition) this.positions.set(streamId, Object.freeze({ ...completed.appliedPosition }));
    return completed.result;
  }
}

class RecordingHandler implements AuthoritativeEventHandler<void> {
  eventApplications = 0;
  snapshotApplications = 0;
  async applyEvent() { this.eventApplications += 1; }
  async applySnapshot() { this.snapshotApplications += 1; }
}

async function createAccount(id: string, label: string): Promise<void> {
  const email = `${label}-${id.slice(-6)}@example.test`;
  await database.pool.execute(
    `INSERT INTO accounts (
       id, email_display, email_normalized, character_name_display, character_name_normalized,
       password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
       whitelist_state, version, auth_version, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1,
       'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(id), email, Buffer.from(email), label, Buffer.from(label.toLowerCase()), now, now, now, now],
  );
}

async function createFixture(sourceBalance = 500n, targetBalance = 100n): Promise<Fixture> {
  const serverId = uuid();
  const source: Participant = {
    id: uuid(), bindingId: uuid(), streamId: uuid(), actorReference: `actor:source:${identifier}`,
  };
  const target: Participant = {
    id: uuid(), bindingId: uuid(), streamId: uuid(), actorReference: `actor:target:${identifier}`,
  };
  await database.pool.execute(
    `INSERT INTO skymp_servers (
       id, environment, status, public_name, current_key_version, next_key_version,
       capabilities, created_at, updated_at
     ) VALUES (?, 'test', 'active', 'Economy faults', 'v1', NULL,
       '{"version":1,"allowed":["actions","economy.transfer","events"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
  for (const [participant, balance, label] of [
    [source, sourceBalance, "Source"],
    [target, targetBalance, "Target"],
  ] as const) {
    await createAccount(participant.id, `${label} ${participant.id.slice(-4)}`);
    await database.pool.execute(
      `INSERT INTO character_wallets
         (character_id, balance_minor, version, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?)`,
      [uuidToBuffer(participant.id), balance.toString(), now, now],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams
         (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 1, ?, ?)`,
      [uuidToBuffer(participant.streamId), uuidToBuffer(participant.id), now, now],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (
         id, server_id, account_id, character_id, game_ticket_id, actor_reference,
         state, version, created_at, expires_at, closed_at
       ) VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, ?, NULL)`,
      [uuidToBuffer(participant.bindingId), uuidToBuffer(serverId), uuidToBuffer(participant.id),
        uuidToBuffer(participant.id), participant.actorReference, now, bindingExpiry],
    );
  }
  return { serverId, source, target };
}

function envelope(fixture: Fixture, amountMinor = "25"): ActionEnvelopeV1 {
  return {
    contractVersion: 1,
    actionVersion: 1,
    bindingId: fixture.source.bindingId,
    idempotencyKey: uuid(),
    correlationId: uuid(),
    actionType: "economy.transfer.v1",
    targets: [{ type: "actor", reference: fixture.target.actorReference }],
    observation: {
      actorReference: fixture.source.actorReference,
      worldInstance: "world:fault:one",
      observedAt: now.toISOString(),
    },
    intent: { amountMinor },
  };
}

function server(fixture: Fixture, rawBody: Buffer, nonce: string): AuthenticatedSkyMpServer {
  const authenticated = {
    id: fixture.serverId,
    environment: "test",
    publicName: "Economy faults",
    capabilities: ["actions", "economy.transfer", "events"],
    keyVersion: "v1",
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(authenticated, {
    requestDigest: { value: createHash("sha256").update(rawBody).digest() },
    requestTimestamp: { value: now },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date(now.getTime() + 120_000) },
  });
  return Object.freeze(authenticated);
}

function service(options: {
  pool?: Pool;
  redis?: RedisStore;
  rateLimitStore?: ActionRateLimitStore;
  channelKeys?: typeof workingChannelKeys;
} = {}): MySqlSkyMpActionService {
  const pool = options.pool ?? database.pool;
  const keys = options.channelKeys ?? workingChannelKeys;
  const registration = createEconomyTransferRegistration({
    pool: database.pool,
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x61), uuidV7: uuid },
    channelKeys: keys,
  });
  return new MySqlSkyMpActionService({
    pool,
    redis: options.redis ?? new HintRedis(),
    rateLimitStore: options.rateLimitStore ?? new AllowEveryIntent(),
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x62), uuidV7: uuid },
    channelKeys: keys,
    registry: new ActionRegistry([registration]),
  });
}

async function submit(
  executor: MySqlSkyMpActionService,
  fixture: Fixture,
  request: ActionEnvelopeV1,
  nonce: string,
) {
  const rawBody = Buffer.from(JSON.stringify(request));
  return await executor.execute({ envelope: request, server: server(fixture, rawBody, nonce) });
}

async function rollbackState(fixture: Fixture, request: ActionEnvelopeV1) {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
       (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS source_balance,
       (SELECT version FROM character_wallets WHERE character_id = ?) AS source_version,
       (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS target_balance,
       (SELECT version FROM character_wallets WHERE character_id = ?) AS target_version,
       (SELECT COUNT(*) FROM economy_transactions WHERE correlation_id = ?) AS transfer_count,
       (SELECT COUNT(*) FROM economy_ledger_entries entry
          JOIN economy_transactions transfer ON transfer.id = entry.transaction_id
          WHERE transfer.correlation_id = ?) AS ledger_count,
       (SELECT COUNT(*) FROM gameplay_audit WHERE correlation_id = ?) AS audit_count,
       (SELECT COUNT(*) FROM action_requests WHERE server_id = ? AND idempotency_key = ?) AS action_count,
       (SELECT COUNT(*) FROM outbox_events WHERE correlation_id = ?) AS event_count,
       (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS source_sequence,
       (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS target_sequence,
       (SELECT COUNT(*) FROM security_nonces WHERE server_id = ?) AS nonce_count`,
    [uuidToBuffer(fixture.source.id), uuidToBuffer(fixture.source.id),
      uuidToBuffer(fixture.target.id), uuidToBuffer(fixture.target.id),
      uuidToBuffer(request.correlationId), uuidToBuffer(request.correlationId), uuidToBuffer(request.correlationId),
      uuidToBuffer(fixture.serverId), uuidToBuffer(request.idempotencyKey), uuidToBuffer(request.correlationId),
      uuidToBuffer(fixture.source.streamId), uuidToBuffer(fixture.target.streamId), uuidToBuffer(fixture.serverId)],
  );
  return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([key, value]) => [key, value === null ? null : String(value)]));
}

type SqlFault = "wallet" | "transaction" | "ledger" | "audit" | "sequence" | "event" | "completion";

function sqlFault(sql: string): SqlFault | undefined {
  const normalized = sql.replace(/\s+/gu, " ").trim();
  if (normalized.startsWith("UPDATE character_wallets SET")) return "wallet";
  if (normalized.startsWith("INSERT INTO economy_transactions")) return "transaction";
  if (normalized.startsWith("INSERT INTO economy_ledger_entries")) return "ledger";
  if (normalized.startsWith("INSERT INTO gameplay_audit")) return "audit";
  if (normalized.startsWith("UPDATE character_event_streams SET next_sequence")) return "sequence";
  if (normalized.startsWith("INSERT INTO outbox_events")) return "event";
  if (normalized.startsWith("UPDATE action_requests SET state")) return "completion";
  return undefined;
}

function poolWithFault(
  point: { operation: SqlFault; occurrence: number; mode?: "throw" | "zero-row" },
): { pool: Pool; wasInjected(): boolean } {
  let occurrences = 0;
  let injected = false;
  const pool = {
    execute: (...args: unknown[]) => database.pool.execute(...args as [string, unknown[]]),
    async getConnection() {
      const connection = await database.pool.getConnection();
      return new Proxy(connection, {
        get(target, property, receiver) {
          const member = Reflect.get(target, property, receiver);
          if (property === "execute" && typeof member === "function") {
            return async (sql: string, values?: unknown[]) => {
              if (sqlFault(sql) === point.operation && ++occurrences === point.occurrence) {
                injected = true;
                if (point.mode === "zero-row") return [{ affectedRows: 0 }, []];
                throw new Error(`synthetic_${point.operation}_failure_${point.occurrence}`);
              }
              return await Reflect.apply(member, target, [sql, values]);
            };
          }
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    },
  } as unknown as Pool;
  return { pool, wasInjected: () => injected };
}

async function realRedis(): Promise<{
  container: StartedTestContainer;
  client: Redis;
  store: IoredisStore;
}> {
  const container = await new GenericContainer("redis:7.4-alpine")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/i))
    .start();
  const redisUrl = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
  const client = new Redis(redisUrl, { enableOfflineQueue: false, lazyConnect: true, maxRetriesPerRequest: 1 });
  await client.connect();
  return { container, client, store: new IoredisStore(redisUrl, () => client) };
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("authoritative economy transactional fault injection", () => {
  it.each([
    ["first wallet update", "wallet", 1],
    ["second wallet update", "wallet", 2],
    ["transaction header insert", "transaction", 1],
    ["first ledger insert", "ledger", 1],
    ["second ledger insert", "ledger", 2],
    ["first audit insert", "audit", 1],
    ["second audit insert", "audit", 2],
    ["first sequence update", "sequence", 1],
    ["second sequence update", "sequence", 2],
    ["first event insert", "event", 1],
    ["second event insert", "event", 2],
    ["action completion", "completion", 1],
  ] as const)("rolls back every durable surface when the %s throws", async (_label, operation, occurrence) => {
    const fixture = await createFixture();
    const request = envelope(fixture);
    const injected = poolWithFault({ operation, occurrence });
    const before = await rollbackState(fixture, request);

    await expect(submit(service({ pool: injected.pool }), fixture, request, `throw-${operation}-${occurrence}-nonce`))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(injected.wasInjected()).toBe(true);
    expect(await rollbackState(fixture, request)).toEqual(before);
  });

  it("rolls back every durable surface when event signing fails", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture);
    const before = await rollbackState(fixture, request);
    const failingKeys = {
      async getChannelKeys(): ReturnType<typeof workingChannelKeys.getChannelKeys> {
        throw new Error("synthetic_signing_failure");
      },
    };

    await expect(submit(service({ channelKeys: failingKeys }), fixture, request, "signing-failure-nonce"))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(await rollbackState(fixture, request)).toEqual(before);
  });

  it.each([1, 2])("rejects and rolls back when sequence update %i reports zero affected rows", async (occurrence) => {
    const fixture = await createFixture();
    const request = envelope(fixture);
    const injected = poolWithFault({ operation: "sequence", occurrence, mode: "zero-row" });
    const before = await rollbackState(fixture, request);

    await expect(submit(service({ pool: injected.pool }), fixture, request, `zero-sequence-${occurrence}-nonce`))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(injected.wasInjected()).toBe(true);
    expect(await rollbackState(fixture, request)).toEqual(before);
  });

  it("rejects and rolls back when conditional action completion reports zero affected rows", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture);
    const injected = poolWithFault({ operation: "completion", occurrence: 1, mode: "zero-row" });
    const before = await rollbackState(fixture, request);

    await expect(submit(service({ pool: injected.pool }), fixture, request, "zero-completion-nonce"))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(injected.wasInjected()).toBe(true);
    expect(await rollbackState(fixture, request)).toEqual(before);
  });
});

describe("authoritative economy loss and recovery", () => {
  it("recovers a lost response byte-for-byte without a second logical transfer", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "40");
    const rawBody = Buffer.from(JSON.stringify(request));
    const executor = service();
    const lost = await executor.execute({ envelope: request, server: server(fixture, rawBody, "lost-response-first-nonce") });
    const retry = await executor.execute({ envelope: request, server: server(fixture, rawBody, "lost-response-retry-nonce") });

    expect(lost).toMatchObject({ replayed: false, statusCode: 200 });
    expect(retry).toMatchObject({ replayed: true, statusCode: 200 });
    expect(retry.body.equals(lost.body)).toBe(true);
    const state = await rollbackState(fixture, request);
    expect(state).toMatchObject({ transfer_count: "1", ledger_count: "2", event_count: "2", action_count: "1" });
  });

  it("uses MariaDB for exact replay after a real Redis flush and real Redis outage", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "35");
    const rawBody = Buffer.from(JSON.stringify(request));
    const redis = await realRedis();
    try {
      const executor = service({ redis: redis.store, rateLimitStore: redis.store });
      const first = await executor.execute({ envelope: request, server: server(fixture, rawBody, "redis-first-nonce") });
      await redis.client.flushdb();
      const afterFlush = await executor.execute({ envelope: request, server: server(fixture, rawBody, "redis-flush-nonce") });
      redis.client.disconnect();
      await redis.container.stop();
      const whileUnavailable = await executor.execute({
        envelope: request,
        server: server(fixture, rawBody, "redis-unavailable-nonce"),
      });

      expect(first).toMatchObject({ replayed: false, statusCode: 200 });
      expect(afterFlush).toMatchObject({ replayed: true, statusCode: 200 });
      expect(whileUnavailable).toMatchObject({ replayed: true, statusCode: 200 });
      expect(afterFlush.body.equals(first.body)).toBe(true);
      expect(whileUnavailable.body.equals(first.body)).toBe(true);
      const state = await rollbackState(fixture, request);
      expect(state).toMatchObject({ transfer_count: "1", ledger_count: "2", event_count: "2", action_count: "1" });
    } finally {
      redis.client.disconnect();
      await redis.container.stop().catch(() => undefined);
    }
  }, 180_000);

  it("replays an unacknowledged event after disconnect and advances only after acknowledgement", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "20");
    await submit(service(), fixture, request, "ack-loss-transfer-nonce");
    await database.pool.execute(
      "UPDATE game_connections SET state = 'closed', version = version + 1, closed_at = ? WHERE id = ?",
      [now, uuidToBuffer(fixture.target.bindingId)],
    );
    const openSession = (frames: string[]) => new EventChannelSession({
      serverId: fixture.serverId,
      acknowledgements: new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool)),
      replay: new ReplayService(new MySqlReplayRepository(database.pool)),
      send: (frame) => { frames.push(frame); },
      clock: { now: () => new Date(now) },
    });

    const firstFrames: string[] = [];
    const firstSession = openSession(firstFrames);
    await firstSession.resume();
    expect(firstFrames).toHaveLength(1);
    expect(JSON.parse(firstFrames[0]!)).toMatchObject({
      type: "event",
      version: 1,
      event: {
        streamId: fixture.source.streamId,
        sequence: "1",
        eventType: "economy.transfer.committed.v1",
      },
    });
    await firstSession.close();

    const reconnectedFrames: string[] = [];
    const reconnectedSession = openSession(reconnectedFrames);
    await reconnectedSession.resume();
    expect(reconnectedFrames).toEqual(firstFrames);
    expect(reconnectedFrames[0]).toBe(firstFrames[0]);
    await reconnectedSession.receive(JSON.stringify({
      type: "ack", version: 1, streamId: fixture.source.streamId, sequence: "1",
    }));
    await reconnectedSession.close();

    const afterAcknowledgementFrames: string[] = [];
    const afterAcknowledgementSession = openSession(afterAcknowledgementFrames);
    await afterAcknowledgementSession.resume();
    expect(afterAcknowledgementFrames).toEqual([]);
    await afterAcknowledgementSession.close();
  });

  it("applies a duplicate event once and rejects a poisoned copy without changing durable state", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "30");
    await submit(service(), fixture, request, "duplicate-event-transfer-nonce");
    const [event] = await new ReplayService(new MySqlReplayRepository(database.pool)).loadPage({
      serverId: fixture.serverId, streamId: fixture.source.streamId, expectedSequence: "1",
    });
    if (!event || event.eventType !== "economy.transfer.committed.v1") throw new Error("expected economy event");
    const store = new MemoryDurableStore();
    const handler = new RecordingHandler();
    const wallet = new RetainedAuthoritativeWallet(fixture.source.id);
    const applier = new EventApplier({ channelKeys: workingChannelKeys, durableStore: store, handler, wallet });

    await expect(applier.applyEvent(event)).resolves.toEqual({ outcome: "applied", sequence: "1" });
    await expect(applier.applyEvent(event)).resolves.toEqual({ outcome: "duplicate", sequence: "1" });
    const beforePoison = { position: await store.load(fixture.source.streamId), wallet: wallet.current() };
    const poisoned = structuredClone(event) as AuthoritativeEvent;
    if (poisoned.eventType !== "economy.transfer.committed.v1") throw new Error("expected economy event");
    poisoned.payload.balanceMinor = "999";
    await expect(applier.applyEvent(poisoned)).rejects.toThrow("authoritative_event_invalid");

    expect(handler.eventApplications).toBe(1);
    expect(await store.load(fixture.source.streamId)).toEqual(beforePoison.position);
    expect(wallet.current()).toEqual(beforePoison.wallet);
  });

  it("falls back from a poisoned event to a signed current wallet snapshot", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "45");
    await submit(service(), fixture, request, "snapshot-fallback-transfer-nonce");
    const [event] = await new ReplayService(new MySqlReplayRepository(database.pool)).loadPage({
      serverId: fixture.serverId, streamId: fixture.source.streamId, expectedSequence: "1",
    });
    if (!event || event.eventType !== "economy.transfer.committed.v1") throw new Error("expected economy event");
    const poisoned = structuredClone(event) as AuthoritativeEvent;
    if (poisoned.eventType !== "economy.transfer.committed.v1") throw new Error("expected economy event");
    poisoned.payload.walletVersion = "999";
    const store = new MemoryDurableStore();
    const handler = new RecordingHandler();
    const wallet = new RetainedAuthoritativeWallet(fixture.source.id);
    const applier = new EventApplier({ channelKeys: workingChannelKeys, durableStore: store, handler, wallet });
    await expect(applier.applyEvent(poisoned)).rejects.toThrow("authoritative_event_invalid");

    const repository = new MySqlSnapshotRepository(database.pool, workingChannelKeys);
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      replay: new MySqlSnapshotReplay(database.pool),
      verifier: new SnapshotMacVerifier(workingChannelKeys),
      clock: { now: () => new Date(now) },
      random: { uuidV7: uuid },
    });
    const recovery = await provider.recover({
      serverId: fixture.serverId,
      streamId: fixture.source.streamId,
      expectedSequence: "1",
    });
    await expect(applier.applySnapshot(recovery.snapshot, fixture.source.streamId)).resolves.toBe("applied");
    expect(wallet.current()).toEqual({ characterId: fixture.source.id, balanceMinor: "455", walletVersion: "2" });
    expect(await store.load(fixture.source.streamId)).toMatchObject({ sequence: "1" });
    expect(handler.eventApplications).toBe(0);
    expect(handler.snapshotApplications).toBe(1);
  });
});

describe("closed-alpha rollout and route observability", () => {
  it("creates the closed-alpha server only after the ordinary server remains disabled and reconciliation reaches zero", async () => {
    const disabledServerId = uuid();
    const alphaServerId = uuid();
    const accountId = uuid();
    const rolloutBoundary = await database.pool.getConnection();
    try {
      await createSkyMpServer(rolloutBoundary, {
        id: disabledServerId,
        environment: "test",
        status: "active",
        publicName: "Rollout disabled",
        currentKeyVersion: "v1",
        nextKeyVersion: null,
        capabilities: ["actions"],
        createdAt: now,
        updatedAt: now,
      });
      const ordinary = await findSkyMpServer(rolloutBoundary, disabledServerId);
      expect(ordinary?.capabilities).toEqual(["actions"]);
      expect(ordinary?.capabilities).not.toContain("economy.transfer");

      await createAccount(accountId, "Rollout account");
      await expect(countMissingWallets(rolloutBoundary)).resolves.toBe(1);
      await expect(findSkyMpServer(rolloutBoundary, alphaServerId)).resolves.toBeNull();
      await expect(createMissingWallets(rolloutBoundary, now)).resolves.toBe(1);
      await expect(countMissingWallets(rolloutBoundary)).resolves.toBe(0);
      await expect(createMissingWallets(rolloutBoundary, now)).resolves.toBe(0);

      await createSkyMpServer(rolloutBoundary, {
        id: alphaServerId,
        environment: "test",
        status: "active",
        publicName: "Closed alpha",
        currentKeyVersion: "v1",
        nextKeyVersion: null,
        capabilities: ["actions", "economy.transfer"],
        createdAt: now,
        updatedAt: now,
      });
      const alpha = await findSkyMpServer(rolloutBoundary, alphaServerId);
      expect(alpha?.capabilities).toEqual(["actions", "economy.transfer"]);
    } finally { rolloutBoundary.release(); }
    const [version] = await database.pool.query<RowDataPacket[]>("SELECT VERSION() AS version");
    expect(String(version[0]?.version)).toMatch(/^11\.4\./u);
  });

  it("labels economy conflict and latency telemetry as economy rather than observation", async () => {
    const fixture = await createFixture();
    const request = envelope(fixture, "10");
    const metrics = new InProcessBridgeMetrics();
    const app = Fastify();
    app.decorateRequest("skyMpServer", null);
    app.addHook("preHandler", async (incoming) => {
      Object.defineProperty(incoming, "skyMpServer", {
        configurable: true,
        enumerable: false,
        value: server(fixture, Buffer.from(JSON.stringify(request)), "telemetry-conflict-nonce"),
      });
    });
    const conflictService: SkyMpActionService = {
      async execute() { throw Object.assign(new Error("conflict"), { code: "conflict" }); },
    };
    await registerSkyMpActionRoutes(app, conflictService, {
      telemetry: metrics,
      environment: "test",
      now: (() => { let tick = 1_000; return () => tick++; })(),
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/internal/skymp/v1/actions",
        payload: request,
      });
      expect(response.statusCode).toBe(409);
      expect(metrics.snapshot()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "idempotency_conflict_total",
          labels: { actionType: "economy.transfer.v1", outcomeCode: "conflict", environment: "test" },
        }),
        expect.objectContaining({
          name: "action_latency_ms",
          labels: { actionType: "economy.transfer.v1", environment: "test" },
        }),
      ]));
      expect(metrics.snapshot().some((sample) => sample.labels.actionType === "bridge.observation.v1")).toBe(false);
    } finally { await app.close(); }
  });
});
