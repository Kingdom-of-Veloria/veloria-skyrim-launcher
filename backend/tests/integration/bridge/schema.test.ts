import type mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acquireWorkerLease } from "../../../src/bridge/repositories/events.js";
import { countMissingWallets, createMissingWallets } from "../../../src/bridge/repositories/economy.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
let connection: mysql.PoolConnection;
let pool: mysql.Pool;

function binaryUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

async function insertAccount(id: string, suffix: string): Promise<void> {
  const at = new Date("2026-08-03T00:00:00.000Z");
  await connection.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', 'seven-edicts-v1', ?, 'active', 1, ?, ?)`,
    [binaryUuid(id), `${suffix}@example.test`, Buffer.from(`${suffix}@example.test`), suffix, Buffer.from(suffix), at, at, at],
  );
}

beforeAll(async () => {
  database = await startMariaDb();
  pool = database.pool;
  await runMigrations(pool);
  connection = await pool.getConnection();
}, 180_000);

afterAll(async () => {
  connection?.release();
  await database?.stop();
});

describe("SkyMP bridge schema", () => {
  it("creates the ten normalized authoritative world-cell tables with closed invariants", async () => {
    const tableNames = [
      "world_zones", "world_cells", "world_zone_server_memberships", "world_object_definitions",
      "world_object_allowed_states", "world_cell_states", "world_object_states", "world_cell_leases",
      "world_cell_commands", "world_object_state_changes",
    ];
    const [tables] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, engine FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
      ORDER BY table_name
    `, tableNames);
    expect(tables.map((row) => row.table_name)).toEqual(expect.arrayContaining(tableNames));
    expect(tables).toHaveLength(tableNames.length);
    expect(tables.every((row) => row.engine === "InnoDB")).toBe(true);

    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, column_name, data_type, column_type, character_set_name, collation_name
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
    `, tableNames);
    const forbidden = /json|float|double|decimal/iu;
    expect(columns.some((row) => forbidden.test(String(row.data_type)))).toBe(false);
    expect(columns.some((row) => /coordinate|actor|character|binding|inventory|world_drop|redis|stream/iu.test(String(row.column_name)))).toBe(false);
    const keyColumns = columns.filter((row) => ["zone_key", "cell_key", "object_key", "state_key", "from_state_key", "to_state_key"].includes(String(row.column_name)));
    expect(keyColumns.length).toBeGreaterThanOrEqual(7);
    expect(keyColumns.every((row) => row.character_set_name === "ascii" && row.collation_name === "ascii_bin")).toBe(true);
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ table_name: "world_cell_commands", column_name: "response_body", data_type: "mediumblob" }),
      expect.objectContaining({ table_name: "world_cell_leases", column_name: "fencing_token", column_type: "bigint(20) unsigned" }),
      expect.objectContaining({ table_name: "world_object_states", column_name: "object_version", column_type: "bigint(20) unsigned" }),
    ]));

    const [identifierChecks] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE constraint_schema = DATABASE() AND constraint_type = 'CHECK'
        AND constraint_name IN (
          'chk_world_zones_zone_key', 'chk_world_cells_cell_key', 'chk_world_object_definitions_object_key',
          'chk_world_object_allowed_states_state_key', 'chk_world_object_states_state_key',
          'chk_world_object_state_changes_from_state_key', 'chk_world_object_state_changes_to_state_key'
        )
      ORDER BY constraint_name
    `);
    expect(identifierChecks.map((row) => row.constraint_name)).toEqual(expect.arrayContaining([
      "chk_world_cells_cell_key",
      "chk_world_object_allowed_states_state_key",
      "chk_world_object_definitions_object_key",
      "chk_world_object_state_changes_from_state_key",
      "chk_world_object_state_changes_to_state_key",
      "chk_world_object_states_state_key",
      "chk_world_zones_zone_key",
    ]));
    expect(identifierChecks).toHaveLength(7);

    const [indexes] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, index_name, non_unique, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS columns_list
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name IN ('world_cell_commands', 'world_object_state_changes')
      GROUP BY table_name, index_name, non_unique
    `);
    expect(indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ table_name: "world_cell_commands", index_name: "uq_world_cell_commands_server_idempotency", non_unique: "0", columns_list: "server_id,idempotency_key" }),
      expect.objectContaining({ table_name: "world_object_state_changes", index_name: "uq_world_object_state_changes_cell_revision", non_unique: "0", columns_list: "cell_id,cell_revision" }),
    ]));

    const [foreignKeys] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT constraint_name, delete_rule FROM information_schema.referential_constraints
      WHERE constraint_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
    `, tableNames);
    expect(foreignKeys.length).toBeGreaterThan(12);
    expect(foreignKeys.every((row) => row.delete_rule === "RESTRICT")).toBe(true);

    const [triggers] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT event_manipulation FROM information_schema.triggers
      WHERE trigger_schema = DATABASE() AND event_object_table = 'world_object_state_changes'
      ORDER BY event_manipulation
    `);
    expect(triggers.map((row) => row.event_manipulation)).toEqual(["DELETE", "UPDATE"]);
  });

  it("enforces the approved ASCII identifier grammar at provisioning boundaries", async () => {
    const zoneId = binaryUuid("01987056-0000-7000-8000-000000002431");
    const cellId = binaryUuid("01987056-0000-7000-8000-000000002432");
    const objectId = binaryUuid("01987056-0000-7000-8000-000000002433");
    const at = new Date("2026-08-09T00:00:00.000Z");
    await connection.beginTransaction();
    try {
      await expect(connection.execute(
        "INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at) VALUES (?, '-invalid', 1, 'active', ?, ?)",
        [zoneId, at, at],
      )).rejects.toThrow();
      await connection.execute(
        "INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at) VALUES (?, 'Valid.Zone:1', 1, 'active', ?, ?)",
        [zoneId, at, at],
      );
      await expect(connection.execute(
        "INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'invalid key', 1, 'active', ?, ?)",
        [cellId, zoneId, at, at],
      )).rejects.toThrow();
      await connection.execute(
        "INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'Valid_Cell-1', 1, 'active', ?, ?)",
        [cellId, zoneId, at, at],
      );
      await expect(connection.execute(
        "INSERT INTO world_object_definitions (id, cell_id, object_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'invalid$', 1, 'active', ?, ?)",
        [objectId, cellId, at, at],
      )).rejects.toThrow();
      await connection.execute(
        "INSERT INTO world_object_definitions (id, cell_id, object_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 'Object.1', 1, 'active', ?, ?)",
        [objectId, cellId, at, at],
      );
      await expect(connection.execute(
        "INSERT INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES (?, 'invalid/state', ?)",
        [objectId, at],
      )).rejects.toThrow();
    } finally {
      await connection.rollback();
    }
  });

  it("creates authoritative inventory and single-use world-drop persistence", async () => {
    const tableNames = [
      "item_definitions",
      "character_inventories",
      "character_inventory_stacks",
      "world_drops",
      "inventory_mutations",
      "inventory_ledger_entries",
    ];
    const [tables] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, engine, table_collation
      FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
      ORDER BY table_name
    `, tableNames);
    expect(tables).toHaveLength(tableNames.length);
    expect(tables.every((table) => table.engine === "InnoDB" && String(table.table_collation).startsWith("utf8mb4_"))).toBe(true);

    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, column_name, column_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
      ORDER BY table_name, ordinal_position
    `, tableNames);
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ table_name: "item_definitions", column_name: "id", column_type: "binary(16)" }),
      expect.objectContaining({ table_name: "character_inventories", column_name: "character_id", column_type: "binary(16)" }),
      expect.objectContaining({ table_name: "character_inventories", column_name: "version", column_type: "bigint(20) unsigned" }),
      expect.objectContaining({ table_name: "character_inventory_stacks", column_name: "quantity", column_type: "bigint(20)" }),
      expect.objectContaining({ table_name: "world_drops", column_name: "quantity", column_type: "bigint(20)" }),
      expect.objectContaining({ table_name: "world_drops", column_name: "state", column_type: "enum('available','claimed')" }),
      expect.objectContaining({ table_name: "world_drops", column_name: "claimed_by_character_id", column_type: "binary(16)", is_nullable: "YES" }),
      expect.objectContaining({ table_name: "inventory_mutations", column_name: "action_request_id", column_type: "binary(16)" }),
      expect.objectContaining({ table_name: "inventory_ledger_entries", column_name: "quantity_delta", column_type: "bigint(20)" }),
    ]));

    const [indexes] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, index_name, non_unique, seq_in_index, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name IN (${tableNames.map(() => "?").join(", ")})
      ORDER BY table_name, index_name, seq_in_index
    `, tableNames);
    expect(indexes.filter((row) => row.table_name === "character_inventory_stacks" && row.index_name === "uq_character_inventory_stacks_item"))
      .toEqual([
        expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "character_id" }),
        expect.objectContaining({ non_unique: "0", seq_in_index: 2, column_name: "item_definition_id" }),
      ]);
    expect(indexes.filter((row) => row.table_name === "inventory_mutations" && row.index_name === "uq_inventory_mutations_action_request"))
      .toEqual([expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "action_request_id" })]);
    expect(indexes.filter((row) => row.table_name === "inventory_ledger_entries" && row.index_name === "PRIMARY"))
      .toEqual([
        expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "mutation_id" }),
        expect.objectContaining({ non_unique: "0", seq_in_index: 2, column_name: "entry_number" }),
      ]);

    const [foreignKeys] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT kcu.table_name, kcu.column_name, kcu.referenced_table_name, rc.delete_rule
      FROM information_schema.key_column_usage kcu
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_schema = kcu.constraint_schema AND rc.constraint_name = kcu.constraint_name
      WHERE kcu.constraint_schema = DATABASE() AND kcu.table_name IN (${tableNames.map(() => "?").join(", ")})
        AND kcu.referenced_table_name IS NOT NULL
      ORDER BY kcu.table_name, kcu.column_name
    `, tableNames);
    expect(foreignKeys).toEqual(expect.arrayContaining([
      expect.objectContaining({ table_name: "character_inventories", column_name: "character_id", referenced_table_name: "accounts", delete_rule: "RESTRICT" }),
      expect.objectContaining({ table_name: "character_inventory_stacks", column_name: "item_definition_id", referenced_table_name: "item_definitions", delete_rule: "RESTRICT" }),
      expect.objectContaining({ table_name: "world_drops", column_name: "server_id", referenced_table_name: "skymp_servers", delete_rule: "RESTRICT" }),
      expect.objectContaining({ table_name: "inventory_mutations", column_name: "action_request_id", referenced_table_name: "action_requests", delete_rule: "RESTRICT" }),
      expect.objectContaining({ table_name: "inventory_ledger_entries", column_name: "mutation_id", referenced_table_name: "inventory_mutations", delete_rule: "RESTRICT" }),
    ]));
    expect(foreignKeys.every((foreignKey) => foreignKey.delete_rule === "RESTRICT")).toBe(true);
  });

  it("rejects non-positive inventory quantities and inconsistent world-drop claim state", async () => {
    const characterId = "01987056-0000-7000-8000-000000002201";
    const serverId = "01987056-0000-7000-8000-000000002202";
    const definitionId = "01987056-0000-7000-8000-000000002203";
    const stackId = "01987056-0000-7000-8000-000000002204";
    const dropId = "01987056-0000-7000-8000-000000002205";
    const at = new Date("2026-08-05T00:00:00.000Z");
    await insertAccount(characterId, "inventory-schema");
    await connection.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 0, 1, ?, ?)",
      [binaryUuid(characterId), at, at],
    );
    await connection.execute(
      "INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'inventory-schema', 'v1', '{\"version\":1,\"allowed\":[]}', ?, ?)",
      [binaryUuid(serverId), at, at],
    );
    await connection.execute(
      "INSERT INTO item_definitions (id, form_key, metadata_json, metadata_sha256, created_at, updated_at) VALUES (?, 'iron.ingot', '{\"name\":\"Iron Ingot\"}', UNHEX(REPEAT('a', 64)), ?, ?)",
      [binaryUuid(definitionId), at, at],
    );
    await expect(connection.execute(
      "INSERT INTO character_inventory_stacks (id, character_id, item_definition_id, quantity, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)",
      [binaryUuid(stackId), binaryUuid(characterId), binaryUuid(definitionId), at, at],
    )).rejects.toThrow();
    await expect(connection.execute(
      "INSERT INTO world_drops (id, server_id, world_instance, item_definition_id, quantity, state, dropped_by_character_id, claimed_by_character_id, created_at, claimed_at, updated_at, version) VALUES (?, ?, 'world-one', ?, 1, 'available', ?, ?, ?, ?, ?, 1)",
      [binaryUuid(dropId), binaryUuid(serverId), binaryUuid(definitionId), binaryUuid(characterId), binaryUuid(characterId), at, at, at],
    )).rejects.toThrow();
  });

  it("creates signed bigint wallets and immutable balanced economy ledger constraints", async () => {
    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, column_name, column_type
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (
        'character_wallets', 'economy_transactions', 'economy_ledger_entries'
      )
      ORDER BY table_name, ordinal_position
    `);
    expect(columns).toEqual(expect.arrayContaining([
      { table_name: "character_wallets", column_name: "character_id", column_type: "binary(16)" },
      { table_name: "character_wallets", column_name: "balance_minor", column_type: "bigint(20)" },
      { table_name: "economy_transactions", column_name: "id", column_type: "binary(16)" },
      { table_name: "economy_transactions", column_name: "action_request_id", column_type: "binary(16)" },
      { table_name: "economy_transactions", column_name: "source_character_id", column_type: "binary(16)" },
      { table_name: "economy_transactions", column_name: "target_character_id", column_type: "binary(16)" },
      { table_name: "economy_ledger_entries", column_name: "transaction_id", column_type: "binary(16)" },
      { table_name: "economy_ledger_entries", column_name: "character_id", column_type: "binary(16)" },
    ]));

    const [indexes] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, index_name, non_unique, seq_in_index, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name IN ('economy_transactions', 'economy_ledger_entries')
      ORDER BY table_name, index_name, seq_in_index
    `);
    expect(indexes.filter((row) => row.table_name === "economy_transactions" && row.index_name === "uq_economy_transactions_action_request"))
      .toEqual([expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "action_request_id" })]);
    expect(indexes.filter((row) => row.table_name === "economy_ledger_entries" && row.index_name === "uq_economy_ledger_entries_transaction_character"))
      .toEqual([
        expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "transaction_id" }),
        expect.objectContaining({ non_unique: "0", seq_in_index: 2, column_name: "character_id" }),
      ]);
    expect(indexes.filter((row) => row.table_name === "economy_ledger_entries" && row.index_name === "PRIMARY"))
      .toEqual([
        expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "transaction_id" }),
        expect.objectContaining({ non_unique: "0", seq_in_index: 2, column_name: "entry_number" }),
      ]);

    const [foreignKeys] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT kcu.table_name, kcu.column_name, kcu.referenced_table_name, rc.delete_rule
      FROM information_schema.key_column_usage kcu
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_schema = kcu.constraint_schema AND rc.constraint_name = kcu.constraint_name
      WHERE kcu.constraint_schema = DATABASE() AND kcu.table_name IN (
        'character_wallets', 'economy_transactions', 'economy_ledger_entries'
      ) AND kcu.referenced_table_name IS NOT NULL
      ORDER BY kcu.table_name, kcu.column_name
    `);
    expect(foreignKeys).toHaveLength(6);
    expect(foreignKeys.every((foreignKey) => foreignKey.delete_rule === "RESTRICT")).toBe(true);
  });

  it("rejects invalid wallet and ledger states at the database boundary", async () => {
    const sourceId = "01987056-0000-7000-8000-000000002111";
    const targetId = "01987056-0000-7000-8000-000000002112";
    const serverId = "01987056-0000-7000-8000-000000002113";
    const actionRequestId = "01987056-0000-7000-8000-000000002114";
    const transactionId = "01987056-0000-7000-8000-000000002115";
    const negativeWalletId = "01987056-0000-7000-8000-000000002118";
    const at = "2026-08-05 00:00:00.000000";
    await insertAccount(sourceId, "economy-source");
    await insertAccount(targetId, "economy-target");
    await insertAccount(negativeWalletId, "economy-negative-wallet");
    await connection.execute(
      "INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'economy-schema', 'v1', '{\"version\":1,\"allowed\":[]}', ?, ?)",
      [binaryUuid(serverId), at, at],
    );
    await connection.execute(
      "INSERT INTO action_requests (id, server_id, character_id, idempotency_key, request_digest, action_type, action_version, state, correlation_id, created_at, updated_at) VALUES (?, ?, ?, ?, UNHEX(REPEAT('a', 64)), 'economy.transfer.v1', 1, 'received', ?, ?, ?)",
      [binaryUuid(actionRequestId), binaryUuid(serverId), binaryUuid(sourceId), binaryUuid("01987056-0000-7000-8000-000000002116"), binaryUuid("01987056-0000-7000-8000-000000002117"), at, at],
    );
    await connection.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 0, 1, ?, ?), (?, 0, 1, ?, ?)",
      [binaryUuid(sourceId), at, at, binaryUuid(targetId), at, at],
    );
    await expect(connection.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, -1, 1, ?, ?)",
      [binaryUuid(negativeWalletId), at, at],
    )).rejects.toThrow();
    await connection.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 0, 1, ?, ?)",
      [binaryUuid(negativeWalletId), at, at],
    );
    await expect(connection.execute(
      "INSERT INTO economy_transactions (id, action_request_id, source_character_id, target_character_id, amount_minor, correlation_id, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
      [binaryUuid(transactionId), binaryUuid(actionRequestId), binaryUuid(sourceId), binaryUuid(targetId), binaryUuid("01987056-0000-7000-8000-000000002119"), at],
    )).rejects.toThrow();
    await expect(connection.execute(
      "INSERT INTO economy_transactions (id, action_request_id, source_character_id, target_character_id, amount_minor, correlation_id, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
      [binaryUuid(transactionId), binaryUuid(actionRequestId), binaryUuid(sourceId), binaryUuid(sourceId), binaryUuid("01987056-0000-7000-8000-000000002119"), at],
    )).rejects.toThrow();
    await connection.execute(
      "INSERT INTO economy_transactions (id, action_request_id, source_character_id, target_character_id, amount_minor, correlation_id, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
      [binaryUuid(transactionId), binaryUuid(actionRequestId), binaryUuid(sourceId), binaryUuid(targetId), binaryUuid("01987056-0000-7000-8000-000000002119"), at],
    );
    await expect(connection.execute(
      "INSERT INTO economy_ledger_entries (transaction_id, entry_number, character_id, delta_minor, balance_after_minor, wallet_version) VALUES (?, 0, ?, -1, 0, 2)",
      [binaryUuid(transactionId), binaryUuid(sourceId)],
    )).rejects.toThrow();
    await expect(connection.execute(
      "INSERT INTO economy_ledger_entries (transaction_id, entry_number, character_id, delta_minor, balance_after_minor, wallet_version) VALUES (?, 1, ?, -1, -1, 2)",
      [binaryUuid(transactionId), binaryUuid(sourceId)],
    )).rejects.toThrow();
  });

  it("reconciles missing wallets without changing existing wallet state", async () => {
    const existingId = "01987056-0000-7000-8000-000000002121";
    const missingId = "01987056-0000-7000-8000-000000002122";
    const at = new Date("2026-08-05T00:00:00.000Z");
    await insertAccount(existingId, "wallet-existing");
    await insertAccount(missingId, "wallet-missing");
    await connection.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 77, 9, ?, ?)",
      [binaryUuid(existingId), at, at],
    );
    await expect(countMissingWallets(connection)).resolves.toBe(1);
    await expect(createMissingWallets(connection, at)).resolves.toBe(1);
    await expect(countMissingWallets(connection)).resolves.toBe(0);
    const [wallets] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT character_id, balance_minor, version FROM character_wallets WHERE character_id IN (?, ?) ORDER BY character_id",
      [binaryUuid(existingId), binaryUuid(missingId)],
    );
    expect(wallets).toEqual([
      { character_id: binaryUuid(existingId), balance_minor: "77", version: "9" },
      { character_id: binaryUuid(missingId), balance_minor: "0", version: "1" },
    ]);
  });

  it("uses durable UTF-8 tables with the required uniqueness, keys, and indexes", async () => {
    const [tables] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, engine, table_collation
      FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name IN (
        'skymp_servers', 'game_connections', 'action_requests', 'character_event_streams',
        'outbox_events', 'event_consumer_cursors', 'bridge_channel_credentials',
        'bridge_worker_leases', 'bridge_snapshots', 'bridge_snapshot_recoveries',
        'security_nonces', 'gameplay_audit'
      )
    `);
    expect(tables).toHaveLength(12);
    expect(tables.every((table) => table.engine === "InnoDB" && table.table_collation.startsWith("utf8mb4_"))).toBe(true);

    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, column_name, data_type, column_type, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (
        'skymp_servers', 'game_connections', 'action_requests', 'character_event_streams',
        'outbox_events', 'event_consumer_cursors', 'bridge_channel_credentials',
        'bridge_worker_leases', 'bridge_snapshots', 'bridge_snapshot_recoveries',
        'security_nonces', 'gameplay_audit'
      )
    `);
    const columnTypes = columns.map((column) => String(column.data_type).toLowerCase());
    expect(columnTypes).not.toContain("float");
    expect(columnTypes).not.toContain("double");
    expect(columns.filter((column) => String(column.column_name).endsWith("_at")).every((column) => String(column.column_type).includes("datetime"))).toBe(true);
    expect(columns.some((column) => column.column_name === "credential_digest" && column.data_type === "binary")).toBe(true);
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ table_name: "outbox_events", column_name: "event_key_version", column_type: "varchar(64)" }),
      expect.objectContaining({ table_name: "outbox_events", column_name: "event_mac", column_type: "binary(32)" }),
      expect.objectContaining({ table_name: "outbox_events", column_name: "delivery_lease_token", column_type: "binary(16)" }),
      expect.objectContaining({ table_name: "bridge_channel_credentials", column_name: "environment", column_type: "varchar(16)" }),
      expect.objectContaining({ table_name: "bridge_channel_credentials", column_name: "scopes", data_type: "longtext" }),
      expect.objectContaining({ table_name: "bridge_channel_credentials", column_name: "reservation_token", column_type: "binary(16)" }),
      expect.objectContaining({ table_name: "bridge_channel_credentials", column_name: "reservation_expires_at", data_type: "datetime" }),
    ]));
    expect(columns.some((column) => column.table_name === "skymp_servers" && column.column_name === "capabilities" && column.data_type === "longtext")).toBe(true);
    expect(columns.some((column) => /secret|hmac.*key|channel.*key/i.test(String(column.column_name)))).toBe(false);
    expect(columns.filter((column) => [
      "id", "server_id", "account_id", "character_id", "game_ticket_id", "idempotency_key",
      "correlation_id", "stream_id", "delivery_lease_owner", "owner_id",
      "snapshot_id",
    ].includes(String(column.column_name)) && column.column_name !== "aggregate_id")
      .every((column) => column.column_type === "binary(16)")).toBe(true);

    const [statistics] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, index_name, non_unique, seq_in_index, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name IN (
        'game_connections', 'action_requests', 'outbox_events', 'bridge_snapshots',
        'bridge_snapshot_recoveries'
      )
      ORDER BY table_name, index_name, seq_in_index
    `);
    const uniqueKeys = Object.values(
      statistics.filter((row) => row.index_name !== "PRIMARY" && Number(row.non_unique) === 0).reduce<Record<string, string[]>>((keys, row) => {
        const key = `${row.table_name}:${row.index_name}`;
        (keys[key] ??= []).push(String(row.column_name));
        return keys;
      }, {}),
    );
    expect(uniqueKeys).toContainEqual(["server_id", "idempotency_key"]);
    expect(uniqueKeys).toContainEqual(["stream_id", "sequence_number"]);
    expect(uniqueKeys).toContainEqual(["stream_id", "snapshot_version"]);
    expect(uniqueKeys).toContainEqual(["server_id", "stream_id"]);
    expect(statistics.some((row) => row.index_name === "ix_outbox_events_delivery")).toBe(true);
    expect(statistics.some((row) => row.index_name === "ix_outbox_events_correlation")).toBe(true);
    expect(statistics.filter((row) => row.index_name === "ix_outbox_events_claim")).toEqual([
      expect.objectContaining({ seq_in_index: 1, column_name: "available_at" }),
      expect.objectContaining({ seq_in_index: 2, column_name: "stream_id" }),
      expect.objectContaining({ seq_in_index: 3, column_name: "sequence_number" }),
      expect.objectContaining({ seq_in_index: 4, column_name: "id" }),
    ]);
    expect(statistics.filter((row) => row.index_name === "uq_outbox_events_lease_token")).toEqual([
      expect.objectContaining({ non_unique: "0", seq_in_index: 1, column_name: "delivery_lease_token" }),
    ]);
    expect(statistics.filter((row) => row.index_name === "ix_game_connections_server_id")).toEqual([
      expect.objectContaining({ non_unique: "1", seq_in_index: 1, column_name: "server_id" }),
      expect.objectContaining({ non_unique: "1", seq_in_index: 2, column_name: "id" }),
    ]);
    expect(statistics.filter((row) => row.index_name === "ix_game_connections_world_delivery")).toEqual([
      expect.objectContaining({ non_unique: "1", seq_in_index: 1, column_name: "server_id" }),
      expect.objectContaining({ non_unique: "1", seq_in_index: 2, column_name: "world_instance" }),
      expect.objectContaining({ non_unique: "1", seq_in_index: 3, column_name: "state" }),
      expect.objectContaining({ non_unique: "1", seq_in_index: 4, column_name: "expires_at" }),
      expect.objectContaining({ non_unique: "1", seq_in_index: 5, column_name: "character_id" }),
    ]);

    const [foreignKeys] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT kcu.table_name, kcu.column_name, kcu.referenced_table_name, kcu.referenced_column_name, rc.delete_rule
      FROM information_schema.key_column_usage kcu
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_schema = kcu.constraint_schema AND rc.constraint_name = kcu.constraint_name
      WHERE kcu.constraint_schema = DATABASE() AND kcu.referenced_table_name IS NOT NULL
        AND kcu.table_name IN (
          'game_connections', 'action_requests', 'character_event_streams', 'outbox_events',
          'event_consumer_cursors', 'bridge_channel_credentials', 'bridge_snapshots',
          'bridge_snapshot_recoveries',
          'security_nonces', 'gameplay_audit'
        )
      ORDER BY BINARY kcu.table_name, BINARY kcu.column_name
    `);
    expect(foreignKeys).toEqual([
      { table_name: "action_requests", column_name: "character_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "action_requests", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_channel_credentials", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_snapshot_recoveries", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_snapshot_recoveries", column_name: "snapshot_id", referenced_table_name: "bridge_snapshots", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_snapshot_recoveries", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_snapshots", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "character_event_streams", column_name: "character_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "event_consumer_cursors", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "event_consumer_cursors", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "account_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "character_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "game_ticket_id", referenced_table_name: "game_tickets", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "account_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "character_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "outbox_events", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "security_nonces", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
    ]);
  });

  it("rejects invalid states and JSON payloads without a positive version", async () => {
    const serverId = "01987056-0000-7000-8000-000000000101";
    const accountId = "01987056-0000-7000-8000-000000000102";
    const streamId = "01987056-0000-7000-8000-000000000104";
    const at = "2026-08-03 00:00:00.000000";
    await insertAccount(accountId, "bridge-schema-one");
    await connection.query("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'synthetic', 'v1', '{\"version\":1,\"allowed\":[\"admission\"]}', ?, ?)", [binaryUuid(serverId), at, at]);
    await connection.query("INSERT INTO character_event_streams (id, character_id, stream_kind, created_at, updated_at) VALUES (?, ?, 'character', ?, ?)", [binaryUuid(streamId), binaryUuid(accountId), at, at]);

    await expect(connection.query("UPDATE skymp_servers SET status = 'unknown' WHERE id = ?", [binaryUuid(serverId)])).rejects.toThrow();
    await expect(connection.query("UPDATE skymp_servers SET capabilities = '{\"version\":2,\"allowed\":[]}' WHERE id = ?", [binaryUuid(serverId)])).rejects.toThrow();
    await expect(connection.query("UPDATE skymp_servers SET capabilities = '{\"version\":1,\"allowed\":[],\"unknown\":true}' WHERE id = ?", [binaryUuid(serverId)])).rejects.toThrow();
    await expect(connection.query(
      "INSERT INTO action_requests (id, server_id, character_id, idempotency_key, request_digest, action_type, action_version, state, response_code, response_payload, correlation_id, created_at, updated_at) VALUES (?, ?, ?, ?, UNHEX(REPEAT('a', 64)), 'test', 1, 'completed', 'ok', '{\"result\":true}', ?, ?, ?)",
      [binaryUuid("01987056-0000-7000-8000-000000000105"), binaryUuid(serverId), binaryUuid(accountId), binaryUuid("01987056-0000-7000-8000-000000000110"), binaryUuid("01987056-0000-7000-8000-000000000106"), at, at],
    )).rejects.toThrow();
    await expect(connection.query(
      "INSERT INTO outbox_events (id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest, delivery_state, available_at, correlation_id, created_at) VALUES (?, ?, 1, 'test', 1, '{\"version\":0}', UNHEX(REPEAT('a', 64)), 'pending', ?, ?, ?)",
      [binaryUuid("01987056-0000-7000-8000-000000000107"), binaryUuid(streamId), at, binaryUuid("01987056-0000-7000-8000-000000000108"), at],
    )).rejects.toThrow();
    await expect(connection.query(
      "INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES (?, ?, 1, '{\"version\":1.5}', UNHEX(REPEAT('a', 64)), ?)",
      [binaryUuid("01987056-0000-7000-8000-000000000109"), binaryUuid(streamId), at],
    )).rejects.toThrow();
  });

  it("keeps UTC DATETIME values stable across a non-UTC session and enforces lease and snapshot boundaries", async () => {
    const serverId = "01987056-0000-7000-8000-000000000201";
    const accountId = "01987056-0000-7000-8000-000000000202";
    const streamId = "01987056-0000-7000-8000-000000000204";
    const ownerId = "01987056-0000-7000-8000-000000000207";
    const at = "2026-08-03 00:00:00.000000";
    await connection.query("SET time_zone = '+05:00'");
    await insertAccount(accountId, "bridge-schema-two");
    await connection.query("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'utc', 'v1', '{\"version\":1,\"allowed\":[]}', ?, ?)", [binaryUuid(serverId), at, at]);
    await connection.query("INSERT INTO character_event_streams (id, character_id, stream_kind, created_at, updated_at) VALUES (?, ?, 'character', ?, ?)", [binaryUuid(streamId), binaryUuid(accountId), at, at]);
    const [stored] = await connection.query<mysql.RowDataPacket[]>("SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS value FROM skymp_servers WHERE id = ?", [binaryUuid(serverId)]);
    expect(stored[0]?.value).toBe(at);
    await connection.query("INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at) VALUES ('synthetic', ?, ?, ?)", [binaryUuid(ownerId), at, at]);
    await expect(connection.query("INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at) VALUES ('synthetic', ?, ?, ?)", [binaryUuid("01987056-0000-7000-8000-000000000208"), at, at])).rejects.toThrow();
    const [lease] = await connection.query<mysql.RowDataPacket[]>("SELECT owner_id, expires_at FROM bridge_worker_leases WHERE lease_name = 'synthetic'");
    expect(lease[0]?.owner_id).toEqual(binaryUuid(ownerId));
    expect(lease[0]?.expires_at).toBeInstanceOf(Date);
    await connection.query("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES (?, ?, 1, '{\"version\":1}', UNHEX(REPEAT('b', 64)), ?)", [binaryUuid("01987056-0000-7000-8000-000000000205"), binaryUuid(streamId), at]);
    await expect(connection.query("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES (?, ?, 1, '{\"version\":1}', UNHEX(REPEAT('c', 64)), ?)", [binaryUuid("01987056-0000-7000-8000-000000000206"), binaryUuid(streamId), at])).rejects.toThrow();
    const [snapshot] = await connection.query<mysql.RowDataPacket[]>("SELECT HEX(payload_digest) AS digest FROM bridge_snapshots WHERE stream_id = ?", [binaryUuid(streamId)]);
    expect(snapshot[0]?.digest).toBe("B".repeat(64));
  });

  it("reads authoritative server status, key versions, and capabilities through the MySQL provider", async () => {
    const serverId = "01987056-0000-7000-8000-000000000301";
    const at = "2026-08-03 00:00:00.000000";
    await connection.query(
      "INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at) VALUES (?, 'production', 'disabled', 'authority', 'v7', 'v8', '{\"version\":1,\"allowed\":[\"admission\",\"actions.write\"]}', ?, ?)",
      [binaryUuid(serverId), at, at],
    );
    const provider = new MySqlSkyMpServerMetadataProvider(pool);
    await expect(provider.findServerById(serverId)).resolves.toMatchObject({
      id: serverId,
      environment: "production",
      status: "disabled",
      currentKeyVersion: "v7",
      nextKeyVersion: "v8",
      capabilities: ["admission", "actions.write"],
    });
    await expect(provider.findServerById("01987056-0000-7000-8000-000000000399")).resolves.toBeNull();
  });

  it("allows exactly one concurrent first worker-lease acquisition", async () => {
    const now = new Date("2026-08-03T00:00:00.000Z");
    const expiresAt = new Date("2026-08-03T00:01:00.000Z");
    const ownerOne = "01987056-0000-7000-8000-000000000401";
    const ownerTwo = "01987056-0000-7000-8000-000000000402";
    const results = await Promise.all([
      withTransaction(pool, (worker) => acquireWorkerLease(worker, "concurrent", ownerOne, expiresAt, now)),
      withTransaction(pool, (worker) => acquireWorkerLease(worker, "concurrent", ownerTwo, expiresAt, now)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const [lease] = await connection.query<mysql.RowDataPacket[]>("SELECT lease_name, owner_id, expires_at FROM bridge_worker_leases WHERE lease_name = 'concurrent'");
    expect(lease).toHaveLength(1);
    expect([binaryUuid(ownerOne), binaryUuid(ownerTwo)]).toContainEqual(lease[0]?.owner_id);
    expect(lease[0]?.expires_at).toBeInstanceOf(Date);
  });
});
