import { createHmac } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import { MySqlTicketRepository } from "../../src/repositories/tickets.js";
import { GameTicketService } from "../../src/services/game-tickets.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const audience = "skymp:test:veloria-one";
const accessDigestKey = Buffer.alloc(32, 0x41);
const ticketDigestKey = Buffer.alloc(32, 0x42);
const auditSourceDigestKey = Buffer.alloc(32, 0x43);
let database: TestMariaDb;
let idCounter = 900;
let randomSeed = 10;

function binaryUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

function uuid(): string {
  return `01987056-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;
}

function hmac(value: string, key: Uint8Array, domain: string): Buffer {
  return createHmac("sha256", key).update(domain, "utf8").update(value, "utf8").digest();
}

function signal() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

function service(pool: Pool = database.pool): GameTicketService {
  const seed = randomSeed++;
  return new GameTicketService({
    tickets: new MySqlTicketRepository(pool),
    clock: { now: () => new Date(now) },
    random: {
      bytes: (length) => Buffer.alloc(length, seed),
      uuidV7: uuid,
    },
    accessDigestKey,
    ticketDigestKey,
    auditSourceDigestKey,
    audience,
    environment: "test",
    lifetimeSeconds: 60,
  });
}

async function createAccess(options: {
  state?: "active" | "locked" | "disabled";
  verified?: boolean;
  gameReady?: boolean;
  whitelistState?: "approved" | "pending" | "denied";
  accountAuthVersion?: number;
  sessionAuthVersion?: number;
  accessExpiresAt?: Date;
} = {}) {
  const uniqueSeed = (idCounter % 150) + 50;
  const accountId = uuid();
  const sessionId = uuid();
  const familyId = uuid();
  const accessToken = Buffer.alloc(32, uniqueSeed).toString("base64url");
  const email = `${accountId.slice(-12)}@example.test`;
  const character = `Hero ${accountId.slice(-12)}`;
  const accountAuthVersion = options.accountAuthVersion ?? 1;
  await database.pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
      auth_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, ?, ?, ?, ?, ?, ?)`,
    [
      binaryUuid(accountId), email, Buffer.from(email), character, Buffer.from(character.toLowerCase()),
      options.verified === false ? null : now, now, options.state ?? "active",
      options.gameReady === false ? 0 : 1, options.whitelistState ?? "approved",
      accountAuthVersion, now, now,
    ],
  );
  await database.pool.execute(
    `INSERT INTO refresh_sessions (
      id, refresh_digest, account_id, family_id, auth_version, access_digest,
      access_expires_at, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      binaryUuid(sessionId), Buffer.alloc(32, uniqueSeed + 1), binaryUuid(accountId), binaryUuid(familyId),
      options.sessionAuthVersion ?? accountAuthVersion,
      hmac(accessToken, accessDigestKey, "veloria:launcher-access:v1\0"),
      options.accessExpiresAt ?? new Date("2026-08-04T12:15:00.000Z"),
      new Date("2026-09-03T12:00:00.000Z"), now, now,
    ],
  );
  return { accountId, accessToken };
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("MariaDB game-ticket issuance and consumption", () => {
  it("rejects a repository caller that attempts to persist a ticket beyond sixty seconds", async () => {
    const access = await createAccess();
    const repository = new MySqlTicketRepository(database.pool);
    await expect(repository.issue({
      id: uuid(),
      accessDigest: hmac(access.accessToken, accessDigestKey, "veloria:launcher-access:v1\0"),
      ticketDigest: Buffer.alloc(32, 0x71),
      purpose: "admission",
      audience,
      environment: "test",
      expiresAt: new Date("2026-08-04T12:01:00.001Z"),
      createdAt: now,
      audit: { id: uuid(), correlationId: uuid(), sourceHash: null },
    })).rejects.toMatchObject({ code: "repository_invalid" });
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM game_tickets WHERE account_id = ?",
      [binaryUuid(access.accountId)],
    );
    expect(rows).toEqual([]);
  });

  it("stores only purpose-HMAC digests, the current auth version, and an allow-listed audit row atomically", async () => {
    const access = await createAccess();
    const response = await service().issue(access.accessToken, "203.0.113.10");
    const [tickets] = await database.pool.query<RowDataPacket[]>(
      `SELECT id, ticket_digest, account_id, auth_version, purpose, audience, environment,
        expires_at, consumed_at, created_at FROM game_tickets WHERE account_id = ?`,
      [binaryUuid(access.accountId)],
    );
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({
      ticket_digest: hmac(response.ticket, ticketDigestKey, "veloria:game-ticket:v1\0"),
      account_id: binaryUuid(access.accountId),
      auth_version: "1",
      purpose: "admission",
      audience: Buffer.from(audience),
      environment: "test",
      expires_at: new Date("2026-08-04T12:01:00.000Z"),
      consumed_at: null,
      created_at: now,
    });
    expect(JSON.stringify(tickets)).not.toContain(response.ticket);
    expect(JSON.stringify(tickets)).not.toContain(access.accessToken);

    const [audits] = await database.pool.query<RowDataPacket[]>(
      `SELECT category, result, account_id, OCTET_LENGTH(correlation_id) AS correlation_length,
        OCTET_LENGTH(source_hash) AS source_length, created_at
       FROM auth_audit WHERE account_id = ?`,
      [binaryUuid(access.accountId)],
    );
    expect(audits).toEqual([{
      category: "ticket_issued",
      result: "succeeded",
      account_id: binaryUuid(access.accountId),
      correlation_length: 16,
      source_length: 32,
      created_at: now,
    }]);
    const [auditColumns] = await database.pool.query<RowDataPacket[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'auth_audit' ORDER BY ordinal_position`,
    );
    expect(auditColumns.map((row) => row.column_name)).toEqual([
      "id", "category", "result", "account_id", "correlation_id", "source_hash", "created_at",
    ]);
  });

  it.each([
    ["expired access", { accessExpiresAt: now }, "authentication_failed"],
    ["unverified account", { verified: false }, "account_not_ready"],
    ["disabled account", { state: "disabled" as const }, "account_not_ready"],
    ["unready account despite approval", { gameReady: false, whitelistState: "approved" as const }, "account_not_ready"],
    ["pending whitelist despite game readiness", { whitelistState: "pending" as const }, "account_not_ready"],
    ["denied whitelist despite game readiness", { whitelistState: "denied" as const }, "account_not_ready"],
    ["stale access auth version", { accountAuthVersion: 2, sessionAuthVersion: 1 }, "authentication_failed"],
  ])("rejects %s without inserting a ticket", async (_label, state, expectedCode) => {
    const access = await createAccess(state);
    await expect(service().issue(access.accessToken, "203.0.113.11"))
      .rejects.toMatchObject({ code: expectedCode });
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM game_tickets WHERE account_id = ?",
      [binaryUuid(access.accountId)],
    );
    expect(rows).toEqual([]);
  });

  it("allows exactly one concurrent consume and safely rejects wrong audience, expiry, and reuse", async () => {
    const access = await createAccess();
    const gameTickets = service();
    const issued = await gameTickets.issue(access.accessToken, "203.0.113.12");
    await expect(gameTickets.consumeGameTicket(issued.ticket, "skymp:test:other", now)).resolves.toBeNull();
    const results = await Promise.all([
      gameTickets.consumeGameTicket(issued.ticket, audience, now),
      gameTickets.consumeGameTicket(issued.ticket, audience, now),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(results.find((result) => result !== null)).toMatchObject({
      accountId: access.accountId,
      characterId: access.accountId,
      audience,
      environment: "test",
    });
    await expect(gameTickets.consumeGameTicket(issued.ticket, audience, now)).resolves.toBeNull();

    const expiringAccess = await createAccess();
    const expiringService = service();
    const expiring = await expiringService.issue(expiringAccess.accessToken, "203.0.113.13");
    await expect(expiringService.consumeGameTicket(
      expiring.ticket,
      audience,
      new Date("2026-08-04T12:01:00.000Z"),
    )).resolves.toBeNull();
  });

  it("invalidates an issued ticket when current state, readiness, whitelist, or auth version changes", async () => {
    const disabledAccess = await createAccess();
    const disabledService = service();
    const disabled = await disabledService.issue(disabledAccess.accessToken, "203.0.113.14");
    await database.pool.execute(
      "UPDATE accounts SET state = 'disabled' WHERE id = ?",
      [binaryUuid(disabledAccess.accountId)],
    );
    await expect(disabledService.consumeGameTicket(disabled.ticket, audience, now)).resolves.toBeNull();

    const pendingAccess = await createAccess();
    const pendingService = service();
    const pending = await pendingService.issue(pendingAccess.accessToken, "203.0.113.14");
    await database.pool.execute(
      "UPDATE accounts SET whitelist_state = 'pending' WHERE id = ?",
      [binaryUuid(pendingAccess.accountId)],
    );
    await expect(pendingService.consumeGameTicket(pending.ticket, audience, now)).resolves.toBeNull();

    const unreadyAccess = await createAccess();
    const unreadyService = service();
    const unready = await unreadyService.issue(unreadyAccess.accessToken, "203.0.113.14");
    await database.pool.execute(
      "UPDATE accounts SET game_ready = 0 WHERE id = ?",
      [binaryUuid(unreadyAccess.accountId)],
    );
    await expect(unreadyService.consumeGameTicket(unready.ticket, audience, now)).resolves.toBeNull();

    const staleAccess = await createAccess();
    const staleService = service();
    const stale = await staleService.issue(staleAccess.accessToken, "203.0.113.15");
    await database.pool.execute(
      "UPDATE accounts SET auth_version = auth_version + 1 WHERE id = ?",
      [binaryUuid(staleAccess.accountId)],
    );
    await expect(staleService.consumeGameTicket(stale.ticket, audience, now)).resolves.toBeNull();
  });

  it("rolls back issuance and consumption when the atomic audit write fails", async () => {
    const access = await createAccess();
    await database.pool.query(
      `CREATE TRIGGER task8_fail_audit BEFORE INSERT ON auth_audit
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic audit failure'`,
    );
    try {
      await expect(service().issue(access.accessToken, "203.0.113.16"))
        .rejects.toMatchObject({ code: "ticket_unavailable" });
      const [rows] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM game_tickets WHERE account_id = ?",
        [binaryUuid(access.accountId)],
      );
      expect(rows).toEqual([]);
    } finally {
      await database.pool.query("DROP TRIGGER task8_fail_audit");
    }

    const issued = await service().issue(access.accessToken, "203.0.113.16");
    await database.pool.query(
      `CREATE TRIGGER task8_fail_audit BEFORE INSERT ON auth_audit
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic audit failure'`,
    );
    try {
      await expect(service().consumeGameTicket(issued.ticket, audience, now))
        .rejects.toMatchObject({ code: "ticket_unavailable" });
    } finally {
      await database.pool.query("DROP TRIGGER task8_fail_audit");
    }
    await expect(service().consumeGameTicket(issued.ticket, audience, now))
      .resolves.toMatchObject({ accountId: access.accountId });
  });

  it("blocks issuance that races a committed auth-version advance", async () => {
    const access = await createAccess();
    const mutation = await database.pool.getConnection();
    const issuanceLock = signal();
    let committed = false;
    try {
      await mutation.beginTransaction();
      await mutation.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [binaryUuid(access.accountId)]);
      await mutation.execute(
        "UPDATE accounts SET auth_version = auth_version + 1 WHERE id = ?",
        [binaryUuid(access.accountId)],
      );
      const lockAwarePool = {
        getConnection: async () => {
          const connection = await database.pool.getConnection();
          return {
            beginTransaction: () => connection.beginTransaction(),
            commit: () => connection.commit(),
            rollback: () => connection.rollback(),
            release: () => connection.release(),
            execute(sql: string, values: unknown[]) {
              if (sql.includes("FOR UPDATE")) issuanceLock.release();
              return connection.execute(sql, values);
            },
          } as unknown as PoolConnection;
        },
      } as unknown as Pool;
      const issuance = service(lockAwarePool).issue(access.accessToken, "203.0.113.17")
        .catch((error: unknown) => error);
      await issuanceLock.reached;
      await mutation.commit();
      committed = true;
      await expect(issuance).resolves.toMatchObject({ code: "authentication_failed" });
      const [rows] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM game_tickets WHERE account_id = ?",
        [binaryUuid(access.accountId)],
      );
      expect(rows).toEqual([]);
    } finally {
      if (!committed) await mutation.rollback();
      mutation.release();
    }
  });
});
