import { appendFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool } from "../../src/db/pool.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

let database: TestMariaDb;
let runMigrations: (
  pool: Pool,
  options?: { migrationsDirectory?: string; lockTimeoutSeconds?: number },
) => Promise<void>;

beforeAll(async () => {
  ({ runMigrations } = await import("../../src/db/migrate.js"));
  database = await startMariaDb();
  await runMigrations(database.pool);
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("unified account migrations", () => {
  it("applies account then bridge migrations and is idempotent", async () => {
    await expect(database.tableNames()).resolves.toEqual(expect.arrayContaining([
      "accounts",
      "email_verifications",
      "password_resets",
      "web_sessions",
      "refresh_sessions",
      "game_tickets",
      "auth_audit",
      "schema_migrations",
      "skymp_servers",
    ]));

    const [migrations] = await database.pool.query<RowDataPacket[]>(
      "SELECT version, name FROM schema_migrations ORDER BY version",
    );
    expect(migrations).toEqual([
      { version: 1, name: "001_unified_accounts.sql" },
      { version: 2, name: "002_skymp_authority_bridge.sql" },
    ]);

    const [foreignKeys] = await database.pool.query<RowDataPacket[]>(`
      SELECT table_name, column_name, referenced_table_name
      FROM information_schema.key_column_usage
      WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL
      ORDER BY table_name, column_name
    `);
    expect(foreignKeys.some((key) => key.referenced_table_name === "characters")).toBe(false);
    expect(foreignKeys).toEqual(expect.arrayContaining([
      expect.objectContaining({
        table_name: "game_connections",
        column_name: "character_id",
        referenced_table_name: "accounts",
      }),
    ]));
  });

  it("uses BINARY(16) for every persistent UUID and never creates characters", async () => {
    const tableNames = await database.tableNames();
    expect(tableNames).not.toContain("characters");

    const [textUuidColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT table_name, column_name, column_type
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND column_type LIKE 'char(36)%'
    `);
    expect(textUuidColumns).toEqual([]);

    const expectedUuidColumns = [
      "accounts.id",
      "email_verifications.id", "email_verifications.account_id",
      "password_resets.id", "password_resets.account_id",
      "web_sessions.id", "web_sessions.account_id",
      "refresh_sessions.id", "refresh_sessions.account_id", "refresh_sessions.family_id", "refresh_sessions.replaced_by_id",
      "game_tickets.id", "game_tickets.account_id", "game_tickets.consumed_by_server_id",
      "auth_audit.id", "auth_audit.account_id", "auth_audit.correlation_id",
      "skymp_servers.id",
      "game_connections.id", "game_connections.server_id", "game_connections.account_id", "game_connections.character_id", "game_connections.game_ticket_id",
      "action_requests.id", "action_requests.server_id", "action_requests.character_id", "action_requests.idempotency_key", "action_requests.correlation_id",
      "character_event_streams.id", "character_event_streams.character_id",
      "outbox_events.id", "outbox_events.stream_id", "outbox_events.delivery_lease_owner", "outbox_events.correlation_id",
      "event_consumer_cursors.server_id", "event_consumer_cursors.stream_id",
      "bridge_channel_credentials.id", "bridge_channel_credentials.server_id",
      "bridge_worker_leases.owner_id",
      "bridge_snapshots.id", "bridge_snapshots.stream_id",
      "security_nonces.id", "security_nonces.server_id",
      "gameplay_audit.id", "gameplay_audit.server_id", "gameplay_audit.account_id", "gameplay_audit.character_id", "gameplay_audit.correlation_id",
    ].sort();
    const [binaryColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND data_type = 'binary' AND column_type = 'binary(16)'
      ORDER BY table_name, column_name
    `);
    expect(binaryColumns.map((column) => `${column.table_name}.${column.column_name}`).sort())
      .toEqual(expectedUuidColumns);
  });

  it("enforces normalized identity uniqueness, orphan rejection, and restricted account deletion", async () => {
    const now = new Date("2026-08-03T00:00:00.000Z");
    const accountId = Buffer.from("01987056000070008000000000000101", "hex");
    await database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
      [accountId, "One@example.test", Buffer.from("one@example.test"), "Hero One", Buffer.from("hero one"), "$argon2id$synthetic", now, now],
    );

    await expect(database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
      [Buffer.from("01987056000070008000000000000102", "hex"), "ONE@example.test", Buffer.from("one@example.test"), "Hero Two", Buffer.from("hero two"), "$argon2id$synthetic", now, now],
    )).rejects.toThrow();

    await expect(database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
      [Buffer.from("01987056000070008000000000000103", "hex"), "two@example.test", Buffer.from("two@example.test"), "HERO ONE", Buffer.from("hero one"), "$argon2id$synthetic", now, now],
    )).rejects.toThrow();

    await expect(database.pool.execute(
      "INSERT INTO email_verifications (id, token_digest, account_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      [Buffer.from("01987056000070008000000000000104", "hex"), Buffer.alloc(32, 1), Buffer.alloc(16, 9), now, now],
    )).rejects.toThrow();

    await database.pool.execute(
      "INSERT INTO email_verifications (id, token_digest, account_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      [Buffer.from("01987056000070008000000000000105", "hex"), Buffer.alloc(32, 2), accountId, now, now],
    );
    await expect(database.pool.execute("DELETE FROM accounts WHERE id = ?", [accountId])).rejects.toThrow();
  });

  it("serializes concurrent runners and records one immutable ledger", async () => {
    const concurrentDatabase = await startMariaDb();
    try {
      await Promise.all([
        runMigrations(concurrentDatabase.pool),
        runMigrations(concurrentDatabase.pool),
      ]);
      const [rows] = await concurrentDatabase.pool.query<RowDataPacket[]>(
        "SELECT version, name, OCTET_LENGTH(checksum) AS checksum_length FROM schema_migrations ORDER BY version",
      );
      expect(rows).toEqual([
        { version: 1, name: "001_unified_accounts.sql", checksum_length: 32 },
        { version: 2, name: "002_skymp_authority_bridge.sql", checksum_length: 32 },
      ]);
    } finally {
      await concurrentDatabase.stop();
    }
  }, 180_000);

  it("rejects a checksum change and an unknown ledger version", async () => {
    const sourceDirectory = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "veloria-task-2-migrations-"));
    try {
      await cp(sourceDirectory, temporaryDirectory, { recursive: true });
      await appendFile(join(temporaryDirectory, "001_unified_accounts.sql"), "\n-- tampered\n", "utf8");
      await expect(runMigrations(database.pool, { migrationsDirectory: temporaryDirectory }))
        .rejects.toMatchObject({ code: "migration_checksum_mismatch" });

      await database.pool.execute(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (999, '999_unknown.sql', ?, ?)",
        [Buffer.alloc(32), new Date("2026-08-03T00:00:00.000Z")],
      );
      await expect(runMigrations(database.pool)).rejects.toMatchObject({ code: "migration_unknown_version" });
      await database.pool.execute("DELETE FROM schema_migrations WHERE version = 999");
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("keeps UTC DATETIME(6) values stable after a non-UTC client setting", async () => {
    const connection = await database.pool.getConnection();
    try {
      await connection.query("SET time_zone = '+07:00'");
      const at = "2026-08-03 01:02:03.456789";
      await connection.execute(
        `INSERT INTO auth_audit (id, category, result, correlation_id, created_at)
         VALUES (?, 'login', 'succeeded', ?, ?)`,
        [Buffer.from("01987056000070008000000000000120", "hex"), Buffer.from("01987056000070008000000000000121", "hex"), at],
      );
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS value FROM auth_audit WHERE id = ?",
        [Buffer.from("01987056000070008000000000000120", "hex")],
      );
      expect(rows[0]?.value).toBe(at);
    } finally {
      connection.release();
    }
  });

  it("sets UTC and a bounded query timeout on every pooled connection", async () => {
    const boundedPool = createDatabasePool({
      url: database.databaseUrl,
      environment: "test",
      connectionLimit: 2,
    });
    try {
      const [rows] = await boundedPool.query<RowDataPacket[]>(
        "SELECT @@session.time_zone AS time_zone, @@session.max_statement_time AS max_statement_time",
      );
      expect(rows[0]).toEqual({ time_zone: "+00:00", max_statement_time: 10 });
    } finally {
      await boundedPool.end();
    }
  });
});
