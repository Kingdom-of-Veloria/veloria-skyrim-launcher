import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { writeGameplayAudit } from "../../../src/bridge/audit/write-gameplay-audit.js";
import {
  appendEvent,
  AuthoritativeEventPersistenceError,
} from "../../../src/bridge/events/append-event.js";
import {
  claimEvents,
  completeEventLease,
  releaseEventLease,
} from "../../../src/bridge/events/claim-events.js";
import {
  AcknowledgementService,
  MySqlAcknowledgementRepository,
} from "../../../src/bridge/events/acknowledge.js";
import { signAuthoritativeEventV2, verifyAuthoritativeEventV1, type ChannelKeyProvider } from "../../../src/bridge/events/event-mac.js";
import { MySqlQuarantineRepository } from "../../../src/bridge/events/quarantine.js";
import type { ActionEnvelopeV1 } from "../../../src/bridge/protocol/action-envelope.js";
import type { ActionRateLimitStore } from "../../../src/bridge/security/action-rate-limit.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../../src/db/uuid.js";
import type { RedisStore } from "../../../src/redis/redis-store.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const serverId = "01989c50-0000-7000-8000-000000000301";
const channelKeys: ChannelKeyProvider = {
  getChannelKeys: async () => ({ current: { version: "task6-v1", secret: Buffer.alloc(32, 0x61) } }),
};
let database: TestMariaDb;
let counter = 10_000;

function uuid(): string {
  return `01989c50-0000-7000-8000-${String(counter++).padStart(12, "0")}`;
}

function eventDependencies(createdAt = now) {
  return {
    clock: { now: () => new Date(createdAt) },
    random: { bytes: (length: number) => Buffer.alloc(length, 0x51), uuidV7: uuid },
    channelKeys,
  };
}

async function createStream() {
  const accountId = uuid();
  const streamId = uuid();
  const suffix = String(counter);
  await database.pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, version, auth_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), `task6-${suffix}@example.test`, Buffer.from(`task6-${suffix}@example.test`),
      `Task Six ${suffix}`, Buffer.from(`task six ${suffix}`), now, now, now, now],
  );
  await database.pool.execute(
    `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
     VALUES (?, ?, 'character', 1, ?, ?)`,
    [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
  );
  return { accountId, streamId };
}

function eventInput(streamId: string, characterId: string, correlationId = uuid()) {
  return {
    streamId,
    eventType: "bridge.observation.accepted.v1" as const,
    payload: {
      version: 1 as const,
      actionType: "bridge.observation.v1" as const,
      bindingId: uuid(),
      characterId,
      observationKind: "presence" as const,
    },
    correlationId,
  };
}

async function append(connection: PoolConnection, streamId: string, characterId: string) {
  return appendEvent(connection, eventInput(streamId, characterId), eventDependencies());
}

class HintRedis implements RedisStore {
  readonly values = new Map<string, string>();
  async setIfAbsent(key: string, value: string) { if (this.values.has(key)) return false; this.values.set(key, value); return true; }
  async get(key: string) { return this.values.get(key) ?? null; }
  async delete(key: string) { this.values.delete(key); }
  async ping() { return true; }
  async close() {}
}

const rateLimitStore: ActionRateLimitStore = {
  consume: async () => ({ allowed: true, retryAfterSeconds: 0 }),
};

async function createBinding() {
  const stream = await createStream();
  const bindingId = uuid();
  const actorReference = `actor:task-six-${counter}`;
  await database.pool.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference, state, version,
      created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, ?, NULL)`,
    [uuidToBuffer(bindingId), uuidToBuffer(serverId), uuidToBuffer(stream.accountId),
      uuidToBuffer(stream.accountId), actorReference, now, new Date("2026-08-04T12:05:00.000Z")],
  );
  return { ...stream, bindingId, actorReference };
}

function envelope(bindingId: string, actorReference: string): ActionEnvelopeV1 {
  return {
    contractVersion: 1,
    actionVersion: 1,
    bindingId,
    idempotencyKey: uuid(),
    correlationId: uuid(),
    actionType: "bridge.observation.v1",
    targets: [{ type: "actor", reference: actorReference }],
    observation: { actorReference, worldInstance: "world:synthetic", observedAt: now.toISOString() },
    intent: { observationKind: "presence" },
  };
}

function authenticated(body: ActionEnvelopeV1, nonce: string): AuthenticatedSkyMpServer {
  const server = {
    id: serverId,
    environment: "test",
    publicName: "Task Six",
    capabilities: ["actions"],
    keyVersion: "request-v1",
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(server, {
    requestDigest: { value: createHash("sha256").update(JSON.stringify(body)).digest() },
    requestTimestamp: { value: now },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date("2026-08-04T12:02:00.000Z") },
  });
  return Object.freeze(server);
}

function actionService() {
  return new MySqlSkyMpActionService({
    pool: database.pool,
    redis: new HintRedis(),
    rateLimitStore,
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
    channelKeys,
  });
}

async function quarantineFirstEvent(binding: Awaited<ReturnType<typeof createBinding>>) {
  const event = await withTransaction(database.pool, (connection) => append(connection, binding.streamId, binding.accountId));
  await database.pool.execute(
    "UPDATE outbox_events SET delivery_attempts = 4 WHERE id = ?",
    [uuidToBuffer(event.eventId)],
  );
  const leaseOwner = uuid();
  const [claim] = await withTransaction(database.pool, (connection) => claimEvents(connection, {
    leaseOwner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
  }));
  if (!claim) throw new Error("synthetic_claim_missing");
  const repository = new MySqlQuarantineRepository(database.pool, channelKeys);
  await repository.quarantine({
    streamId: binding.streamId,
    eventId: event.eventId,
    leaseOwner,
    leaseToken: claim.leaseToken,
    deliveryAttempts: 5,
    failedAt: now,
  });
  return { event, repository };
}

async function mutationCounts(binding: Awaited<ReturnType<typeof createBinding>>) {
  const [rows] = await database.pool.query<RowDataPacket[]>(
    `SELECT
       (SELECT COUNT(*) FROM action_requests WHERE character_id = ?) AS actions,
       (SELECT COUNT(*) FROM gameplay_audit WHERE character_id = ?) AS audits,
       (SELECT COUNT(*) FROM outbox_events WHERE stream_id = ?) AS events,
       (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS next_sequence`,
    [uuidToBuffer(binding.accountId), uuidToBuffer(binding.accountId),
      uuidToBuffer(binding.streamId), uuidToBuffer(binding.streamId)],
  );
  return { actions: Number(rows[0]?.actions), audits: Number(rows[0]?.audits),
    events: Number(rows[0]?.events), nextSequence: String(rows[0]?.next_sequence) };
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  await database.pool.execute(
    `INSERT INTO skymp_servers (
      id, environment, status, public_name, current_key_version, next_key_version,
      capabilities, created_at, updated_at
    ) VALUES (?, 'test', 'active', 'Task Six', 'request-v1', NULL,
      '{"version":1,"allowed":["actions","events"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
}, 180_000);

