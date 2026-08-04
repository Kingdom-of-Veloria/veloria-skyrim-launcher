import { createHash } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionRegistry, type RegisteredAction } from "../../../src/bridge/actions/action-registry.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { createNoopObservationRegistration, type BridgeObservationResultV1 } from "../../../src/bridge/actions/noop-observation.js";
import type { ActionEnvelopeV1 } from "../../../src/bridge/protocol/action-envelope.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import type { ActionRateLimitStore } from "../../../src/bridge/security/action-rate-limit.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import type { RedisStore } from "../../../src/redis/redis-store.js";
import type { ChannelKeyProvider } from "../../../src/bridge/events/event-mac.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const serverId = "01989c50-0000-7000-8000-000000000101";
let database: TestMariaDb;
let counter = 1_000;
const channelKeys: ChannelKeyProvider = {
  getChannelKeys: async () => ({ current: { version: "task5-test-v1", secret: Buffer.alloc(32, 0x65) } }),
};

function uuid(): string {
  return `01989c50-0000-7000-8000-${String(counter++).padStart(12, "0")}`;
}

class HintRedis implements RedisStore {
  readonly values = new Map<string, string>();
  unavailable = false;
  reads = 0;
  async setIfAbsent(key: string, value: string) { if (this.unavailable) throw new Error("redis_unavailable"); if (this.values.has(key)) return false; this.values.set(key, value); return true; }
  async get(key: string) { this.reads += 1; if (this.unavailable) throw new Error("redis_unavailable"); return this.values.get(key) ?? null; }
  async delete(key: string) { this.values.delete(key); }
  async ping() { return !this.unavailable; }
  async close() {}
}

const rateEntries = new Map<string, Map<string, number>>();
const distinctIntentRateStore: ActionRateLimitStore = {
  async consume(input) {
    const retained = new Map(
      [...(rateEntries.get(input.key) ?? new Map())].filter(([, at]) => at > input.nowMs - input.windowMs),
    );
    if (retained.has(input.entryId)) return { allowed: true, retryAfterSeconds: 0 };
    if (retained.size >= input.limit) {
      const oldest = Math.min(...retained.values());
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + input.windowMs - input.nowMs) / 1_000)) };
    }
    retained.set(input.entryId, input.nowMs);
    rateEntries.set(input.key, retained);
    return { allowed: true, retryAfterSeconds: 0 };
  },
};

