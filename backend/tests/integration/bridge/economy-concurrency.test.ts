import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionRegistry } from "../../../src/bridge/actions/action-registry.js";
import { createEconomyTransferRegistration } from "../../../src/bridge/actions/economy-transfer.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import type { ActionEnvelopeV1 } from "../../../src/bridge/protocol/action-envelope.js";
import type { ActionRateLimitStore } from "../../../src/bridge/security/action-rate-limit.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import type { RedisStore } from "../../../src/redis/redis-store.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-05T12:00:00.000Z");
const bindingExpiry = new Date("2027-08-05T12:00:00.000Z");
const channelKeys = {
  async getChannelKeys() {
    return { current: { version: "economy-acceptance-v1", secret: Buffer.alloc(32, 0x45) } };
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
  first: Participant;
  second: Participant;
}

let database: TestMariaDb;
let identifier = 10_000;

function uuid(): string {
  return `019b2000-0000-7000-8000-${String(identifier++).padStart(12, "0")}`;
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

async function createFixture(firstBalance = 500n, secondBalance = 500n): Promise<Fixture> {
  const serverId = uuid();
  const first: Participant = {
    id: uuid(), bindingId: uuid(), streamId: uuid(), actorReference: `actor:first:${identifier}`,
  };
  const second: Participant = {
    id: uuid(), bindingId: uuid(), streamId: uuid(), actorReference: `actor:second:${identifier}`,
  };
  await database.pool.execute(
    `INSERT INTO skymp_servers (
       id, environment, status, public_name, current_key_version, next_key_version,
       capabilities, created_at, updated_at
     ) VALUES (?, 'test', 'active', 'Economy concurrency', 'v1', NULL,
       '{"version":1,"allowed":["actions","economy.transfer"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
  for (const [participant, balance, label] of [
    [first, firstBalance, "First"],
    [second, secondBalance, "Second"],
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
  return { serverId, first, second };
}

function envelope(
  fixture: Fixture,
  source: Participant,
  target: Participant,
  amountMinor: string,
  ids: { idempotencyKey?: string; correlationId?: string } = {},
): ActionEnvelopeV1 {
  return {
    contractVersion: 1,
    actionVersion: 1,
    bindingId: source.bindingId,
    idempotencyKey: ids.idempotencyKey ?? uuid(),
    correlationId: ids.correlationId ?? uuid(),
    actionType: "economy.transfer.v1",
    targets: [{ type: "actor", reference: target.actorReference }],
    observation: {
      actorReference: source.actorReference,
      worldInstance: "world:acceptance:one",
      observedAt: now.toISOString(),
    },
    intent: { amountMinor },
  };
}

function server(fixture: Fixture, rawBody: Buffer, nonce: string): AuthenticatedSkyMpServer {
  const authenticated = {
    id: fixture.serverId,
    environment: "test",
    publicName: "Economy concurrency",
    capabilities: ["actions", "economy.transfer"],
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
  discoveryPool?: Pick<Pool, "execute">;
  redis?: RedisStore;
} = {}): MySqlSkyMpActionService {
  const pool = options.pool ?? database.pool;
  const registration = createEconomyTransferRegistration({
    pool: options.discoveryPool ?? pool,
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
    channelKeys,
  });
  return new MySqlSkyMpActionService({
    pool,
    redis: options.redis ?? new HintRedis(),
    rateLimitStore: new AllowEveryIntent(),
    clock: { now: () => new Date(now) },
    random: { bytes: (length) => Buffer.alloc(length, 0x52), uuidV7: uuid },
    channelKeys,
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

async function economicState(fixture: Fixture) {
  const [wallets] = await database.pool.execute<RowDataPacket[]>(
    `SELECT character_id, balance_minor, version
     FROM character_wallets WHERE character_id IN (?, ?) ORDER BY character_id`,
    [uuidToBuffer(fixture.first.id), uuidToBuffer(fixture.second.id)],
  );
  const [counts] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
       (SELECT COUNT(*) FROM economy_transactions
          WHERE source_character_id IN (?, ?) AND target_character_id IN (?, ?)) AS transfer_count,
       (SELECT COUNT(*) FROM economy_ledger_entries entry
          JOIN economy_transactions transfer ON transfer.id = entry.transaction_id
          WHERE transfer.source_character_id IN (?, ?) AND transfer.target_character_id IN (?, ?)) AS ledger_count,
       (SELECT COUNT(*) FROM action_requests WHERE server_id = ?) AS action_count,
       (SELECT COUNT(*) FROM outbox_events event
          WHERE event.stream_id IN (?, ?)) AS event_count`,
    [uuidToBuffer(fixture.first.id), uuidToBuffer(fixture.second.id),
      uuidToBuffer(fixture.first.id), uuidToBuffer(fixture.second.id),
      uuidToBuffer(fixture.first.id), uuidToBuffer(fixture.second.id),
      uuidToBuffer(fixture.first.id), uuidToBuffer(fixture.second.id),
      uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.first.streamId), uuidToBuffer(fixture.second.streamId)],
  );
  return {
    wallets: wallets.map((row) => ({ balance: BigInt(String(row.balance_minor)), version: BigInt(String(row.version)) })),
    transferCount: Number(counts[0]?.transfer_count),
    ledgerCount: Number(counts[0]?.ledger_count),
    actionCount: Number(counts[0]?.action_count),
    eventCount: Number(counts[0]?.event_count),
  };
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("authoritative economy concurrency", () => {
  it("serializes ten independent debits so five gold cannot be overdrawn", async () => {
    const fixture = await createFixture(5n, 0n);
    const executor = service();
    const attempts = Array.from({ length: 10 }, (_, index) => {
      const request = envelope(fixture, fixture.first, fixture.second, "1");
      return submit(executor, fixture, request, `independent-debit-nonce-${index.toString().padStart(3, "0")}`);
    });

    const outcomes = await Promise.all(attempts);
    expect(outcomes.filter((outcome) => outcome.statusCode === 200)).toHaveLength(5);
    expect(outcomes.filter((outcome) => outcome.statusCode === 409)).toHaveLength(5);
    expect(outcomes.filter((outcome) => JSON.parse(outcome.body.toString("utf8")).code === "insufficient_funds"))
      .toHaveLength(5);
    const state = await economicState(fixture);
    expect(state.wallets.map((wallet) => wallet.balance)).toEqual([0n, 5n]);
    expect(state.wallets.every((wallet) => wallet.balance >= 0n)).toBe(true);
    expect(state.transferCount).toBe(5);
    expect(state.ledgerCount).toBe(10);
    expect(state.actionCount).toBe(10);
    expect(state.eventCount).toBe(10);
  }, 180_000);

  it("collapses fifty concurrent byte-identical requests into one transfer and two ledger rows", async () => {
    const fixture = await createFixture(500n, 100n);
    const executor = service();
    const request = envelope(fixture, fixture.first, fixture.second, "75");
    const rawBody = Buffer.from(JSON.stringify(request));
    const outcomes = await Promise.all(Array.from({ length: 50 }, (_, index) => executor.execute({
      envelope: request,
      server: server(fixture, rawBody, `duplicate-delivery-nonce-${index.toString().padStart(3, "0")}`),
    })));

    expect(outcomes.filter((outcome) => !outcome.replayed)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.replayed)).toHaveLength(49);
    expect(outcomes.every((outcome) => outcome.statusCode === 200 && outcome.body.equals(outcomes[0]!.body))).toBe(true);
    const state = await economicState(fixture);
    expect(state.wallets.map((wallet) => wallet.balance)).toEqual([425n, 175n]);
    expect(state.transferCount).toBe(1);
    expect(state.ledgerCount).toBe(2);
    expect(state.actionCount).toBe(1);
    expect(state.eventCount).toBe(2);
  }, 180_000);

  it("uses one deterministic lock order for simultaneous opposite-direction transfers", async () => {
    const fixture = await createFixture(500n, 500n);
    const executor = service();
    const attempts = Array.from({ length: 20 }, (_, index) => {
      const source = index % 2 === 0 ? fixture.first : fixture.second;
      const target = index % 2 === 0 ? fixture.second : fixture.first;
      const request = envelope(fixture, source, target, "7");
      return submit(executor, fixture, request, `opposite-direction-nonce-${index.toString().padStart(3, "0")}`);
    });

    const outcomes = await Promise.all(attempts);
    expect(outcomes.every((outcome) => outcome.statusCode === 200)).toBe(true);
    const state = await economicState(fixture);
    expect(state.wallets.map((wallet) => wallet.balance)).toEqual([500n, 500n]);
    expect(state.wallets.reduce((sum, wallet) => sum + wallet.balance, 0n)).toBe(1_000n);
    expect(state.transferCount).toBe(20);
    expect(state.ledgerCount).toBe(40);
  }, 180_000);

  it("fails closed when the target actor mapping changes after discovery but before locking", async () => {
    const fixture = await createFixture();
    let changed = false;
    const discoveryPool = {
      async execute(sql: string, values?: unknown[]) {
        const result = await database.pool.execute(sql, values);
        if (!changed && sql.includes("FROM game_connections AS gc")) {
          changed = true;
          await database.pool.execute(
            "UPDATE game_connections SET actor_reference = ? WHERE id = ?",
            [`actor:remapped:${fixture.second.id}`, uuidToBuffer(fixture.second.bindingId)],
          );
        }
        return result;
      },
    } as unknown as Pick<Pool, "execute">;
    const executor = service({ discoveryPool });
    const request = envelope(fixture, fixture.first, fixture.second, "10");

    await expect(submit(executor, fixture, request, "mapping-race-nonce-0001"))
      .rejects.toMatchObject({ code: "permission_denied" });
    expect(changed).toBe(true);
    const state = await economicState(fixture);
    expect(state.wallets.map((wallet) => wallet.balance)).toEqual([500n, 500n]);
    expect(state).toMatchObject({ transferCount: 0, ledgerCount: 0, actionCount: 0, eventCount: 0 });
  });

  it("preserves total currency and nonnegative wallets after every generated commit and exact replay", async () => {
    const fixture = await createFixture(500n, 500n);
    const executor = service();
    let seed = 0x00c0ffee;
    for (let index = 0; index < 24; index += 1) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const source = (seed & 1) === 0 ? fixture.first : fixture.second;
      const target = source === fixture.first ? fixture.second : fixture.first;
      const amountMinor = String((seed % 9) + 1);
      const request = envelope(fixture, source, target, amountMinor);
      const rawBody = Buffer.from(JSON.stringify(request));
      const first = await executor.execute({
        envelope: request,
        server: server(fixture, rawBody, `generated-first-nonce-${index.toString().padStart(3, "0")}`),
      });
      const replay = await executor.execute({
        envelope: request,
        server: server(fixture, rawBody, `generated-replay-nonce-${index.toString().padStart(3, "0")}`),
      });

      expect(first).toMatchObject({ replayed: false, statusCode: 200 });
      expect(replay).toMatchObject({ replayed: true, statusCode: 200 });
      expect(replay.body.equals(first.body)).toBe(true);
      const state = await economicState(fixture);
      expect(state.wallets.every((wallet) => wallet.balance >= 0n)).toBe(true);
      expect(state.wallets.reduce((sum, wallet) => sum + wallet.balance, 0n)).toBe(1_000n);
      expect(state.transferCount).toBe(index + 1);
      expect(state.ledgerCount).toBe((index + 1) * 2);
      expect(state.actionCount).toBe(index + 1);
      expect(state.eventCount).toBe((index + 1) * 2);
    }
  }, 180_000);
});
