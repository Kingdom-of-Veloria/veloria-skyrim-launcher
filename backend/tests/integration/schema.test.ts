import { appendFile, cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
let recoverMigrationAfterInspection: (
  pool: Pool,
  options: {
    version: number;
    migrationsDirectory?: string;
    action: "reset" | "mark_applied";
    confirmation: "schema_inspected_and_rolled_back" | "schema_inspected_and_repaired";
    lockTimeoutSeconds?: number;
  },
) => Promise<void>;

beforeAll(async () => {
  ({ runMigrations, recoverMigrationAfterInspection } = await import("../../src/db/migrate.js"));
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
      "email_outbox",
      "email_changes",
      "password_recovery_requests",
      "password_recovery_queue_guard",
      "character_wallets",
      "economy_transactions",
      "economy_ledger_entries",
      "item_definitions",
      "character_inventories",
      "character_inventory_stacks",
      "world_drops",
      "inventory_mutations",
      "inventory_ledger_entries",
    ]));

    const [migrations] = await database.pool.query<RowDataPacket[]>(
      "SELECT version, name FROM schema_migrations ORDER BY version",
    );
    expect(migrations).toEqual([
      { version: 1, name: "001_unified_accounts.sql" },
      { version: 2, name: "002_skymp_authority_bridge.sql" },
      { version: 3, name: "003_account_registration.sql" },
      { version: 4, name: "004_email_outbox.sql" },
      { version: 5, name: "005_verification_outbox_eligibility.sql" },
      { version: 6, name: "006_account_auth_version.sql" },
      { version: 7, name: "007_refresh_session_auth_version.sql" },
      { version: 8, name: "008_account_recovery.sql" },
      { version: 9, name: "009_password_recovery_requests.sql" },
      { version: 10, name: "010_password_recovery_queue_bounds.sql" },
      { version: 11, name: "011_game_ticket_auth_version.sql" },
      { version: 12, name: "012_game_ticket_whitelist_state.sql" },
      { version: 13, name: "013_game_connections_server_lookup.sql" },
      { version: 14, name: "014_authoritative_event_security.sql" },
      { version: 15, name: "015_authoritative_event_lease_fencing.sql" },
      { version: 16, name: "016_bridge_channel_binding.sql" },
      { version: 17, name: "017_bridge_channel_reservations.sql" },
      { version: 18, name: "018_bridge_event_recovery.sql" },
      { version: 19, name: "019_snapshot_recovery_sessions.sql" },
      { version: 20, name: "020_bridge_operator_audit.sql" },
      { version: 21, name: "021_authoritative_economy.sql" },
      { version: 22, name: "022_authoritative_inventory.sql" },
      { version: 23, name: "023_connection_world_delivery.sql" },
      { version: 24, name: "024_authoritative_world_cells.sql" },
      { version: 25, name: "025_skymp_admission_challenges.sql" },
    ]);

    const [authVersionColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'accounts' AND column_name = 'auth_version'
    `);
    expect(authVersionColumns).toEqual([{
      column_type: "bigint(20) unsigned",
      is_nullable: "NO",
      column_default: "1",
    }]);
    const [refreshAuthVersionColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'refresh_sessions' AND column_name = 'auth_version'
    `);
    expect(refreshAuthVersionColumns).toEqual([{
      column_type: "bigint(20) unsigned",
      is_nullable: "NO",
      column_default: "1",
    }]);
    const [ticketAuthVersionColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'game_tickets' AND column_name = 'auth_version'
    `);
    expect(ticketAuthVersionColumns).toEqual([{
      column_type: "bigint(20) unsigned",
      is_nullable: "NO",
      column_default: "1",
    }]);
    const [whitelistColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'accounts' AND column_name = 'whitelist_state'
    `);
    expect(whitelistColumns).toEqual([{
      column_type: "varchar(16)",
      is_nullable: "NO",
      column_default: "'pending'",
    }]);
    const [accessDigestIndex] = await database.pool.query<RowDataPacket[]>(`
      SELECT non_unique, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'refresh_sessions'
        AND index_name = 'ix_refresh_sessions_access_digest'
      ORDER BY seq_in_index
    `);
    expect(accessDigestIndex).toEqual([{ non_unique: "1", column_name: "access_digest" }]);
    const [recoveryExpiryColumns] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'password_recovery_requests'
        AND column_name = 'expires_at'
    `);
    expect(recoveryExpiryColumns).toEqual([{ column_type: "datetime(6)", is_nullable: "NO" }]);
    const [recoveryDispatchIndex] = await database.pool.query<RowDataPacket[]>(`
      SELECT column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'password_recovery_requests'
        AND index_name = 'ix_password_recovery_dispatch'
      ORDER BY seq_in_index
    `);
    expect(recoveryDispatchIndex.map((row) => row.column_name))
      .toEqual(["status", "expires_at", "available_at", "lease_expires_at"]);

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

  it("adds auth_version safely when upgrading a populated version-5 schema", async () => {
    const upgradeDatabase = await startMariaDb();
    const sourceDirectory = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
    const versionFiveDirectory = await mkdtemp(join(tmpdir(), "veloria-task-5-version-five-"));
    try {
      const migrationNames = await readdir(sourceDirectory);
      for (let version = 1; version <= 5; version += 1) {
        const prefix = String(version).padStart(3, "0");
        const name = migrationNames.find((candidate) => candidate.startsWith(`${prefix}_`))!;
        await cp(join(sourceDirectory, name), join(versionFiveDirectory, name));
      }
      await runMigrations(upgradeDatabase.pool, { migrationsDirectory: versionFiveDirectory });
      const accountId = Buffer.from("01987056000070008000000000000130", "hex");
      const now = new Date("2026-08-03T00:00:00.000Z");
      await upgradeDatabase.pool.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
        [
          accountId, "Upgrade@example.test", Buffer.from("upgrade@example.test"),
          "Upgrade Hero", Buffer.from("upgrade hero"), "$argon2id$synthetic-upgrade",
          now, now, now,
        ],
      );

      await runMigrations(upgradeDatabase.pool);

      const [rows] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT auth_version FROM accounts WHERE id = ?",
        [accountId],
      );
      expect(rows).toEqual([{ auth_version: "1" }]);
    } finally {
      await upgradeDatabase.stop();
      await rm(versionFiveDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it("upgrades populated version-10 tickets without changing binary identities or ticket data", async () => {
    const upgradeDatabase = await startMariaDb();
    const sourceDirectory = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
    const versionTenDirectory = await mkdtemp(join(tmpdir(), "veloria-task-8-version-ten-"));
    try {
      const migrationNames = await readdir(sourceDirectory);
      for (let version = 1; version <= 10; version += 1) {
        const prefix = String(version).padStart(3, "0");
        const name = migrationNames.find((candidate) => candidate.startsWith(`${prefix}_`))!;
        await cp(join(sourceDirectory, name), join(versionTenDirectory, name));
      }
      await runMigrations(upgradeDatabase.pool, { migrationsDirectory: versionTenDirectory });
      const accountId = Buffer.from("01987056000070008000000000000830", "hex");
      const pendingAccountId = Buffer.from("01987056000070008000000000000836", "hex");
      const ticketId = Buffer.from("01987056000070008000000000000831", "hex");
      const sessionId = Buffer.from("01987056000070008000000000000832", "hex");
      const familyId = Buffer.from("01987056000070008000000000000833", "hex");
      const at = new Date("2026-08-04T12:00:00.000Z");
      const ticketDigest = Buffer.alloc(32, 0x61);
      const accessDigest = Buffer.alloc(32, 0x62);
      await upgradeDatabase.pool.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
          auth_version, created_at, updated_at
        ) VALUES (?, 'Upgrade@example.test', ?, 'Upgrade Hero', ?, '$argon2id$synthetic', ?,
          'seven-edicts-v1', ?, 'active', 1, 7, ?, ?)`,
        [accountId, Buffer.from("upgrade@example.test"), Buffer.from("upgrade hero"), at, at, at, at],
      );
      await upgradeDatabase.pool.execute(
        `INSERT INTO refresh_sessions (
          id, refresh_digest, account_id, family_id, auth_version, access_digest,
          access_expires_at, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 7, ?, ?, ?, ?, ?)`,
        [sessionId, Buffer.alloc(32, 0x63), accountId, familyId, accessDigest,
          new Date("2026-08-04T12:15:00.000Z"), new Date("2026-09-03T12:00:00.000Z"), at, at],
      );
      await upgradeDatabase.pool.execute(
        `INSERT INTO game_tickets (
          id, ticket_digest, account_id, purpose, audience, environment, expires_at, created_at
        ) VALUES (?, ?, ?, 'admission', ?, 'test', ?, ?)`,
        [ticketId, ticketDigest, accountId, Buffer.from("skymp:test:veloria-one"),
          new Date("2026-08-04T12:01:00.000Z"), at],
      );
      await upgradeDatabase.pool.execute(
        `INSERT INTO refresh_sessions (
          id, refresh_digest, account_id, family_id, auth_version, access_digest,
          access_expires_at, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 7, ?, ?, ?, ?, ?)`,
        [Buffer.from("01987056000070008000000000000834", "hex"), Buffer.alloc(32, 0x64), accountId,
          Buffer.from("01987056000070008000000000000835", "hex"), accessDigest,
          new Date("2026-08-04T12:15:00.000Z"), new Date("2026-09-03T12:00:00.000Z"), at, at],
      );
      await upgradeDatabase.pool.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
          auth_version, created_at, updated_at
        ) VALUES (?, 'Pending@example.test', ?, 'Pending Hero', ?, '$argon2id$synthetic', ?,
          'seven-edicts-v1', ?, 'active', 0, 1, ?, ?)`,
        [pendingAccountId, Buffer.from("pending@example.test"), Buffer.from("pending hero"), at, at, at, at],
      );

      await runMigrations(upgradeDatabase.pool);

      const [rows] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        `SELECT id, account_id, ticket_digest, auth_version FROM game_tickets WHERE id = ?`,
        [ticketId],
      );
      expect(rows).toEqual([{ id: ticketId, account_id: accountId, ticket_digest: ticketDigest, auth_version: "1" }]);
      const [sessions] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT id, access_digest FROM refresh_sessions WHERE access_digest = ? ORDER BY id",
        [accessDigest],
      );
      expect(sessions).toEqual([
        { id: sessionId, access_digest: accessDigest },
        { id: Buffer.from("01987056000070008000000000000834", "hex"), access_digest: accessDigest },
      ]);
      const [accounts] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT id, whitelist_state FROM accounts WHERE id IN (?, ?) ORDER BY id",
        [accountId, pendingAccountId],
      );
      expect(accounts).toEqual([
        { id: accountId, whitelist_state: "approved" },
        { id: pendingAccountId, whitelist_state: "pending" },
      ]);
      await upgradeDatabase.pool.execute(
        "UPDATE accounts SET whitelist_state = 'denied' WHERE id = ?",
        [pendingAccountId],
      );
      await expect(upgradeDatabase.pool.execute(
        "UPDATE accounts SET whitelist_state = 'blocked' WHERE id = ?",
        [pendingAccountId],
      )).rejects.toThrow();
      const [accessIndexes] = await upgradeDatabase.pool.query<RowDataPacket[]>(`
        SELECT non_unique, column_name
        FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = 'refresh_sessions'
          AND index_name = 'ix_refresh_sessions_access_digest'
      `);
      expect(accessIndexes).toEqual([{ non_unique: "1", column_name: "access_digest" }]);
    } finally {
      await upgradeDatabase.stop();
      await rm(versionTenDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it("upgrades a populated migration-23 database without changing server authority", async () => {
    const upgradeDatabase = await startMariaDb();
    const sourceDirectory = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
    const versionTwentyThreeDirectory = await mkdtemp(join(tmpdir(), "veloria-task-13-version-twenty-three-"));
    try {
      const migrationNames = await readdir(sourceDirectory);
      for (let version = 1; version <= 23; version += 1) {
        const prefix = String(version).padStart(3, "0");
        const name = migrationNames.find((candidate) => candidate.startsWith(`${prefix}_`))!;
        await cp(join(sourceDirectory, name), join(versionTwentyThreeDirectory, name));
      }
      await runMigrations(upgradeDatabase.pool, { migrationsDirectory: versionTwentyThreeDirectory });
      const serverId = Buffer.from("01987056000070008000000000002413", "hex");
      const at = new Date("2026-08-09T00:00:00.000Z");
      await upgradeDatabase.pool.execute(
        `INSERT INTO skymp_servers
         (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
         VALUES (?, 'test', 'active', 'migration-23-server', 'v1', NULL, ?, ?, ?)`,
        [serverId, JSON.stringify({ version: 1, allowed: ["world-cells.lease"] }), at, at],
      );

      await runMigrations(upgradeDatabase.pool);

      const [servers] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT id, public_name, current_key_version FROM skymp_servers WHERE id = ?",
        [serverId],
      );
      const [ledger] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT version, name FROM schema_migrations WHERE version = 24",
      );
      expect(servers).toEqual([{ id: serverId, public_name: "migration-23-server", current_key_version: "v1" }]);
      expect(ledger).toEqual([{ version: 24, name: "024_authoritative_world_cells.sql" }]);
      await expect(upgradeDatabase.tableNames()).resolves.toEqual(expect.arrayContaining(["world_zones", "world_cell_commands"]));
    } finally {
      await upgradeDatabase.stop();
      await rm(versionTwentyThreeDirectory, { recursive: true, force: true });
    }
  }, 180_000);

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
      "email_changes.id", "email_changes.account_id", "email_changes.email_auth_tag",
      "email_outbox.id", "email_outbox.account_id", "email_outbox.lease_owner",
      "email_verifications.id", "email_verifications.account_id",
      "password_resets.id", "password_resets.account_id",
      "password_recovery_requests.id", "password_recovery_requests.identity_auth_tag",
      "password_recovery_requests.lease_owner",
      "web_sessions.id", "web_sessions.account_id",
      "refresh_sessions.id", "refresh_sessions.account_id", "refresh_sessions.family_id", "refresh_sessions.replaced_by_id",
      "game_tickets.id", "game_tickets.account_id", "game_tickets.consumed_by_server_id",
      "auth_audit.id", "auth_audit.account_id", "auth_audit.correlation_id",
      "skymp_servers.id",
      "skymp_admission_challenges.challenge_id", "skymp_admission_challenges.server_id",
      "skymp_admission_challenges.account_id", "skymp_admission_challenges.game_ticket_id",
      "game_connections.id", "game_connections.server_id", "game_connections.account_id", "game_connections.character_id", "game_connections.game_ticket_id",
      "action_requests.id", "action_requests.server_id", "action_requests.character_id", "action_requests.idempotency_key", "action_requests.correlation_id",
      "character_event_streams.id", "character_event_streams.character_id",
      "outbox_events.id", "outbox_events.stream_id", "outbox_events.delivery_lease_owner",
      "outbox_events.delivery_lease_token", "outbox_events.correlation_id",
      "event_consumer_cursors.server_id", "event_consumer_cursors.stream_id",
      "bridge_channel_credentials.id", "bridge_channel_credentials.server_id", "bridge_channel_credentials.reservation_token",
      "bridge_worker_leases.owner_id",
      "bridge_snapshot_recoveries.id", "bridge_snapshot_recoveries.server_id",
      "bridge_snapshot_recoveries.stream_id", "bridge_snapshot_recoveries.snapshot_id",
      "bridge_snapshots.id", "bridge_snapshots.stream_id",
      "bridge_stream_recovery.stream_id", "bridge_stream_recovery.poisoned_event_id",
      "bridge_stream_recovery.correlation_id",
      "security_nonces.id", "security_nonces.server_id",
      "gameplay_audit.id", "gameplay_audit.server_id", "gameplay_audit.account_id", "gameplay_audit.character_id", "gameplay_audit.correlation_id",
      "character_wallets.character_id",
      "economy_transactions.id", "economy_transactions.action_request_id",
      "economy_transactions.source_character_id", "economy_transactions.target_character_id", "economy_transactions.correlation_id",
      "economy_ledger_entries.transaction_id", "economy_ledger_entries.character_id",
      "item_definitions.id",
      "character_inventories.character_id",
      "character_inventory_stacks.id", "character_inventory_stacks.character_id", "character_inventory_stacks.item_definition_id",
      "world_drops.id", "world_drops.server_id", "world_drops.item_definition_id",
      "world_drops.dropped_by_character_id", "world_drops.claimed_by_character_id",
      "inventory_mutations.id", "inventory_mutations.action_request_id", "inventory_mutations.character_id",
      "inventory_mutations.item_definition_id", "inventory_mutations.drop_id", "inventory_mutations.correlation_id",
      "inventory_ledger_entries.mutation_id", "inventory_ledger_entries.aggregate_id",
      "world_zones.id",
      "world_cells.id", "world_cells.zone_id",
      "world_zone_server_memberships.zone_id", "world_zone_server_memberships.server_id",
      "world_object_definitions.id", "world_object_definitions.cell_id",
      "world_object_allowed_states.object_definition_id",
      "world_cell_states.cell_id",
      "world_object_states.object_definition_id", "world_object_states.cell_id",
      "world_cell_leases.cell_id", "world_cell_leases.zone_id", "world_cell_leases.holder_server_id", "world_cell_leases.lease_id",
      "world_cell_commands.id", "world_cell_commands.server_id", "world_cell_commands.idempotency_key",
      "world_cell_commands.cell_id", "world_cell_commands.correlation_id",
      "world_object_state_changes.id", "world_object_state_changes.command_id",
      "world_object_state_changes.cell_id", "world_object_state_changes.object_definition_id",
      "world_object_state_changes.server_id", "world_object_state_changes.correlation_id",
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
        password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
      [accountId, "One@example.test", Buffer.from("one@example.test"), "Hero One", Buffer.from("hero one"), "$argon2id$synthetic", now, now, now],
    );

    await expect(database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
      [Buffer.from("01987056000070008000000000000102", "hex"), "ONE@example.test", Buffer.from("one@example.test"), "Hero Two", Buffer.from("hero two"), "$argon2id$synthetic", now, now, now],
    )).rejects.toThrow();

    await expect(database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
      [Buffer.from("01987056000070008000000000000103", "hex"), "two@example.test", Buffer.from("two@example.test"), "HERO ONE", Buffer.from("hero one"), "$argon2id$synthetic", now, now, now],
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
        { version: 3, name: "003_account_registration.sql", checksum_length: 32 },
        { version: 4, name: "004_email_outbox.sql", checksum_length: 32 },
        { version: 5, name: "005_verification_outbox_eligibility.sql", checksum_length: 32 },
        { version: 6, name: "006_account_auth_version.sql", checksum_length: 32 },
        { version: 7, name: "007_refresh_session_auth_version.sql", checksum_length: 32 },
        { version: 8, name: "008_account_recovery.sql", checksum_length: 32 },
        { version: 9, name: "009_password_recovery_requests.sql", checksum_length: 32 },
        { version: 10, name: "010_password_recovery_queue_bounds.sql", checksum_length: 32 },
        { version: 11, name: "011_game_ticket_auth_version.sql", checksum_length: 32 },
        { version: 12, name: "012_game_ticket_whitelist_state.sql", checksum_length: 32 },
        { version: 13, name: "013_game_connections_server_lookup.sql", checksum_length: 32 },
        { version: 14, name: "014_authoritative_event_security.sql", checksum_length: 32 },
        { version: 15, name: "015_authoritative_event_lease_fencing.sql", checksum_length: 32 },
        { version: 16, name: "016_bridge_channel_binding.sql", checksum_length: 32 },
        { version: 17, name: "017_bridge_channel_reservations.sql", checksum_length: 32 },
        { version: 18, name: "018_bridge_event_recovery.sql", checksum_length: 32 },
        { version: 19, name: "019_snapshot_recovery_sessions.sql", checksum_length: 32 },
        { version: 20, name: "020_bridge_operator_audit.sql", checksum_length: 32 },
        { version: 21, name: "021_authoritative_economy.sql", checksum_length: 32 },
        { version: 22, name: "022_authoritative_inventory.sql", checksum_length: 32 },
        { version: 23, name: "023_connection_world_delivery.sql", checksum_length: 32 },
        { version: 24, name: "024_authoritative_world_cells.sql", checksum_length: 32 },
        { version: 25, name: "025_skymp_admission_challenges.sql", checksum_length: 32 },
      ]);
    } finally {
      await concurrentDatabase.stop();
    }
  }, 180_000);

  it("backfills exactly one zero-balance wallet for every account that predates migration 021", async () => {
    const upgradeDatabase = await startMariaDb();
    const sourceDirectory = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
    const versionTwentyDirectory = await mkdtemp(join(tmpdir(), "veloria-economy-version-twenty-"));
    try {
      const migrationNames = await readdir(sourceDirectory);
      for (let version = 1; version <= 20; version += 1) {
        const prefix = String(version).padStart(3, "0");
        const name = migrationNames.find((candidate) => candidate.startsWith(`${prefix}_`))!;
        await cp(join(sourceDirectory, name), join(versionTwentyDirectory, name));
      }
      await runMigrations(upgradeDatabase.pool, { migrationsDirectory: versionTwentyDirectory });
      const firstAccountId = Buffer.from("01987056000070008000000000002101", "hex");
      const secondAccountId = Buffer.from("01987056000070008000000000002102", "hex");
      const at = new Date("2026-08-05T00:00:00.000Z");
      for (const [id, suffix] of [[firstAccountId, "one"], [secondAccountId, "two"]] as const) {
        await upgradeDatabase.pool.execute(
          `INSERT INTO accounts (
            id, email_display, email_normalized, character_name_display, character_name_normalized,
            password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
          [id, `${suffix}@wallet.example.test`, Buffer.from(`${suffix}@wallet.example.test`), `${suffix} wallet`, Buffer.from(`${suffix} wallet`), at, at, at],
        );
      }

      await runMigrations(upgradeDatabase.pool);

      const [wallets] = await upgradeDatabase.pool.query<RowDataPacket[]>(
        "SELECT character_id, balance_minor, version FROM character_wallets ORDER BY character_id",
      );
      expect(wallets).toEqual([
        { character_id: firstAccountId, balance_minor: "0", version: "1" },
        { character_id: secondAccountId, balance_minor: "0", version: "1" },
      ]);
    } finally {
      await upgradeDatabase.stop();
      await rm(versionTwentyDirectory, { recursive: true, force: true });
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
        `INSERT INTO schema_migrations (version, name, checksum, state, started_at, applied_at)
         VALUES (999, '999_unknown.sql', ?, 'applied', ?, ?)`,
        [Buffer.alloc(32), new Date("2026-08-03T00:00:00.000Z"), new Date("2026-08-03T00:00:00.000Z")],
      );
      await expect(runMigrations(database.pool)).rejects.toMatchObject({ code: "migration_unknown_version" });
      await database.pool.execute("DELETE FROM schema_migrations WHERE version = 999");
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("leaves a durable applying marker after partial DDL and requires inspected recovery", async () => {
    const partialDatabase = await startMariaDb();
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "veloria-task-2-partial-ddl-"));
    const migrationPath = join(temporaryDirectory, "001_partial_failure.sql");
    const failingSource = [
      "CREATE TABLE partial_ddl_evidence (id INT NOT NULL PRIMARY KEY);",
      "CREATE TABL deliberately_invalid (id INT NOT NULL);",
      "",
    ].join("\n");
    try {
      await writeFile(migrationPath, failingSource, "utf8");
      await expect(runMigrations(partialDatabase.pool, { migrationsDirectory: temporaryDirectory }))
        .rejects.toMatchObject({ code: "migration_database_unavailable" });

      const [dirtyRows] = await partialDatabase.pool.query<RowDataPacket[]>(
        "SELECT version, name, state, applied_at FROM schema_migrations",
      );
      expect(dirtyRows).toEqual([{
        version: 1,
        name: "001_partial_failure.sql",
        state: "applying",
        applied_at: null,
      }]);
      await expect(partialDatabase.tableNames()).resolves.toContain("partial_ddl_evidence");

      await expect(runMigrations(partialDatabase.pool, { migrationsDirectory: temporaryDirectory }))
        .rejects.toMatchObject({ code: "migration_recovery_required" });
      await appendFile(migrationPath, "-- changed while dirty\n", "utf8");
      await expect(runMigrations(partialDatabase.pool, { migrationsDirectory: temporaryDirectory }))
        .rejects.toMatchObject({ code: "migration_checksum_mismatch" });
      await writeFile(migrationPath, failingSource, "utf8");

      await expect(recoverMigrationAfterInspection(partialDatabase.pool, {
        version: 1,
        migrationsDirectory: temporaryDirectory,
        action: "reset",
        confirmation: "wrong_confirmation" as never,
      })).rejects.toMatchObject({ code: "migration_recovery_confirmation_required" });

      await partialDatabase.pool.execute("DROP TABLE partial_ddl_evidence");
      await recoverMigrationAfterInspection(partialDatabase.pool, {
        version: 1,
        migrationsDirectory: temporaryDirectory,
        action: "reset",
        confirmation: "schema_inspected_and_rolled_back",
      });
      await writeFile(migrationPath, "CREATE TABLE recovered_after_inspection (id INT NOT NULL PRIMARY KEY);\n", "utf8");
      await runMigrations(partialDatabase.pool, { migrationsDirectory: temporaryDirectory });

      const [recoveredRows] = await partialDatabase.pool.query<RowDataPacket[]>(
        "SELECT version, name, state, applied_at IS NOT NULL AS was_applied FROM schema_migrations",
      );
      expect(recoveredRows).toEqual([{
        version: 1,
        name: "001_partial_failure.sql",
        state: "applied",
        was_applied: 1,
      }]);
      await expect(partialDatabase.tableNames()).resolves.toContain("recovered_after_inspection");
    } finally {
      await partialDatabase.stop();
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }, 180_000);

  it("wraps migration source and decoding failures without disclosing private paths", async () => {
    const privateDirectory = join(tmpdir(), "veloria-private-secret-path-do-not-leak");
    const missingFailure = await runMigrations({} as Pool, { migrationsDirectory: privateDirectory })
      .catch((error: unknown) => error);
    expect(missingFailure).toMatchObject({ code: "migration_source_unavailable" });
    expect(JSON.stringify(missingFailure)).not.toContain(privateDirectory);

    const temporaryDirectory = await mkdtemp(join(tmpdir(), "veloria-private-source-"));
    try {
      await writeFile(join(temporaryDirectory, "001_private_secret_name.sql"), Buffer.from([0xff, 0xfe]));
      const decodeFailure = await runMigrations({} as Pool, { migrationsDirectory: temporaryDirectory })
        .catch((error: unknown) => error);
      expect(decodeFailure).toMatchObject({ code: "migration_source_unavailable" });
      expect(JSON.stringify(decodeFailure)).not.toContain(temporaryDirectory);
      expect(JSON.stringify(decodeFailure)).not.toContain("private_secret_name");

      await writeFile(join(temporaryDirectory, "001_private_secret_name.sql"), "SELECT 1;\n", "utf8");
      await writeFile(join(temporaryDirectory, "private-secret-filename.sql"), "SELECT 1;\n", "utf8");
      const nameFailure = await runMigrations({} as Pool, { migrationsDirectory: temporaryDirectory })
        .catch((error: unknown) => error);
      expect(nameFailure).toMatchObject({ code: "migration_missing_earlier" });
      expect(JSON.stringify(nameFailure)).not.toContain("private-secret-filename");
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