afterAll(async () => { await database?.stop(); });

beforeEach(async () => {
  await database.pool.execute(
    `UPDATE outbox_events
     SET delivery_state = 'delivered', delivery_lease_owner = NULL,
       delivery_lease_token = NULL, delivery_lease_expires_at = NULL
     WHERE delivery_state <> 'delivered'`,
  );
});

describe("transactional authoritative outbox", () => {
  it.each(["quarantined", "closed"] as const)(
    "rolls back the real action transaction while its stream is %s",
    async (state) => {
      const binding = await createBinding();
      const { repository } = await quarantineFirstEvent(binding);
      if (state === "closed") {
        await repository.recover({ streamId: binding.streamId, action: "close", operatorId: "operator:controller-fix",
          correlationId: uuid(), recoveredAt: now });
      }
      const before = await mutationCounts(binding);
      const request = envelope(binding.bindingId, binding.actorReference);

      await expect(actionService().execute({ envelope: request, server: authenticated(request, `controller-${state}-nonce`) }))
        .rejects.toMatchObject({ code: "temporarily_unavailable" });
      expect(await mutationCounts(binding)).toEqual(before);
    },
  );

  it.each(["release", "replace"] as const)(
    "allows the real action transaction only after an audited %s recovery",
    async (action) => {
      const binding = await createBinding();
      const { event, repository } = await quarantineFirstEvent(binding);
      if (action === "release") {
        await repository.recover({ streamId: binding.streamId, action, operatorId: "operator:controller-fix",
          correlationId: uuid(), recoveredAt: now });
      } else {
        const replacement = await signAuthoritativeEventV2({
          eventId: event.eventId,
          streamId: event.streamId,
          sequence: event.sequence,
          schemaVersion: 2,
          eventType: "bridge.observation.accepted.v2",
          createdAt: event.createdAt,
          payload: { ...event.payload, version: 2, replacesSchemaVersion: 1 },
        }, channelKeys);
        await repository.recover({ streamId: binding.streamId, action, operatorId: "operator:controller-fix",
          correlationId: uuid(), recoveredAt: now, poisonedSchemaVersion: 1,
          replacementSchemaVersion: 2, replacement });
      }
      const request = envelope(binding.bindingId, binding.actorReference);

      await expect(actionService().execute({ envelope: request, server: authenticated(request, `controller-${action}-nonce`) }))
        .resolves.toMatchObject({ replayed: false });
      expect(await mutationCounts(binding)).toEqual({ actions: 1, audits: 1, events: 2, nextSequence: "3" });
    },
  );

  it("allocates gap-free monotonic sequences under real concurrent appends", async () => {
    const stream = await createStream();
    const events = await Promise.all(Array.from({ length: 6 }, () => withTransaction(
      database.pool,
      (connection) => append(connection, stream.streamId, stream.accountId),
    )));
    expect(events.map((event) => BigInt(event.sequence)).sort((a, b) => a < b ? -1 : 1))
      .toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT sequence_number FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number",
      [uuidToBuffer(stream.streamId)],
    );
    expect(rows.map((row) => BigInt(String(row.sequence_number)))).toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
  });

  it("locks server then binding then stream while a real action and acknowledgement run concurrently", async () => {
    const binding = await createBinding();
    await database.pool.execute(
      "UPDATE game_connections SET expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE) WHERE id = ?",
      [uuidToBuffer(binding.bindingId)],
    );
    const event = await withTransaction(database.pool, (connection) => append(
      connection, binding.streamId, binding.accountId,
    ));
    const lockingSql: string[] = [];
    const observedPool = {
      getConnection: async () => {
        const connection = await database.pool.getConnection();
        return new Proxy(connection, {
          get(target, property, receiver) {
            if (property === "execute") {
              return async (sql: string, parameters?: unknown[]) => {
                if (sql.includes("FOR UPDATE")) lockingSql.push(sql);
                return await target.execute(sql, parameters as never);
              };
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as PoolConnection;
      },
    } as Pool;
    const request = envelope(binding.bindingId, binding.actorReference);
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(observedPool));

    const [acknowledged, action] = await Promise.all([
      acknowledgements.acknowledge({
        serverId,
        streamId: binding.streamId,
        sequence: "1",
        deliveredFrom: "1",
        deliveredThrough: "1",
        deliveredEvents: [{ mode: "replay", eventId: event.eventId, streamId: event.streamId, sequence: "1" }],
        updatedAt: now,
      }),
      actionService().execute({ envelope: request, server: authenticated(request, "ack-action-lock-order-nonce") }),
    ]);

    expect(acknowledged).toBe("1");
    expect(action).toMatchObject({ replayed: false });
    expect(lockingSql.slice(0, 3).map((sql) => {
      if (sql.includes("FROM skymp_servers")) return "server";
      if (sql.includes("FROM game_connections")) return "binding";
      if (sql.includes("FROM character_event_streams")) return "stream";
      return "other";
    })).toEqual(["server", "binding", "stream"]);
    expect(lockingSql[1]).not.toContain("character_event_streams");
  }, 30_000);

  it("keeps different streams independent while one stream lock is held", async () => {
    const first = await createStream();
    const second = await createStream();
    const blocker = await database.pool.getConnection();
    await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE", [uuidToBuffer(first.streamId)]);
    const waiting = withTransaction(database.pool, (connection) => append(connection, first.streamId, first.accountId));
    try {
      await expect(withTransaction(database.pool, (connection) => append(connection, second.streamId, second.accountId)))
        .resolves.toMatchObject({ streamId: second.streamId, sequence: "1" });
      await blocker.commit();
      await expect(waiting).resolves.toMatchObject({ streamId: first.streamId, sequence: "1" });
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
    }
  }, 30_000);

  it("rolls back event and sequence together and rejects uint64 overflow", async () => {
    const stream = await createStream();
    await expect(withTransaction(database.pool, async (connection) => {
      await append(connection, stream.streamId, stream.accountId);
      throw new Error("synthetic_rollback");
    })).rejects.toThrow("synthetic_rollback");
    await expect(withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId)))
      .resolves.toMatchObject({ sequence: "1" });

    await database.pool.execute(
      "UPDATE character_event_streams SET next_sequence = 18446744073709551615 WHERE id = ?",
      [uuidToBuffer(stream.streamId)],
    );
    await expect(withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId)))
      .rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT next_sequence FROM character_event_streams WHERE id = ?",
      [uuidToBuffer(stream.streamId)],
    );
    expect(String(rows[0]?.next_sequence)).toBe("18446744073709551615");
  });

  it("rolls back caller idempotency, audit, event, and sequence on stream-character mismatch", async () => {
    const stream = await createStream();
    const other = await createStream();
    const correlationId = uuid();
    await expect(withTransaction(database.pool, async (connection) => {
      await connection.execute(
        `INSERT INTO action_requests (
          id, server_id, character_id, idempotency_key, request_digest, action_type,
          action_version, state, correlation_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, UNHEX(REPEAT('a', 64)), 'bridge.observation.v1', 1,
          'processing', ?, ?, ?)`,
        [uuidToBuffer(uuid()), uuidToBuffer(serverId), uuidToBuffer(stream.accountId),
          uuidToBuffer(uuid()), uuidToBuffer(correlationId), now, now],
      );
      await writeGameplayAudit(connection, {
        serverId,
        characterId: stream.accountId,
        actionType: "bridge.observation.v1",
        aggregateType: "bridge-observation",
        aggregateId: stream.accountId,
        beforeVersion: 0n,
        afterVersion: 1n,
        outcomeCode: "accepted",
        correlationId,
      }, { id: uuid(), createdAt: now });
      await append(connection, stream.streamId, other.accountId);
    })).rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);

    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT
        (SELECT COUNT(*) FROM action_requests WHERE correlation_id = ?) AS actions,
        (SELECT COUNT(*) FROM gameplay_audit WHERE correlation_id = ?) AS audits,
        (SELECT COUNT(*) FROM outbox_events WHERE correlation_id = ?) AS events,
        (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS next_sequence`,
      [uuidToBuffer(correlationId), uuidToBuffer(correlationId), uuidToBuffer(correlationId), uuidToBuffer(stream.streamId)],
    );
    expect({
      actions: Number(rows[0]?.actions),
      audits: Number(rows[0]?.audits),
      events: Number(rows[0]?.events),
      nextSequence: String(rows[0]?.next_sequence),
    }).toEqual({ actions: 0, audits: 0, events: 0, nextSequence: "1" });
  });

  it("does not claim an uncommitted event", async () => {
    const stream = await createStream();
    const writer = await database.pool.getConnection();
    await writer.beginTransaction();
    await append(writer, stream.streamId, stream.accountId);
    try {
      await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
        leaseOwner: uuid(), leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
      }))).resolves.toEqual([]);
    } finally {
      await writer.rollback();
      writer.release();
    }
  });

  it("rejects unsigned undelivered rows after the Task 6 migration", async () => {
    const stream = await createStream();
    await expect(database.pool.execute(
      `INSERT INTO outbox_events (
        id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
        event_key_version, event_mac, delivery_state, available_at, correlation_id, created_at
      ) VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1,
        ?, UNHEX(REPEAT('0', 64)), NULL, NULL, 'pending', ?, ?, ?)`,
      [uuidToBuffer(uuid()), uuidToBuffer(stream.streamId), JSON.stringify({
        version: 1,
        actionType: "bridge.observation.v1",
        aggregateVersion: "1",
        bindingId: uuid(),
        characterId: stream.accountId,
        observationKind: "presence",
      }), now, uuidToBuffer(uuid()), now],
    )).rejects.toThrow();
  });

  it("claims signed sequence two after an inspected legacy predecessor is delivered", async () => {
    const stream = await createStream();
    await database.pool.execute(
      `INSERT INTO outbox_events (
        id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
        event_key_version, event_mac, delivery_state, available_at, correlation_id, created_at
      ) VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1,
        ?, UNHEX(REPEAT('0', 64)), NULL, NULL, 'delivered', ?, ?, ?)`,
      [uuidToBuffer(uuid()), uuidToBuffer(stream.streamId), JSON.stringify({
        version: 1,
        actionType: "bridge.observation.v1",
        aggregateVersion: "1",
        bindingId: uuid(),
        characterId: stream.accountId,
        observationKind: "presence",
      }), now, uuidToBuffer(uuid()), now],
    );
    await database.pool.execute(
      "UPDATE character_event_streams SET next_sequence = 2 WHERE id = ?",
      [uuidToBuffer(stream.streamId)],
    );
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: uuid(), leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
    }))).resolves.toEqual([
      expect.objectContaining({ event: expect.objectContaining({ streamId: stream.streamId, sequence: "2" }) }),
    ]);
  });

  it("refuses migration while a legacy undelivered event needs inspected remediation", async () => {
    const legacy = await startMariaDb();
    const migrations = fileURLToPath(new URL("../../../src/db/migrations", import.meta.url));
    const firstThirteen = await mkdtemp(join(tmpdir(), "veloria-task6-legacy-migrations-"));
    try {
      for (const name of await readdir(migrations)) {
        if (/^(00[1-9]|01[0-3])_/u.test(name)) {
          await copyFile(join(migrations, name), join(firstThirteen, name));
        }
      }
      await runMigrations(legacy.pool, { migrationsDirectory: firstThirteen });
      const accountId = uuid();
      const streamId = uuid();
      const legacyServerId = uuid();
      await legacy.pool.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
          whitelist_state, version, auth_version, created_at, updated_at
        ) VALUES (?, 'legacy@example.test', ?, 'Legacy Task Six', ?, '$argon2id$synthetic', ?,
          'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
        [uuidToBuffer(accountId), Buffer.from("legacy@example.test"), Buffer.from("legacy task six"), now, now, now, now],
      );
      await legacy.pool.execute(
        `INSERT INTO skymp_servers (
          id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at
        ) VALUES (?, 'test', 'active', 'Legacy Task Six', 'v1', '{"version":1,"allowed":[]}', ?, ?)`,
        [uuidToBuffer(legacyServerId), now, now],
      );
      await legacy.pool.execute(
        `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
         VALUES (?, ?, 'character', 2, ?, ?)`,
        [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
      );
      await legacy.pool.execute(
        `INSERT INTO outbox_events (
          id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
          delivery_state, available_at, correlation_id, created_at
        ) VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1, ?, UNHEX(REPEAT('0', 64)),
          'pending', ?, ?, ?)`,
        [uuidToBuffer(uuid()), uuidToBuffer(streamId), JSON.stringify({
          version: 1,
          actionType: "bridge.observation.v1",
          aggregateVersion: "1",
          bindingId: uuid(),
          characterId: accountId,
          observationKind: "presence",
        }), now, uuidToBuffer(uuid()), now],
      );
      await expect(runMigrations(legacy.pool)).rejects.toMatchObject({ code: "migration_database_unavailable" });
      const [ledger] = await legacy.pool.query<RowDataPacket[]>(
        "SELECT version, state, applied_at FROM schema_migrations WHERE version = 14",
      );
      expect(ledger).toEqual([{ version: 14, state: "applying", applied_at: null }]);
    } finally {
      await legacy.stop();
      await rm(firstThirteen, { recursive: true, force: true });
    }
  }, 180_000);

  it("requeues and clears every pre-token active lease during migration", async () => {
    const legacy = await startMariaDb();
    const migrations = fileURLToPath(new URL("../../../src/db/migrations", import.meta.url));
    const firstFourteen = await mkdtemp(join(tmpdir(), "veloria-task6-prefence-migrations-"));
    try {
      for (const name of await readdir(migrations)) {
        if (/^(00[1-9]|01[0-4])_/u.test(name)) await copyFile(join(migrations, name), join(firstFourteen, name));
      }
      await runMigrations(legacy.pool, { migrationsDirectory: firstFourteen });
      const accountId = uuid();
      const streamId = uuid();
      const eventId = uuid();
      const owner = uuid();
      await legacy.pool.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
          whitelist_state, version, auth_version, created_at, updated_at
        ) VALUES (?, 'prefence@example.test', ?, 'Pre Fence', ?, '$argon2id$synthetic', ?,
          'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
        [uuidToBuffer(accountId), Buffer.from("prefence@example.test"), Buffer.from("pre fence"), now, now, now, now],
      );
      await legacy.pool.execute(
        `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
         VALUES (?, ?, 'character', 2, ?, ?)`,
        [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
      );
      await legacy.pool.execute(
        `INSERT INTO outbox_events (
          id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
          event_key_version, event_mac, delivery_state, available_at, delivery_lease_owner,
          delivery_lease_expires_at, delivery_attempts, correlation_id, created_at
        ) VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1, ?, UNHEX(REPEAT('1', 64)),
          'legacy-v1', UNHEX(REPEAT('2', 64)), 'leased', ?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 HOUR),
          1, ?, ?)`,
        [uuidToBuffer(eventId), uuidToBuffer(streamId), JSON.stringify({
          version: 1,
          actionType: "bridge.observation.v1",
          aggregateVersion: "1",
          bindingId: uuid(),
          characterId: accountId,
          observationKind: "presence",
        }), now, uuidToBuffer(owner), uuidToBuffer(uuid()), now],
      );

      await runMigrations(legacy.pool);
      const [rows] = await legacy.pool.query<RowDataPacket[]>(
        `SELECT delivery_state, delivery_lease_owner, delivery_lease_token,
          delivery_lease_expires_at, delivery_attempts
         FROM outbox_events WHERE id = ?`,
        [uuidToBuffer(eventId)],
      );
      expect(rows).toEqual([{
        delivery_state: "pending",
        delivery_lease_owner: null,
        delivery_lease_token: null,
        delivery_lease_expires_at: null,
        delivery_attempts: 1,
      }]);
    } finally {
      await legacy.stop();
      await rm(firstFourteen, { recursive: true, force: true });
    }
  }, 180_000);

  it("uses SKIP LOCKED leases, reclaims expiry, enforces owners, and terminalizes completion", async () => {
    const firstStream = await createStream();
    const secondStream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, firstStream.streamId, firstStream.accountId));
    await withTransaction(database.pool, (connection) => append(connection, secondStream.streamId, secondStream.accountId));
    const ownerOne = uuid();
    const ownerTwo = uuid();
    const firstConnection = await database.pool.getConnection();
    await firstConnection.beginTransaction();
    let firstClaim;
    let secondClaim;
    try {
      firstClaim = await claimEvents(firstConnection, {
        leaseOwner: ownerOne, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 3,
      });
      secondClaim = await withTransaction(database.pool, (connection) => claimEvents(connection, {
        leaseOwner: ownerTwo, leaseDurationSeconds: 30, limit: 2, maximumAttempts: 3,
      }));
      expect(firstClaim).toHaveLength(1);
      expect(secondClaim).toHaveLength(1);
      expect(secondClaim[0]?.event.eventId).not.toBe(firstClaim[0]?.event.eventId);
      expect(secondClaim[0]?.leaseToken).not.toBe(firstClaim[0]?.leaseToken);
      await firstConnection.commit();
    } finally {
      await firstConnection.rollback().catch(() => {});
      firstConnection.release();
    }

    const wrongOwner = uuid();
    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: firstClaim[0]!.event.eventId, leaseOwner: wrongOwner,
      leaseToken: firstClaim[0]!.leaseToken, deliveryAttempts: firstClaim[0]!.deliveryAttempts,
      disposition: "shutdown",
    }))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: firstClaim[0]!.event.eventId, leaseOwner: wrongOwner,
      leaseToken: firstClaim[0]!.leaseToken, deliveryAttempts: firstClaim[0]!.deliveryAttempts,
    }))).resolves.toBe(false);

    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: secondClaim[0]!.event.eventId, leaseOwner: ownerTwo,
      leaseToken: secondClaim[0]!.leaseToken, deliveryAttempts: secondClaim[0]!.deliveryAttempts,
    }))).resolves.toBe(true);
    await database.pool.execute(
      "UPDATE outbox_events SET delivery_lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?",
      [uuidToBuffer(firstClaim[0]!.event.eventId)],
    );
    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: firstClaim[0]!.event.eventId, leaseOwner: ownerOne,
      leaseToken: firstClaim[0]!.leaseToken, deliveryAttempts: firstClaim[0]!.deliveryAttempts,
      disposition: "retry", retryDelayMilliseconds: 300_000,
    }))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: firstClaim[0]!.event.eventId, leaseOwner: ownerOne,
      leaseToken: firstClaim[0]!.leaseToken, deliveryAttempts: firstClaim[0]!.deliveryAttempts,
    }))).resolves.toBe(false);
    const reclaimed = await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: wrongOwner, leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
    }));
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({ deliveryAttempts: 2, leaseOwner: wrongOwner });
    expect(reclaimed[0]?.event.eventId).toBe(firstClaim[0]?.event.eventId);
    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: reclaimed[0]!.event.eventId, leaseOwner: wrongOwner,
      leaseToken: reclaimed[0]!.leaseToken, deliveryAttempts: reclaimed[0]!.deliveryAttempts,
      disposition: "shutdown",
    }))).resolves.toBe(true);
  });

  it("uses database time and rejects release or completion after lease expiry", async () => {
    const releaseStream = await createStream();
    const completeStream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, releaseStream.streamId, releaseStream.accountId));
    await withTransaction(database.pool, (connection) => append(connection, completeStream.streamId, completeStream.accountId));
    const owner = uuid();
    const claims = await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 2, maximumAttempts: 3,
    }));
    expect(claims).toHaveLength(2);
    await database.pool.execute(
      "UPDATE outbox_events SET delivery_lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id IN (?, ?)",
      [uuidToBuffer(claims[0]!.event.eventId), uuidToBuffer(claims[1]!.event.eventId)],
    );
    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: claims[0]!.event.eventId,
      leaseOwner: owner,
      leaseToken: claims[0]!.leaseToken,
      deliveryAttempts: claims[0]!.deliveryAttempts,
      disposition: "shutdown",
      transitionAt: new Date("2000-01-01T00:00:00.000Z"),
      availableAt: new Date("2000-01-01T00:00:00.000Z"),
    } as never))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: claims[1]!.event.eventId,
      leaseOwner: owner,
      leaseToken: claims[1]!.leaseToken,
      deliveryAttempts: claims[1]!.deliveryAttempts,
      completedAt: new Date("2000-01-01T00:00:00.000Z"),
    } as never))).resolves.toBe(false);
  });

  it("persists a future retry with database time and does not reclaim it before it is due", async () => {
    const stream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    const owner = uuid();
    const claim = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
    })))[0]!;

    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: claim.event.eventId,
      leaseOwner: owner,
      leaseToken: claim.leaseToken,
      deliveryAttempts: claim.deliveryAttempts,
      disposition: "retry",
      retryDelayMilliseconds: 2_500,
    }))).resolves.toBe(true);

    const [scheduledRows] = await database.pool.query<RowDataPacket[]>(
      `SELECT delivery_state, delivery_attempts, delivery_lease_owner, delivery_lease_token,
         delivery_lease_expires_at,
         TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6), available_at) AS remaining_microseconds
       FROM outbox_events WHERE id = ?`,
      [uuidToBuffer(claim.event.eventId)],
    );
    expect(scheduledRows).toEqual([expect.objectContaining({
      delivery_state: "pending",
      delivery_attempts: 1,
      delivery_lease_owner: null,
      delivery_lease_token: null,
      delivery_lease_expires_at: null,
    })]);
    expect(Number(scheduledRows[0]!.remaining_microseconds)).toBeGreaterThan(0);
    expect(Number(scheduledRows[0]!.remaining_microseconds)).toBeLessThanOrEqual(2_500_000);
    await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: uuid(), leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
    }))).resolves.toEqual([]);

    await database.pool.execute(
      "UPDATE outbox_events SET available_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 MICROSECOND) WHERE id = ?",
      [uuidToBuffer(claim.event.eventId)],
    );
    const reclaimed = await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: uuid(), leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
    }));
    expect(reclaimed).toEqual([expect.objectContaining({
      deliveryAttempts: 2,
      event: expect.objectContaining({ eventId: claim.event.eventId }),
    })]);
  });

  it("releases shutdown claims immediately, reverses one reserved attempt, and changes no other row", async () => {
    const releasedStream = await createStream();
    const untouchedStream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, releasedStream.streamId, releasedStream.accountId));
    await withTransaction(database.pool, (connection) => append(connection, untouchedStream.streamId, untouchedStream.accountId));
    const owner = uuid();
    const claims = await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 2, maximumAttempts: 5,
    }));
    expect(claims).toHaveLength(2);
    const released = claims[0]!;
    const untouched = claims[1]!;

    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: released.event.eventId,
      leaseOwner: owner,
      leaseToken: released.leaseToken,
      deliveryAttempts: released.deliveryAttempts,
      disposition: "shutdown",
    }))).resolves.toBe(true);
    await expect(withTransaction(database.pool, (connection) => releaseEventLease(connection, {
      eventId: released.event.eventId,
      leaseOwner: owner,
      leaseToken: released.leaseToken,
      deliveryAttempts: released.deliveryAttempts,
      disposition: "shutdown",
    }))).resolves.toBe(false);

    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT id, delivery_state, delivery_attempts,
         available_at <= UTC_TIMESTAMP(6) AS available_now,
         delivery_lease_owner, delivery_lease_token, delivery_lease_expires_at
       FROM outbox_events WHERE id IN (?, ?) ORDER BY id`,
      [uuidToBuffer(released.event.eventId), uuidToBuffer(untouched.event.eventId)],
    );
    const byId = new Map(rows.map((row) => [bufferToUuid(row.id as Uint8Array), row]));
    expect(byId.get(released.event.eventId)).toMatchObject({
      delivery_state: "pending",
      delivery_attempts: 0,
      available_now: 1,
      delivery_lease_owner: null,
      delivery_lease_token: null,
      delivery_lease_expires_at: null,
    });
    expect(byId.get(untouched.event.eventId)).toMatchObject({
      delivery_state: "leased",
      delivery_attempts: 1,
      available_now: 1,
    });
  });

  it("fences same-owner stale reclaims and accepts only the fresh token and attempt", async () => {
    const stream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    const owner = uuid();
    const first = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 3,
    })))[0]!;
    await database.pool.execute(
      "UPDATE outbox_events SET delivery_lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?",
      [uuidToBuffer(first.event.eventId)],
    );
    const reclaimed = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 3,
    })))[0]!;
    expect(reclaimed.leaseToken).not.toBe(first.leaseToken);
    expect(reclaimed.deliveryAttempts).toBe(first.deliveryAttempts + 1);

    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: first.event.eventId,
      leaseOwner: owner,
      leaseToken: first.leaseToken,
      deliveryAttempts: first.deliveryAttempts,
    }))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: reclaimed.event.eventId,
      leaseOwner: owner,
      leaseToken: uuid(),
      deliveryAttempts: reclaimed.deliveryAttempts,
    }))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: reclaimed.event.eventId,
      leaseOwner: uuid(),
      leaseToken: reclaimed.leaseToken,
      deliveryAttempts: reclaimed.deliveryAttempts,
    }))).resolves.toBe(false);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: reclaimed.event.eventId,
      leaseOwner: owner,
      leaseToken: reclaimed.leaseToken,
      deliveryAttempts: reclaimed.deliveryAttempts,
    }))).resolves.toBe(true);
  });

  it("commits live socket-claim releases while treating stale and expired fences as no-ops", async () => {
    const liveStream = await createStream();
    const staleStream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, liveStream.streamId, liveStream.accountId));
    await withTransaction(database.pool, (connection) => append(connection, staleStream.streamId, staleStream.accountId));
    const owner = uuid();
    const claims = await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 2, maximumAttempts: 5,
    }));
    expect(claims).toHaveLength(2);
    const live = claims[0]!;
    const stale = claims[1]!;
    await database.pool.execute(
      "UPDATE outbox_events SET delivery_lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?",
      [uuidToBuffer(stale.event.eventId)],
    );
    const replacement = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: owner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
    })))[0]!;
    expect(replacement.event.eventId).toBe(stale.event.eventId);

    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));
    await expect(acknowledgements.release([live, stale], "shutdown")).resolves.toBeUndefined();

    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT id, delivery_state, delivery_attempts, delivery_lease_owner, delivery_lease_token
       FROM outbox_events WHERE id IN (?, ?)`,
      [uuidToBuffer(live.event.eventId), uuidToBuffer(stale.event.eventId)],
    );
    const byId = new Map(rows.map((row) => [bufferToUuid(row.id as Uint8Array), row]));
    expect(byId.get(live.event.eventId)).toMatchObject({
      delivery_state: "pending",
      delivery_attempts: 0,
      delivery_lease_owner: null,
      delivery_lease_token: null,
    });
    expect(byId.get(stale.event.eventId)).toMatchObject({
      delivery_state: "leased",
      delivery_attempts: replacement.deliveryAttempts,
    });
    expect(bufferToUuid(byId.get(stale.event.eventId)!.delivery_lease_token as Uint8Array))
      .toBe(replacement.leaseToken);
  });

  it("rolls back earlier socket-claim releases when a genuine release error occurs", async () => {
    const stream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    const claim = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: uuid(), leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5,
    })))[0]!;
    const invalid = { ...claim, event: { ...claim.event, eventId: "invalid" } };
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));

    await expect(acknowledgements.release([claim, invalid as never], "shutdown"))
      .rejects.toMatchObject({ code: "event_lease_invalid" });

    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT delivery_state, delivery_attempts, delivery_lease_token
       FROM outbox_events WHERE id = ?`,
      [uuidToBuffer(claim.event.eventId)],
    );
    expect(rows[0]).toMatchObject({ delivery_state: "leased", delivery_attempts: claim.deliveryAttempts });
    expect(bufferToUuid(rows[0]!.delivery_lease_token as Uint8Array)).toBe(claim.leaseToken);
  });

  it("never leases a later sequence while the stream head is pending or live-leased", async () => {
    const stream = await createStream();
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    await withTransaction(database.pool, (connection) => append(connection, stream.streamId, stream.accountId));
    const headOwner = uuid();
    const otherOwner = uuid();
    const headConnection = await database.pool.getConnection();
    await headConnection.beginTransaction();
    let headClaim;
    try {
      headClaim = await claimEvents(headConnection, {
        leaseOwner: headOwner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 3,
      });
      expect(headClaim).toHaveLength(1);
      expect(headClaim[0]?.event.sequence).toBe("1");
      await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
        leaseOwner: otherOwner, leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
      }))).resolves.toEqual([]);
      await headConnection.commit();
    } finally {
      await headConnection.rollback().catch(() => {});
      headConnection.release();
    }

    await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: otherOwner, leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
    }))).resolves.toEqual([]);
    await expect(withTransaction(database.pool, (connection) => completeEventLease(connection, {
      eventId: headClaim![0]!.event.eventId, leaseOwner: headOwner,
      leaseToken: headClaim![0]!.leaseToken, deliveryAttempts: headClaim![0]!.deliveryAttempts,
    }))).resolves.toBe(true);
    await expect(withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: otherOwner, leaseDurationSeconds: 30, limit: 4, maximumAttempts: 3,
    }))).resolves.toEqual([
      expect.objectContaining({ event: expect.objectContaining({ streamId: stream.streamId, sequence: "2" }) }),
    ]);
  });

  it.each([
    { leaseDurationSeconds: 0, limit: 1, maximumAttempts: 3 },
    { leaseDurationSeconds: 301, limit: 1, maximumAttempts: 3 },
    { leaseDurationSeconds: 30, limit: 0, maximumAttempts: 3 },
    { leaseDurationSeconds: 30, limit: 101, maximumAttempts: 3 },
    { leaseDurationSeconds: 30, limit: 1, maximumAttempts: 0 },
    { leaseDurationSeconds: 30, limit: 1, maximumAttempts: 101 },
  ])("rejects invalid bounded lease input %# before SQL", async (bounds) => {
    const connection = { execute: async () => { throw new Error("sql_must_not_run"); } };
    await expect(claimEvents(connection as never, { leaseOwner: uuid(), ...bounds }))
      .rejects.toMatchObject({ code: "event_lease_invalid" });
  });

  it.each([0, 300_001])("rejects release retry delays outside the trusted five-minute window %# before SQL", async (retryDelayMilliseconds) => {
    const connection = { execute: async () => { throw new Error("sql_must_not_run"); } };
    await expect(releaseEventLease(connection as never, {
      eventId: uuid(), leaseOwner: uuid(), leaseToken: uuid(), deliveryAttempts: 1,
      disposition: "retry", retryDelayMilliseconds,
    })).rejects.toMatchObject({ code: "event_lease_invalid" });
  });

  it("commits Task 5 mutation, idempotency, scalar audit, signed event, and stream version together", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    const executor = new MySqlSkyMpActionService({
      pool: database.pool,
      redis: new HintRedis(),
      rateLimitStore,
      clock: { now: () => new Date(now) },
      random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
      channelKeys,
    });
    await expect(executor.execute({ envelope: request, server: authenticated(request, "task6-action-nonce-0000001") }))
      .resolves.toMatchObject({ replayed: false });

    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT ar.state AS action_state, ga.account_id, ga.outcome, ga.before_version, ga.after_version,
          ces.next_sequence, oe.id, oe.stream_id, oe.sequence_number, oe.event_type, oe.schema_version,
          oe.payload, HEX(oe.payload_digest) AS payload_digest, oe.event_key_version,
          oe.event_mac, oe.created_at
       FROM action_requests ar
       JOIN gameplay_audit ga ON ga.correlation_id = ar.correlation_id
       JOIN character_event_streams ces ON ces.character_id = ar.character_id
       JOIN outbox_events oe ON oe.stream_id = ces.id AND oe.correlation_id = ar.correlation_id
       WHERE ar.idempotency_key = ?`,
      [uuidToBuffer(request.idempotencyKey)],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ action_state: "completed", account_id: null, outcome: "accepted", before_version: "0", after_version: "1", next_sequence: "2", event_key_version: "task6-v1" });
    const storedPayload = typeof row.payload === "string" ? JSON.parse(row.payload) as object : row.payload as object;
    await expect(verifyAuthoritativeEventV1({
      eventId: bufferToUuid(row.id as Uint8Array),
      streamId: bufferToUuid(row.stream_id as Uint8Array),
      sequence: String(row.sequence_number),
      schemaVersion: Number(row.schema_version) as 1,
      eventType: row.event_type as "bridge.observation.accepted.v1",
      createdAt: (row.created_at as Date).toISOString(),
      payload: storedPayload as never,
      payloadSha256: String(row.payload_digest).toLowerCase(),
      keyVersion: String(row.event_key_version),
      mac: Buffer.from(row.event_mac as Uint8Array).toString("base64url"),
    }, channelKeys)).resolves.toBe(true);
  });

  it("rolls back Task 5 mutation, idempotency, audit, nonce, signed event, and sequence when audit fails", async () => {
    const binding = await createBinding();
    const request = envelope(binding.bindingId, binding.actorReference);
    await database.pool.query(
      `CREATE TRIGGER task6_fail_audit BEFORE INSERT ON gameplay_audit
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic task6 audit failure'`,
    );
    try {
      const executor = new MySqlSkyMpActionService({
        pool: database.pool,
        redis: new HintRedis(),
        rateLimitStore,
        clock: { now: () => new Date(now) },
        random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
        channelKeys,
      });
      await expect(executor.execute({ envelope: request, server: authenticated(request, "task6-rollback-nonce-00001") }))
        .rejects.toMatchObject({ code: "temporarily_unavailable" });
    } finally {
      await database.pool.query("DROP TRIGGER task6_fail_audit");
    }
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT
        (SELECT COUNT(*) FROM action_requests WHERE character_id = ?) AS actions,
        (SELECT COUNT(*) FROM gameplay_audit WHERE character_id = ?) AS audits,
        (SELECT COUNT(*) FROM outbox_events WHERE stream_id = ?) AS events,
        (SELECT COUNT(*) FROM security_nonces WHERE nonce_digest = ?) AS nonces,
        (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS next_sequence`,
      [uuidToBuffer(binding.accountId), uuidToBuffer(binding.accountId), uuidToBuffer(binding.streamId),
        createHash("sha256").update("task6-rollback-nonce-00001").digest(), uuidToBuffer(binding.streamId)],
    );
    expect({
      actions: Number(rows[0]?.actions),
      audits: Number(rows[0]?.audits),
      events: Number(rows[0]?.events),
      nonces: Number(rows[0]?.nonces),
      nextSequence: String(rows[0]?.next_sequence),
    }).toEqual({ actions: 0, audits: 0, events: 0, nonces: 0, nextSequence: "1" });
  });
});