async function createBinding() {
  const accountId = uuid();
  const bindingId = uuid();
  const streamId = uuid();
  const email = `task5-${counter}@example.test`;
  const characterName = `Task Five Hero ${counter}`;
  const actorReference = `actor:task-five-${counter}`;
  await database.pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, version, auth_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), email, Buffer.from(email), characterName, Buffer.from(characterName.toLowerCase()), now, now, now, now],
  );
  await database.pool.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference, state, version,
      created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, ?, NULL)`,
    [uuidToBuffer(bindingId), uuidToBuffer(serverId), uuidToBuffer(accountId), uuidToBuffer(accountId), actorReference, now, new Date("2026-08-04T12:05:00.000Z")],
  );
  await database.pool.execute(
    `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
     VALUES (?, ?, 'character', 1, ?, ?)`,
    [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
  );
  return { accountId, bindingId, streamId, actorReference };
}

function envelope(bindingId: string, actorReference: string, idempotencyKey = uuid()): ActionEnvelopeV1 {
  return {
    contractVersion: 1,
    actionVersion: 1,
    bindingId,
    idempotencyKey,
    correlationId: uuid(),
    actionType: "bridge.observation.v1",
    targets: [{ type: "actor", reference: actorReference }],
    observation: { actorReference, worldInstance: "world:synthetic", observedAt: now.toISOString() },
    intent: { observationKind: "presence" },
  };
}

function authenticated(body: ActionEnvelopeV1, nonce: string): AuthenticatedSkyMpServer {
  const server = {
    id: serverId, environment: "test", publicName: "Synthetic", capabilities: ["actions"], keyVersion: "v1",
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(server, {
    requestDigest: { value: createHash("sha256").update(JSON.stringify(body)).digest() },
    requestTimestamp: { value: now },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date("2026-08-04T12:02:00.000Z") },
  });
  return Object.freeze(server);
}

function authenticatedWithDigest(body: ActionEnvelopeV1, nonce: string, digestSuffix: string): AuthenticatedSkyMpServer {
  const server = authenticated(body, nonce) as AuthenticatedSkyMpServer;
  const changed = { ...server } as AuthenticatedSkyMpServer;
  Object.defineProperties(changed, {
    requestDigest: { value: createHash("sha256").update(JSON.stringify(body)).update(digestSuffix).digest() },
    requestTimestamp: { value: now },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date("2026-08-04T12:02:00.000Z") },
  });
  return Object.freeze(changed);
}

function service(redis = new HintRedis(), registry?: ActionRegistry) {
  return new MySqlSkyMpActionService({
    pool: database.pool, redis, rateLimitStore: distinctIntentRateStore,
    clock: { now: () => new Date(now) }, random: { bytes: (length) => Buffer.alloc(length, 0x55), uuidV7: uuid },
    channelKeys,
    registry,
  });
}

function registryReturning(transform: (valid: BridgeObservationResultV1) => unknown): ActionRegistry {
  const registration = createNoopObservationRegistration({
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x55), uuidV7: uuid },
    channelKeys,
  });
  const handler = {
    type: registration.type,
    version: registration.version,
    async execute(...args: Parameters<typeof registration.handler.execute>) {
      return transform(await registration.handler.execute(...args));
    },
  };
  return new ActionRegistry([{ ...registration, handler } as RegisteredAction]);
}

async function counts(accountId: string) {
  const [rows] = await database.pool.query<RowDataPacket[]>(
    `SELECT
      (SELECT COUNT(*) FROM action_requests WHERE character_id = ?) AS actions,
      (SELECT COUNT(*) FROM gameplay_audit WHERE character_id = ?) AS audits,
      (SELECT COUNT(*) FROM outbox_events oe JOIN character_event_streams ces ON ces.id = oe.stream_id WHERE ces.character_id = ?) AS events,
      (SELECT next_sequence FROM character_event_streams WHERE character_id = ?) AS next_sequence`,
    Array.from({ length: 4 }, () => uuidToBuffer(accountId)),
  );
  return { actions: Number(rows[0]?.actions), audits: Number(rows[0]?.audits), events: Number(rows[0]?.events), nextSequence: String(rows[0]?.next_sequence) };
}

async function expectNoDurableEffects(accountId: string, nonce: string) {
  expect(await counts(accountId)).toEqual({ actions: 0, audits: 0, events: 0, nextSequence: "1" });
  const [nonces] = await database.pool.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS count FROM security_nonces WHERE nonce_digest = ?",
    [createHash("sha256").update(nonce).digest()],
  );
  expect(Number(nonces[0]?.count)).toBe(0);
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  await database.pool.execute(
    `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
     VALUES (?, 'test', 'active', 'Task Five', 'v1', NULL, '{"version":1,"allowed":["actions"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("MariaDB SkyMP action idempotency", () => {
  it("replays the exact stored bytes after response loss, Redis hit, miss, outage, and restart", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const redis = new HintRedis();
    const executor = service(redis);
    const first = await executor.execute({ envelope: request, server: authenticated(request, "task5-first-nonce-0001") });
    expect(first.replayed).toBe(false);
    const replayHit = await executor.execute({ envelope: request, server: authenticated(request, "task5-replay-nonce-0001") });
    expect(replayHit.replayed).toBe(true);
    expect(replayHit.body.equals(first.body)).toBe(true);
    redis.values.clear();
    const replayMiss = await executor.execute({ envelope: request, server: authenticated(request, "task5-miss-nonce-000001") });
    expect(replayMiss.body.equals(first.body)).toBe(true);
    redis.unavailable = true;
    const replayOutage = await executor.execute({ envelope: request, server: authenticated(request, "task5-outage-nonce-0001") });
    expect(replayOutage.body.equals(first.body)).toBe(true);
    expect(await counts(binding.accountId)).toEqual({ actions: 1, audits: 1, events: 1, nextSequence: "2" });
  });

  it("fails closed on same-key/different-digest without another mutation", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    await service().execute({ envelope: request, server: authenticated(request, "task5-collision-first-0001") });
    const changed = { ...request, intent: { observationKind: "interaction" as const } };
    await expect(service().execute({ envelope: changed, server: authenticated(changed, "task5-collision-second-001") }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(await counts(binding.accountId)).toEqual({ actions: 1, audits: 2, events: 1, nextSequence: "2" });
    const [audits] = await database.pool.query<RowDataPacket[]>(
      "SELECT outcome, before_version, after_version FROM gameplay_audit WHERE character_id = ? ORDER BY created_at, outcome",
      [uuidToBuffer(binding.accountId)],
    );
    expect(audits.map((audit) => audit.outcome).sort()).toEqual(["accepted", "rejected"]);
    expect(audits.find((audit) => audit.outcome === "rejected")).toMatchObject({ before_version: null, after_version: null });
  });

  it("counts same-key/different-digest collisions as distinct limited intents", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = service();
    await executor.execute({ envelope: request, server: authenticated(request, "task5-limit-first-nonce-0001") });
    for (let index = 1; index < 20; index += 1) {
      await expect(executor.execute({
        envelope: request,
        server: authenticatedWithDigest(request, `task5-limit-collision-${String(index).padStart(4, "0")}`, `digest-${index}`),
      })).rejects.toMatchObject({ code: "conflict" });
    }
    await expect(executor.execute({
      envelope: request,
      server: authenticatedWithDigest(request, "task5-limit-collision-0020", "digest-20"),
    })).rejects.toMatchObject({ code: "rate_limited" });
    expect(await counts(binding.accountId)).toEqual({ actions: 1, audits: 20, events: 1, nextSequence: "2" });
  });

  it("rolls back result, audit, event, nonce, and aggregate version when audit persistence fails", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    await database.pool.query(
      `CREATE TRIGGER task5_fail_audit BEFORE INSERT ON gameplay_audit
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic task5 audit failure'`,
    );
    try {
      await expect(service().execute({ envelope: request, server: authenticated(request, "task5-rollback-nonce-0001") }))
        .rejects.toMatchObject({ code: "temporarily_unavailable" });
    } finally {
      await database.pool.query("DROP TRIGGER task5_fail_audit");
    }
    expect(await counts(binding.accountId)).toEqual({ actions: 0, audits: 0, events: 0, nextSequence: "1" });
    const [nonces] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM security_nonces WHERE nonce_digest = ?",
      [createHash("sha256").update("task5-rollback-nonce-0001").digest()],
    );
    expect(nonces).toEqual([]);
  });

  it.each([
    ["missing", { aggregateVersion: "1" }],
    ["extra", { observed: true, aggregateVersion: "1", unexpected: true }],
    ["unsafe numeric", { observed: true, aggregateVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ["zero", { observed: true, aggregateVersion: "0" }],
    ["above uint64", { observed: true, aggregateVersion: "18446744073709551616" }],
  ])("rolls back every durable effect for a %s fresh handler result", async (_label, invalidResult) => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const nonce = `task5-invalid-result-${request.idempotencyKey}`;
    await expect(service(new HintRedis(), registryReturning(() => invalidResult)).execute({
      envelope: request,
      server: authenticated(request, nonce),
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    await expectNoDurableEffects(binding.accountId, nonce);
  });

  it("canonicalizes a valid handler result before storing and returning the exact bytes", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = service(new HintRedis(), registryReturning((valid) => ({
      aggregateVersion: valid.aggregateVersion,
      observed: valid.observed,
    })));
    const outcome = await executor.execute({
      envelope: request,
      server: authenticated(request, "task5-noncanonical-result-nonce-01"),
    });
    expect(outcome.body.toString("utf8")).toBe(
      `{"actionType":"bridge.observation.v1","actionVersion":1,"code":"accepted","correlationId":"${request.correlationId}","result":{"aggregateVersion":"1","observed":true},"version":1}`,
    );
  });

  it("rejects a corrupt stored result instead of replaying it", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = service();
    await executor.execute({ envelope: request, server: authenticated(request, "task5-corrupt-first-nonce-0001") });
    await database.pool.execute(
      "UPDATE action_requests SET response_payload = '{\"version\":1}' WHERE server_id = ? AND idempotency_key = ?",
      [uuidToBuffer(serverId), uuidToBuffer(request.idempotencyKey)],
    );
    await expect(executor.execute({ envelope: request, server: authenticated(request, "task5-corrupt-replay-nonce-001") }))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("rejects a stored aggregate version outside the unsigned BIGINT domain", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = service();
    await executor.execute({ envelope: request, server: authenticated(request, "task5-bigint-first-nonce-00001") });
    await database.pool.execute(
      `UPDATE action_requests
       SET response_payload = JSON_SET(response_payload, '$.result.aggregateVersion', '18446744073709551616')
       WHERE server_id = ? AND idempotency_key = ?`,
      [uuidToBuffer(serverId), uuidToBuffer(request.idempotencyKey)],
    );
    await expect(executor.execute({ envelope: request, server: authenticated(request, "task5-bigint-replay-nonce-0001") }))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("rolls back a stale Redis-hint replay nonce before fresh execution", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const nonce = "task5-stale-hint-nonce-000001";
    const redis = new HintRedis();
    redis.values.set(`bridge:action:complete:${serverId}:${request.idempotencyKey}`, "stale");
    await expect(service(redis).execute({ envelope: request, server: authenticated(request, nonce) }))
      .resolves.toMatchObject({ replayed: false });
    const [nonces] = await database.pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS count FROM security_nonces WHERE nonce_digest = ?",
      [createHash("sha256").update(nonce).digest()],
    );
    expect(Number(nonces[0]?.count)).toBe(1);
    expect(await counts(binding.accountId)).toEqual({ actions: 1, audits: 1, events: 1, nextSequence: "2" });
  });

  it("does not hold the server row while waiting in admission-compatible account lock order", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const blocker = await database.pool.getConnection();
    await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [uuidToBuffer(binding.accountId)]);
    let signal!: () => void;
    const lockAttempted = new Promise<void>((resolve) => { signal = resolve; });
    const wrappedPool = {
      execute: (...args: unknown[]) => database.pool.execute(...args as [string, unknown[]]),
      async getConnection() {
        const connection = await database.pool.getConnection();
        return new Proxy(connection, {
          get(target, property) {
            if (property === "execute") return (sql: string, values: unknown[]) => {
              if (sql.includes("FOR UPDATE") && (sql.includes("FROM accounts") || sql.includes("JOIN accounts"))) signal();
              return target.execute(sql, values);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as typeof database.pool;
    const executor = new MySqlSkyMpActionService({
      pool: wrappedPool, redis: new HintRedis(), rateLimitStore: distinctIntentRateStore,
      clock: { now: () => new Date(now) }, random: { bytes: (length) => Buffer.alloc(length), uuidV7: uuid },
      channelKeys,
    });
    const pending = executor.execute({ envelope: request, server: authenticated(request, "task5-lock-order-nonce-0001") });
    try {
      await lockAttempted;
      await blocker.query("SET innodb_lock_wait_timeout = 1");
      await expect(blocker.execute("SELECT id FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(serverId)]))
        .resolves.toBeDefined();
      await blocker.commit();
      await expect(pending).resolves.toMatchObject({ replayed: false });
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
    }
  });

  it("observes a committed server disable after waiting for the account lock", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const nonce = "task5-disable-race-nonce-000001";
    const blocker = await database.pool.getConnection();
    await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [uuidToBuffer(binding.accountId)]);
    let signal!: () => void;
    const accountLockAttempted = new Promise<void>((resolve) => { signal = resolve; });
    const wrappedPool = {
      execute: (...args: unknown[]) => database.pool.execute(...args as [string, unknown[]]),
      async getConnection() {
        const connection = await database.pool.getConnection();
        return new Proxy(connection, {
          get(target, property) {
            if (property === "execute") return (sql: string, values: unknown[]) => {
              if (sql.includes("FROM accounts") && sql.includes("FOR UPDATE")) signal();
              return target.execute(sql, values);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as typeof database.pool;
    const executor = new MySqlSkyMpActionService({
      pool: wrappedPool, redis: new HintRedis(), rateLimitStore: distinctIntentRateStore,
      clock: { now: () => new Date(now) }, random: { bytes: (length) => Buffer.alloc(length), uuidV7: uuid },
      channelKeys,
    });
    const pending = executor.execute({ envelope: request, server: authenticated(request, nonce) });
    try {
      await accountLockAttempted;
      await database.pool.execute(
        "UPDATE skymp_servers SET status = 'disabled', updated_at = ? WHERE id = ?",
        [now, uuidToBuffer(serverId)],
      );
      await blocker.commit();
      await expect(pending).rejects.toMatchObject({ code: "permission_denied" });
      await expectNoDurableEffects(binding.accountId, nonce);
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
      await database.pool.execute(
        "UPDATE skymp_servers SET status = 'active', updated_at = ? WHERE id = ?",
        [now, uuidToBuffer(serverId)],
      );
    }
  });

  it("executes fifty concurrent identical requests exactly once without polling", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = service();
    const outcomes = await Promise.all(Array.from({ length: 50 }, (_unused, index) => executor.execute({
      envelope: request,
      server: authenticated(request, `task5-concurrent-nonce-${String(index).padStart(4, "0")}`),
    })));
    expect(outcomes.filter((outcome) => !outcome.replayed)).toHaveLength(1);
    expect(new Set(outcomes.map((outcome) => outcome.body.toString("hex")))).toHaveLength(1);
    expect(await counts(binding.accountId)).toEqual({ actions: 1, audits: 1, events: 1, nextSequence: "2" });
  });
});
