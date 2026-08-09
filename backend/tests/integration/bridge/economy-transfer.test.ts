import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionRegistry } from "../../../src/bridge/actions/action-registry.js";
import { createEconomyTransferRegistration } from "../../../src/bridge/actions/economy-transfer.js";
import type { ActionContext, ActionPreparationContext } from "../../../src/bridge/actions/action-registry.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { writeGameplayAudit } from "../../../src/bridge/audit/write-gameplay-audit.js";
import { verifyAuthoritativeEventV1 } from "../../../src/bridge/events/event-mac.js";
import type { ActionEnvelopeV1 } from "../../../src/bridge/protocol/action-envelope.js";
import { createActionRequest } from "../../../src/bridge/repositories/actions.js";
import type { ActionRateLimitStore } from "../../../src/bridge/security/action-rate-limit.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../../src/db/uuid.js";
import { runMigrations } from "../../../src/db/migrate.js";
import type { RedisStore } from "../../../src/redis/redis-store.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-05T12:00:00.000Z");
const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;
const channelKeys = {
  getChannelKeys: async () => ({ current: { version: "economy-test-v1", secret: Buffer.alloc(32, 0x45) } }),
};

let database: TestMariaDb;
let idCounter = 100;

function uuid(): string {
  return `019b1000-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function createAccount(id: string, label: string) {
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

async function createFixture(options: {
  sourceBalance?: bigint;
  targetBalance?: bigint;
  sourceVersion?: bigint;
  targetVersion?: bigint;
  sourceWallet?: boolean;
  targetWallet?: boolean;
  sourceStream?: boolean;
  targetStream?: boolean;
  targetState?: "active" | "closed" | "expired";
  targetExpiresAt?: Date;
  targetOnWrongServer?: boolean;
} = {}) {
  const serverId = uuid();
  const wrongServerId = uuid();
  const sourceId = uuid();
  const targetId = uuid();
  const sourceBindingId = uuid();
  const targetBindingId = uuid();
  const sourceStreamId = uuid();
  const targetStreamId = uuid();
  const sourceActorReference = `actor:source:${sourceId}`;
  const targetActorReference = `actor:target:${targetId}`;
  const correlationId = uuid();
  const idempotencyKey = uuid();

  for (const [id, name] of [[serverId, "Economy"], [wrongServerId, "Wrong"]] as const) {
    await database.pool.execute(
      `INSERT INTO skymp_servers (
        id, environment, status, public_name, current_key_version, next_key_version,
        capabilities, created_at, updated_at
      ) VALUES (?, 'test', 'active', ?, 'v1', NULL,
        '{"version":1,"allowed":["actions","economy.transfer"]}', ?, ?)`,
      [uuidToBuffer(id), `${name} ${id.slice(-4)}`, now, now],
    );
  }
  await createAccount(sourceId, `Source ${sourceId.slice(-4)}`);
  await createAccount(targetId, `Target ${targetId.slice(-4)}`);
  if (options.sourceWallet !== false) {
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      [uuidToBuffer(sourceId), (options.sourceBalance ?? 500n).toString(), (options.sourceVersion ?? 1n).toString(), now, now],
    );
  }
  if (options.targetWallet !== false) {
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      [uuidToBuffer(targetId), (options.targetBalance ?? 100n).toString(), (options.targetVersion ?? 1n).toString(), now, now],
    );
  }
  if (options.sourceStream !== false) {
    await database.pool.execute(
      "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
      [uuidToBuffer(sourceStreamId), uuidToBuffer(sourceId), now, now],
    );
  }
  if (options.targetStream !== false) {
    await database.pool.execute(
      "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
      [uuidToBuffer(targetStreamId), uuidToBuffer(targetId), now, now],
    );
  }
  await database.pool.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference,
      state, version, created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, ?, NULL)`,
    [uuidToBuffer(sourceBindingId), uuidToBuffer(serverId), uuidToBuffer(sourceId), uuidToBuffer(sourceId),
      sourceActorReference, now, new Date("2026-08-05T12:05:00.000Z")],
  );
  await database.pool.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference,
      state, version, created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?)`,
    [uuidToBuffer(targetBindingId), uuidToBuffer(options.targetOnWrongServer ? wrongServerId : serverId),
      uuidToBuffer(targetId), uuidToBuffer(targetId), targetActorReference, options.targetState ?? "active", now,
      options.targetExpiresAt ?? new Date("2026-08-05T12:05:00.000Z"), options.targetState === "active" || options.targetState === undefined ? null : now],
  );

  return {
    serverId, wrongServerId, sourceId, targetId, sourceBindingId, targetBindingId,
    sourceStreamId, targetStreamId, sourceActorReference, targetActorReference,
    correlationId, idempotencyKey,
  };
}

function contexts(fixture: Fixture, targetActorReference = fixture.targetActorReference) {
  const context: ActionContext = {
    serverId: fixture.serverId,
    characterId: fixture.sourceId,
    bindingId: fixture.sourceBindingId,
    idempotencyKey: fixture.idempotencyKey,
    correlationId: fixture.correlationId,
    requestDigest: "a".repeat(64),
  };
  const preparation: ActionPreparationContext = {
    ...context,
    targets: [{ type: "actor", reference: targetActorReference }],
    observation: {
      actorReference: fixture.sourceActorReference,
      worldInstance: "world:test:one",
      observedAt: now.toISOString(),
    },
  };
  return { context, preparation };
}

function registration(clock: () => Date = () => new Date(now)) {
  return createEconomyTransferRegistration({
    pool: database.pool,
    clock: { now: clock },
    random: { bytes: (length: number) => Buffer.alloc(length, 0x51), uuidV7: uuid },
    channelKeys,
  });
}

class EconomyRedis implements RedisStore {
  readonly values = new Map<string, string>();
  unavailable = false;
  async setIfAbsent(key: string, value: string) {
    if (this.unavailable) throw new Error("redis_unavailable");
    if (this.values.has(key)) return false;
    this.values.set(key, value);
    return true;
  }
  async get(key: string) {
    if (this.unavailable) throw new Error("redis_unavailable");
    return this.values.get(key) ?? null;
  }
  async delete(key: string) { this.values.delete(key); }
  async ping() { return !this.unavailable; }
  async close() {}
}

class EconomyRateStore implements ActionRateLimitStore {
  unavailable = false;
  mutationCalls = 0;
  replayCalls = 0;
  async consume(input: Parameters<ActionRateLimitStore["consume"]>[0]) {
    if (input.key.includes(":replay-query:")) this.replayCalls += 1;
    else this.mutationCalls += 1;
    if (this.unavailable) throw new Error("redis_unavailable");
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

function economyEnvelope(fixture: Fixture, amountMinor: string): ActionEnvelopeV1 {
  return {
    contractVersion: 1,
    actionVersion: 1,
    bindingId: fixture.sourceBindingId,
    idempotencyKey: fixture.idempotencyKey,
    correlationId: fixture.correlationId,
    actionType: "economy.transfer.v1",
    targets: [{ type: "actor", reference: fixture.targetActorReference }],
    observation: {
      actorReference: fixture.sourceActorReference,
      worldInstance: "world:test:one",
      observedAt: now.toISOString(),
    },
    intent: { amountMinor },
  };
}

function economyServer(
  fixture: Fixture,
  rawBody: Buffer,
  nonce: string,
  serverCapabilities: readonly string[] = ["actions", "economy.transfer"],
): AuthenticatedSkyMpServer {
  const server = {
    id: fixture.serverId,
    environment: "test",
    publicName: "Economy",
    capabilities: serverCapabilities,
    keyVersion: "v1",
  } as AuthenticatedSkyMpServer;
  Object.defineProperties(server, {
    requestDigest: { value: createHash("sha256").update(rawBody).digest() },
    requestTimestamp: { value: now },
    nonceDigest: { value: createHash("sha256").update(nonce).digest() },
    nonceExpiresAt: { value: new Date("2026-08-05T12:02:00.000Z") },
  });
  return Object.freeze(server);
}

function economyService(redis: EconomyRedis, rateLimitStore: EconomyRateStore, pool: Pool = database.pool) {
  return new MySqlSkyMpActionService({
    pool,
    redis,
    rateLimitStore,
    clock: { now: () => new Date(now) },
    random: { bytes: (length: number) => Buffer.alloc(length, 0x51), uuidV7: uuid },
    channelKeys,
    registry: new ActionRegistry([registration()]),
  });
}

async function executeTransfer(fixture: Fixture, amountMinor: string, options: {
  targetActorReference?: string;
  writeAcceptedAudits?: boolean;
  action?: ReturnType<typeof registration>;
} = {}) {
  const action = options.action ?? registration();
  const { context, preparation } = contexts(fixture, options.targetActorReference);
  const intent = { amountMinor };
  const prepared = await action.prepare(preparation, intent);
  return withTransaction(database.pool, async (connection) => {
    const authority = await action.lockAuthority(connection, context, prepared);
    await createActionRequest(connection, {
      id: uuid(), serverId: context.serverId, characterId: context.characterId,
      idempotencyKey: context.idempotencyKey, requestDigest: context.requestDigest,
      actionType: action.type, actionVersion: action.version, state: "received",
      responseCode: null, responsePayload: null, amountMinor: BigInt(amountMinor),
      correlationId: context.correlationId, createdAt: now, updatedAt: now,
    });
    const outcome = await action.handler.execute(connection, context, intent, authority);
    if (outcome.kind === "accepted" && options.writeAcceptedAudits !== false) {
      for (const projection of action.auditProjection(context, intent, outcome)) {
        await writeGameplayAudit(connection, {
          serverId: context.serverId,
          characterId: projection.characterId,
          actionType: action.type,
          aggregateType: projection.aggregateType,
          aggregateId: projection.aggregateId,
          beforeVersion: projection.beforeVersion,
          afterVersion: projection.afterVersion,
          outcomeCode: projection.outcomeCode,
          correlationId: context.correlationId,
        }, { id: uuid(), createdAt: now });
      }
    }
    return outcome;
  });
}

async function mutationState(fixture: Fixture) {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
      (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS source_balance,
      (SELECT version FROM character_wallets WHERE character_id = ?) AS source_version,
      (SELECT balance_minor FROM character_wallets WHERE character_id = ?) AS target_balance,
      (SELECT version FROM character_wallets WHERE character_id = ?) AS target_version,
      (SELECT COUNT(*) FROM economy_transactions WHERE correlation_id = ?) AS transfer_count,
      (SELECT COUNT(*) FROM economy_ledger_entries le JOIN economy_transactions et ON et.id = le.transaction_id WHERE et.correlation_id = ?) AS ledger_count,
      (SELECT COUNT(*) FROM gameplay_audit WHERE correlation_id = ?) AS audit_count,
      (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS source_sequence,
      (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS target_sequence,
      (SELECT COUNT(*) FROM outbox_events WHERE correlation_id = ?) AS event_count`,
    [uuidToBuffer(fixture.sourceId), uuidToBuffer(fixture.sourceId), uuidToBuffer(fixture.targetId),
      uuidToBuffer(fixture.targetId), uuidToBuffer(fixture.correlationId), uuidToBuffer(fixture.correlationId),
      uuidToBuffer(fixture.correlationId), uuidToBuffer(fixture.sourceStreamId), uuidToBuffer(fixture.targetStreamId),
      uuidToBuffer(fixture.correlationId)],
  );
  const row = rows[0] ?? {};
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : String(value)]));
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("atomic authoritative economy transfer", () => {
  it("recovers a lost accepted response as one exact durable mutation without re-entering the high-risk limiter", async () => {
    const fixture = await createFixture();
    const request = economyEnvelope(fixture, "125");
    const rawBody = Buffer.from(JSON.stringify(request));
    const redis = new EconomyRedis();
    const rateLimitStore = new EconomyRateStore();
    const executor = economyService(redis, rateLimitStore);

    const first = await executor.execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-accepted-first-nonce-01"),
    });
    redis.unavailable = true;
    rateLimitStore.unavailable = true;
    const replay = await executor.execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-accepted-replay-nonce-1"),
    });

    expect(first).toMatchObject({ replayed: false, statusCode: 200 });
    expect(replay).toMatchObject({ replayed: true, statusCode: 200 });
    expect(replay.body.equals(first.body)).toBe(true);
    expect(rateLimitStore.mutationCalls).toBe(1);
    expect(await mutationState(fixture)).toMatchObject({
      source_balance: "375",
      target_balance: "225",
      transfer_count: "1",
      ledger_count: "2",
      audit_count: "2",
      event_count: "2",
    });
  });

  it("replays a durable rejection after balances change without mutation or a second high-risk allowance", async () => {
    const fixture = await createFixture({ sourceBalance: 5n });
    const request = economyEnvelope(fixture, "10");
    const rawBody = Buffer.from(JSON.stringify(request));
    const redis = new EconomyRedis();
    const rateLimitStore = new EconomyRateStore();
    const executor = economyService(redis, rateLimitStore);

    const first = await executor.execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-rejected-first-nonce-01"),
    });
    await database.pool.execute(
      "UPDATE character_wallets SET balance_minor = 500 WHERE character_id = ?",
      [uuidToBuffer(fixture.sourceId)],
    );
    redis.unavailable = true;
    rateLimitStore.unavailable = true;
    const replay = await executor.execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-rejected-replay-nonce-1"),
    });

    expect(first).toMatchObject({ replayed: false, statusCode: 409 });
    expect(replay).toMatchObject({ replayed: true, statusCode: 409 });
    expect(replay.body.equals(first.body)).toBe(true);
    expect(JSON.parse(first.body.toString("utf8"))).toMatchObject({
      code: "insufficient_funds",
      result: { amountMinor: "10" },
    });
    expect(rateLimitStore.mutationCalls).toBe(1);
    expect(await mutationState(fixture)).toMatchObject({
      source_balance: "500",
      target_balance: "100",
      transfer_count: "0",
      ledger_count: "0",
      audit_count: "1",
      event_count: "0",
    });
    const [actions] = await database.pool.execute<RowDataPacket[]>(
      "SELECT state, response_code FROM action_requests WHERE server_id = ? AND idempotency_key = ?",
      [uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.idempotencyKey)],
    );
    expect(actions).toEqual([expect.objectContaining({ state: "rejected", response_code: "insufficient_funds" })]);
  });

  it("fails a genuinely new high-risk mutation closed when its Redis limiter is unavailable", async () => {
    const fixture = await createFixture();
    const request = economyEnvelope(fixture, "10");
    const rawBody = Buffer.from(JSON.stringify(request));
    const redis = new EconomyRedis();
    const rateLimitStore = new EconomyRateStore();
    rateLimitStore.unavailable = true;

    await expect(economyService(redis, rateLimitStore).execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-new-unavailable-nonce-001"),
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(rateLimitStore.mutationCalls).toBe(1);
    expect(await mutationState(fixture)).toMatchObject({
      source_balance: "500",
      target_balance: "100",
      transfer_count: "0",
      ledger_count: "0",
      audit_count: "0",
      event_count: "0",
    });
  });

  it("denies economy before replay or mutation handling when the authenticated server has only generic actions", async () => {
    const fixture = await createFixture();
    const request = economyEnvelope(fixture, "10");
    const rawBody = Buffer.from(JSON.stringify(request));
    const rateLimitStore = new EconomyRateStore();

    await expect(economyService(new EconomyRedis(), rateLimitStore).execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-generic-only-nonce-0001", ["actions"]),
    })).rejects.toMatchObject({ code: "permission_denied" });
    expect(rateLimitStore.replayCalls).toBe(0);
    expect(rateLimitStore.mutationCalls).toBe(0);
    const [actions] = await database.pool.execute<RowDataPacket[]>(
      "SELECT COUNT(*) AS count FROM action_requests WHERE server_id = ? AND idempotency_key = ?",
      [uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.idempotencyKey)],
    );
    expect(Number(actions[0]?.count)).toBe(0);
  });

  it.each([
    ["capability revocation", "capabilities", '{"version":1,"allowed":["actions"]}'],
    ["environment reassignment", "environment", "production"],
  ] as const)("revalidates %s on the transactionally locked server row", async (_label, column, value) => {
    const fixture = await createFixture();
    const request = economyEnvelope(fixture, "10");
    const rawBody = Buffer.from(JSON.stringify(request));
    const rateLimitStore = new EconomyRateStore();
    const blocker = await database.pool.getConnection();
    await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [uuidToBuffer(fixture.sourceId)]);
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
            const member = Reflect.get(target, property, target);
            return typeof member === "function" ? member.bind(target) : member;
          },
        });
      },
    } as unknown as Pool;
    const pending = economyService(new EconomyRedis(), rateLimitStore, wrappedPool).execute({
      envelope: request,
      server: economyServer(fixture, rawBody, `economy-locked-${column}-nonce-0001`),
    });
    try {
      await accountLockAttempted;
      await database.pool.execute(
        `UPDATE skymp_servers SET ${column} = ?, updated_at = ? WHERE id = ?`,
        [value, now, uuidToBuffer(fixture.serverId)],
      );
      await blocker.commit();
      await expect(pending).rejects.toMatchObject({ code: "permission_denied" });
      expect(rateLimitStore.mutationCalls).toBe(1);
      expect(await mutationState(fixture)).toMatchObject({
        source_balance: "500",
        target_balance: "100",
        transfer_count: "0",
        ledger_count: "0",
        audit_count: "0",
        event_count: "0",
      });
      const [actions] = await database.pool.execute<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM action_requests WHERE server_id = ? AND idempotency_key = ?",
        [uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.idempotencyKey)],
      );
      expect(Number(actions[0]?.count)).toBe(0);
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
    }
  });

  it("preserves a registered non-durable authority denial without creating an action outcome", async () => {
    const fixture = await createFixture({ targetState: "closed" });
    const request = economyEnvelope(fixture, "10");
    const rawBody = Buffer.from(JSON.stringify(request));
    const rateLimitStore = new EconomyRateStore();

    await expect(economyService(new EconomyRedis(), rateLimitStore).execute({
      envelope: request,
      server: economyServer(fixture, rawBody, "economy-denied-target-nonce-0001"),
    })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await mutationState(fixture)).toMatchObject({
      source_balance: "500",
      target_balance: "100",
      transfer_count: "0",
      ledger_count: "0",
      audit_count: "0",
      event_count: "0",
    });
    const [actions] = await database.pool.execute<RowDataPacket[]>(
      "SELECT COUNT(*) AS count FROM action_requests WHERE server_id = ? AND idempotency_key = ?",
      [uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.idempotencyKey)],
    );
    expect(Number(actions[0]?.count)).toBe(0);
  });

  it("uses the registered source-wallet projection for an exact-body digest conflict", async () => {
    const fixture = await createFixture();
    const request = economyEnvelope(fixture, "10");
    const compact = Buffer.from(JSON.stringify(request));
    const pretty = Buffer.from(JSON.stringify(request, null, 2));
    const redis = new EconomyRedis();
    const rateLimitStore = new EconomyRateStore();
    const executor = economyService(redis, rateLimitStore);
    await executor.execute({
      envelope: request,
      server: economyServer(fixture, compact, "economy-conflict-first-nonce-001"),
    });

    await expect(executor.execute({
      envelope: request,
      server: economyServer(fixture, pretty, "economy-conflict-second-nonce-01"),
    })).rejects.toMatchObject({ code: "conflict" });

    const [audits] = await database.pool.execute<RowDataPacket[]>(
      `SELECT aggregate_type, aggregate_id, before_version, after_version, outcome
       FROM gameplay_audit WHERE correlation_id = ? AND outcome = 'rejected'`,
      [uuidToBuffer(fixture.correlationId)],
    );
    expect(audits).toEqual([expect.objectContaining({
      aggregate_type: "character-wallet",
      aggregate_id: fixture.sourceId,
      before_version: null,
      after_version: null,
      outcome: "rejected",
    })]);
    expect(rateLimitStore.mutationCalls).toBe(1);
  });

  it("commits balanced wallets, ledger, allow-listed audits, and signed participant events without leaking the target balance", async () => {
    const fixture = await createFixture();
    const outcome = await executeTransfer(fixture, "125");
    expect(outcome).toEqual({
      kind: "accepted",
      result: { transactionId: expect.any(String), amountMinor: "125", balanceMinor: "375", walletVersion: "2" },
    });
    if (outcome.kind !== "accepted") throw new Error("expected accepted transfer");
    expect(Object.keys(outcome.result).sort()).toEqual(["amountMinor", "balanceMinor", "transactionId", "walletVersion"]);
    expect(JSON.stringify(outcome)).not.toContain("225");

    const state = await mutationState(fixture);
    expect(state).toMatchObject({
      source_balance: "375", source_version: "2", target_balance: "225", target_version: "2",
      transfer_count: "1", ledger_count: "2", audit_count: "2",
      source_sequence: "2", target_sequence: "2", event_count: "2",
    });
    const [ledger] = await database.pool.execute<RowDataPacket[]>(
      `SELECT entry_number, delta_minor, balance_after_minor, wallet_version
       FROM economy_ledger_entries le JOIN economy_transactions et ON et.id = le.transaction_id
       WHERE et.correlation_id = ? ORDER BY entry_number`,
      [uuidToBuffer(fixture.correlationId)],
    );
    expect(ledger.map((row) => ({
      entry: Number(row.entry_number), delta: String(row.delta_minor), balance: String(row.balance_after_minor), version: String(row.wallet_version),
    }))).toEqual([
      { entry: 1, delta: "-125", balance: "375", version: "2" },
      { entry: 2, delta: "125", balance: "225", version: "2" },
    ]);
    expect(ledger.reduce((sum, row) => sum + BigInt(row.delta_minor), 0n)).toBe(0n);

    const [audits] = await database.pool.execute<RowDataPacket[]>(
      "SELECT action_type, aggregate_type, aggregate_id, before_version, after_version, outcome FROM gameplay_audit WHERE correlation_id = ? ORDER BY aggregate_id",
      [uuidToBuffer(fixture.correlationId)],
    );
    expect(audits.map((row) => ({
      actionType: row.action_type, aggregateType: row.aggregate_type, aggregateId: row.aggregate_id,
      before: String(row.before_version), after: String(row.after_version), outcome: row.outcome,
    }))).toEqual([
      { actionType: "economy.transfer.v1", aggregateType: "character-wallet", aggregateId: fixture.sourceId, before: "1", after: "2", outcome: "accepted" },
      { actionType: "economy.transfer.v1", aggregateType: "character-wallet", aggregateId: fixture.targetId, before: "1", after: "2", outcome: "accepted" },
    ].sort((left, right) => left.aggregateId.localeCompare(right.aggregateId)));

    const [events] = await database.pool.execute<RowDataPacket[]>(
      `SELECT oe.id, oe.stream_id, oe.sequence_number, oe.schema_version, oe.event_type, oe.payload,
        oe.payload_digest, oe.event_key_version, oe.event_mac, oe.created_at
       FROM outbox_events oe WHERE oe.correlation_id = ? ORDER BY JSON_UNQUOTE(JSON_EXTRACT(oe.payload, '$.direction'))`,
      [uuidToBuffer(fixture.correlationId)],
    );
    expect(events).toHaveLength(2);
    for (const row of events) {
      const payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload;
      await expect(verifyAuthoritativeEventV1({
        eventId: bufferToUuid(row.id), streamId: bufferToUuid(row.stream_id), sequence: String(row.sequence_number),
        schemaVersion: Number(row.schema_version) as 1, eventType: row.event_type,
        createdAt: (row.created_at as Date).toISOString(), payload,
        payloadSha256: Buffer.from(row.payload_digest).toString("hex"), keyVersion: row.event_key_version,
        mac: Buffer.from(row.event_mac).toString("base64url"),
      }, channelKeys)).resolves.toBe(true);
    }
    expect(events.map((row) => (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload).direction).sort())
      .toEqual(["credit", "debit"]);
  });

  it.each([
    ["insufficient funds", { sourceBalance: 99n }, "100", "insufficient_funds"],
    ["target signed balance overflow", { targetBalance: maximumSignedBigInt }, "1", "balance_limit_exceeded"],
    ["source wallet version exhaustion", { sourceVersion: maximumUnsignedBigInt }, "1", "balance_limit_exceeded"],
    ["target wallet version exhaustion", { targetVersion: maximumUnsignedBigInt }, "1", "balance_limit_exceeded"],
  ] as const)("returns a durable %s outcome before any economic, audit, or event mutation", async (_label, fixtureOptions, amountMinor, code) => {
    const fixture = await createFixture(fixtureOptions);
    const before = await mutationState(fixture);
    await expect(executeTransfer(fixture, amountMinor)).resolves.toEqual({ kind: "rejected", code, result: { amountMinor } });
    const after = await mutationState(fixture);
    expect(after).toMatchObject({ ...before, transfer_count: "0", ledger_count: "0", audit_count: "0", event_count: "0" });
  });

  it.each([
    ["missing source wallet", { sourceWallet: false }, "temporarily_unavailable"],
    ["missing target wallet", { targetWallet: false }, "temporarily_unavailable"],
    ["missing source stream", { sourceStream: false }, "temporarily_unavailable"],
    ["missing target stream", { targetStream: false }, "temporarily_unavailable"],
  ] as const)("fails a broken deployment invariant for %s without partial mutation", async (_label, fixtureOptions, code) => {
    const fixture = await createFixture(fixtureOptions);
    await expect(executeTransfer(fixture, "1")).rejects.toMatchObject({ code });
    expect(await mutationState(fixture)).toMatchObject({ transfer_count: "0", ledger_count: "0", audit_count: "0", event_count: "0" });
  });

  it("rejects self-transfer from the authenticated source identity", async () => {
    const fixture = await createFixture();
    await expect(executeTransfer(fixture, "1", { targetActorReference: fixture.sourceActorReference }))
      .rejects.toMatchObject({ code: "request_invalid" });
    expect(await mutationState(fixture)).toMatchObject({ transfer_count: "0", ledger_count: "0", event_count: "0" });
  });

  it.each([
    ["closed target", { targetState: "closed" as const }],
    ["expired target binding", { targetExpiresAt: new Date("2026-08-05T11:59:59.999Z") }],
    ["wrong-server actor reference", { targetOnWrongServer: true }],
  ])("rejects an %s as non-durable permission denial", async (_label, fixtureOptions) => {
    const fixture = await createFixture(fixtureOptions);
    await expect(executeTransfer(fixture, "1")).rejects.toMatchObject({ code: "permission_denied" });
    expect(await mutationState(fixture)).toMatchObject({ transfer_count: "0", ledger_count: "0", audit_count: "0", event_count: "0" });
  });

  it("rejects an ambiguous discovery result instead of selecting a target", async () => {
    const fixture = await createFixture();
    const { preparation } = contexts(fixture);
    const duplicateRow = {
      binding_id: uuidToBuffer(fixture.targetBindingId), server_id: uuidToBuffer(fixture.serverId),
      account_id: uuidToBuffer(fixture.targetId), character_id: uuidToBuffer(fixture.targetId),
      actor_reference: fixture.targetActorReference, state: "active", expires_at: new Date("2026-08-05T12:05:00.000Z"),
      account_state: "active", game_ready: 1, whitelist_state: "approved", email_verified_at: now,
    };
    const action = createEconomyTransferRegistration({
      pool: { execute: async () => [[duplicateRow, duplicateRow]] } as never,
      clock: { now: () => new Date(now) }, random: { bytes: () => Buffer.alloc(1), uuidV7: uuid }, channelKeys,
    });
    await expect(action.prepare(preparation, { amountMinor: "1" })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("revalidates target mapping under authority locks", async () => {
    const fixture = await createFixture();
    const action = registration();
    const { context, preparation } = contexts(fixture);
    const prepared = await action.prepare(preparation, { amountMinor: "1" });
    await database.pool.execute(
      "UPDATE game_connections SET actor_reference = ? WHERE id = ?",
      [`actor:changed:${fixture.targetId}`, uuidToBuffer(fixture.targetBindingId)],
    );
    await expect(withTransaction(database.pool, (connection) => action.lockAuthority(connection, context, prepared)))
      .rejects.toMatchObject({ code: "permission_denied" });
  });

  it("revalidates target account eligibility under authority locks", async () => {
    const fixture = await createFixture();
    const action = registration();
    const { context, preparation } = contexts(fixture);
    const prepared = await action.prepare(preparation, { amountMinor: "1" });
    await database.pool.execute("UPDATE accounts SET state = 'locked' WHERE id = ?", [uuidToBuffer(fixture.targetId)]);
    await expect(withTransaction(database.pool, (connection) => action.lockAuthority(connection, context, prepared)))
      .rejects.toMatchObject({ code: "permission_denied" });
  });

  it("samples expiry time after waiting for the locked bindings", async () => {
    const expiry = new Date("2026-08-05T12:00:00.500Z");
    const fixture = await createFixture({ targetExpiresAt: expiry });
    let clockValue = new Date("2026-08-05T12:00:00.000Z");
    const action = registration(() => new Date(clockValue));
    const { context, preparation } = contexts(fixture);
    const prepared = await action.prepare(preparation, { amountMinor: "1" });
    const blocker = await database.pool.getConnection();
    const worker = await database.pool.getConnection();
    await blocker.beginTransaction();
    await worker.beginTransaction();
    try {
      await blocker.execute("SELECT id FROM game_connections WHERE id = ? FOR UPDATE", [uuidToBuffer(fixture.targetBindingId)]);
      let reachedBindingLock!: () => void;
      const bindingLockReached = new Promise<void>((resolve) => { reachedBindingLock = resolve; });
      const wrappedWorker = new Proxy(worker, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property === "execute" && typeof value === "function") {
            return (sql: string, values: unknown[]) => {
              if (sql.includes("FROM game_connections")) reachedBindingLock();
              return Reflect.apply(value, target, [sql, values]);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const lockAttempt = action.lockAuthority(wrappedWorker as never, context, prepared);
      const observedLockAttempt = lockAttempt.then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error }),
      );
      await bindingLockReached;
      clockValue = new Date("2026-08-05T12:00:01.000Z");
      await blocker.commit();
      await expect(observedLockAttempt).resolves.toMatchObject({
        status: "rejected",
        error: { code: "permission_denied" },
      });
    } finally {
      await blocker.rollback().catch(() => undefined);
      await worker.rollback().catch(() => undefined);
      blocker.release();
      worker.release();
    }
  });

  it("fails closed when accepted audit metadata is missing from a cloned outcome", async () => {
    const fixture = await createFixture();
    const action = registration();
    const outcome = await executeTransfer(fixture, "10", { action, writeAcceptedAudits: false });
    if (outcome.kind !== "accepted") throw new Error("expected accepted transfer");
    const { context } = contexts(fixture);
    expect(action.auditProjection(context, { amountMinor: "10" }, outcome)).toHaveLength(2);
    const clonedOutcome = { kind: "accepted" as const, result: { ...outcome.result } };
    expect(() => action.auditProjection(context, { amountMinor: "10" }, clonedOutcome))
      .toThrow(expect.objectContaining({ code: "temporarily_unavailable" }));
  });

  it("classifies an invalid internal clock value as transient without querying target authority", async () => {
    const fixture = await createFixture();
    let queried = false;
    const action = createEconomyTransferRegistration({
      pool: { execute: async () => { queried = true; return [[]]; } } as never,
      clock: { now: () => new Date(Number.NaN) },
      random: { bytes: (length: number) => Buffer.alloc(length), uuidV7: uuid },
      channelKeys,
    });
    const { preparation } = contexts(fixture);
    await expect(action.prepare(preparation, { amountMinor: "1" }))
      .rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(queried).toBe(false);
  });

  it("rejects amount overflow before SQL mutation", async () => {
    const fixture = await createFixture();
    const action = registration();
    expect(action.intentValidator({ amountMinor: "9223372036854775808" })).toBe(false);
    await expect(executeTransfer(fixture, "9223372036854775808")).rejects.toMatchObject({ code: "request_invalid" });
    expect(await mutationState(fixture)).toMatchObject({ transfer_count: "0", ledger_count: "0", event_count: "0" });
  });

  it.each([
    ["quarantined stream", async (fixture: Fixture) => {
      await executeTransfer(fixture, "1", { writeAcceptedAudits: false });
      const [events] = await database.pool.execute<RowDataPacket[]>(
        "SELECT id, sequence_number FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number DESC LIMIT 1",
        [uuidToBuffer(fixture.targetStreamId)],
      );
      await database.pool.execute(
        `INSERT INTO bridge_stream_recovery (
          stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
          operator_id, recovery_action, correlation_id, quarantined_at, recovered_at, updated_at
        ) VALUES (?, ?, ?, 5, 'quarantined', NULL, NULL, NULL, ?, NULL, ?)`,
        [uuidToBuffer(fixture.targetStreamId), events[0]?.id, String(events[0]?.sequence_number), now, now],
      );
      fixture.correlationId = uuid();
      fixture.idempotencyKey = uuid();
    }],
    ["stream sequence exhaustion", async (fixture: Fixture) => {
      await database.pool.execute("UPDATE character_event_streams SET next_sequence = ? WHERE id = ?", [maximumUnsignedBigInt.toString(), uuidToBuffer(fixture.targetStreamId)]);
    }],
  ] as const)("rolls back the entire transfer for %s", async (_label, arrange) => {
    const fixture = await createFixture();
    await arrange(fixture);
    const before = await mutationState(fixture);
    await expect(executeTransfer(fixture, "10")).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(await mutationState(fixture)).toEqual(before);
  });
});
