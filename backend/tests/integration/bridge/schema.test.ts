import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { GenericContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acquireWorkerLease } from "../../../src/bridge/repositories/events.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import { withTransaction } from "../../../src/db/transaction.js";

const migrationPath = fileURLToPath(
  new URL("../../../src/db/migrations/002_skymp_authority_bridge.sql", import.meta.url),
);

let connection: mysql.Connection;
let pool: mysql.Pool;
let stopContainer: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const container = await new GenericContainer("mariadb:11.4")
    .withEnvironment({
      MARIADB_ROOT_PASSWORD: "synthetic-root-password",
      MARIADB_ROOT_HOST: "%",
      MARIADB_DATABASE: "veloria_test",
    })
    .withExposedPorts(3306)
    .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2))
    .start();
  stopContainer = () => container.stop();
  connection = await mysql.createConnection({
    host: container.getHost(),
    port: container.getMappedPort(3306),
    user: "root",
    password: "synthetic-root-password",
    database: "veloria_test",
    multipleStatements: true,
  });
  pool = mysql.createPool({
    host: container.getHost(),
    port: container.getMappedPort(3306),
    user: "root",
    password: "synthetic-root-password",
    database: "veloria_test",
  });
  await connection.query(`
    CREATE TABLE accounts (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE characters (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, CONSTRAINT fk_characters_account FOREIGN KEY (account_id) REFERENCES accounts(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE game_tickets (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, character_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL, CONSTRAINT fk_game_tickets_account FOREIGN KEY (account_id) REFERENCES accounts(id), CONSTRAINT fk_game_tickets_character FOREIGN KEY (character_id) REFERENCES characters(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  await connection.query(await readFile(migrationPath, "utf8"));
}, 180_000);

afterAll(async () => {
  await pool?.end();
  await connection?.end();
  await stopContainer?.();
});

describe("SkyMP bridge schema", () => {
  it("uses durable UTF-8 tables with the required uniqueness, keys, and indexes", async () => {
    const [tables] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, engine, table_collation
      FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_name IN (
        'skymp_servers', 'game_connections', 'action_requests', 'character_event_streams',
        'outbox_events', 'event_consumer_cursors', 'bridge_channel_credentials',
        'bridge_worker_leases', 'bridge_snapshots', 'security_nonces', 'gameplay_audit'
      )
    `);
    expect(tables).toHaveLength(11);
    expect(tables.every((table) => table.engine === "InnoDB" && table.table_collation.startsWith("utf8mb4_"))).toBe(true);

    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, column_name, data_type, column_type, column_default
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN (
        'skymp_servers', 'game_connections', 'action_requests', 'character_event_streams',
        'outbox_events', 'event_consumer_cursors', 'bridge_channel_credentials',
        'bridge_worker_leases', 'bridge_snapshots', 'security_nonces', 'gameplay_audit'
      )
    `);
    const columnTypes = columns.map((column) => String(column.data_type).toLowerCase());
    expect(columnTypes).not.toContain("float");
    expect(columnTypes).not.toContain("double");
    expect(columns.filter((column) => String(column.column_name).endsWith("_at")).every((column) => String(column.column_type).includes("datetime"))).toBe(true);
    expect(columns.some((column) => column.column_name === "credential_digest" && column.data_type === "binary")).toBe(true);
    expect(columns.some((column) => column.table_name === "skymp_servers" && column.column_name === "capabilities" && column.data_type === "longtext")).toBe(true);
    expect(columns.some((column) => /secret|hmac.*key|channel.*key/i.test(String(column.column_name)))).toBe(false);
    const [uuidChecks] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE constraint_schema = DATABASE() AND constraint_type = 'CHECK' AND constraint_name REGEXP '(_uuid$|^chk_skymp_servers_id$)'
      ORDER BY constraint_name
    `);
    expect(uuidChecks.map((check) => check.constraint_name).sort()).toEqual([
      "chk_action_requests_character_id_uuid", "chk_action_requests_correlation_uuid", "chk_action_requests_id_uuid", "chk_action_requests_server_id_uuid",
      "chk_bridge_channel_credentials_id_uuid", "chk_bridge_channel_credentials_server_id_uuid",
      "chk_bridge_snapshots_id_uuid", "chk_bridge_snapshots_stream_id_uuid",
      "chk_character_event_streams_character_id_uuid", "chk_character_event_streams_id_uuid",
      "chk_event_consumer_cursors_server_id_uuid", "chk_event_consumer_cursors_stream_id_uuid",
      "chk_game_connections_account_id_uuid", "chk_game_connections_character_id_uuid", "chk_game_connections_id_uuid", "chk_game_connections_server_id_uuid", "chk_game_connections_ticket_id_uuid",
      "chk_gameplay_audit_account_id_uuid", "chk_gameplay_audit_aggregate_id_uuid", "chk_gameplay_audit_character_id_uuid", "chk_gameplay_audit_correlation_uuid", "chk_gameplay_audit_id_uuid", "chk_gameplay_audit_server_id_uuid",
      "chk_outbox_events_correlation_uuid", "chk_outbox_events_id_uuid", "chk_outbox_events_stream_id_uuid",
      "chk_security_nonces_id_uuid", "chk_security_nonces_server_id_uuid", "chk_skymp_servers_id",
    ].sort());

    const [statistics] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT table_name, index_name, non_unique, seq_in_index, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name IN ('action_requests', 'outbox_events', 'bridge_snapshots')
      ORDER BY table_name, index_name, seq_in_index
    `);
    const uniqueKeys = Object.values(
      statistics.filter((row) => row.index_name !== "PRIMARY" && row.non_unique === 0).reduce<Record<string, string[]>>((keys, row) => {
        const key = `${row.table_name}:${row.index_name}`;
        (keys[key] ??= []).push(String(row.column_name));
        return keys;
      }, {}),
    );
    expect(uniqueKeys).toContainEqual(["server_id", "idempotency_key"]);
    expect(uniqueKeys).toContainEqual(["stream_id", "sequence_number"]);
    expect(uniqueKeys).toContainEqual(["stream_id", "snapshot_version"]);
    expect(statistics.some((row) => row.index_name === "ix_outbox_events_delivery")).toBe(true);
    expect(statistics.some((row) => row.index_name === "ix_outbox_events_correlation")).toBe(true);

    const [foreignKeys] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT kcu.table_name, kcu.column_name, kcu.referenced_table_name, kcu.referenced_column_name, rc.delete_rule
      FROM information_schema.key_column_usage kcu
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_schema = kcu.constraint_schema AND rc.constraint_name = kcu.constraint_name
      WHERE kcu.constraint_schema = DATABASE() AND kcu.referenced_table_name IS NOT NULL
        AND kcu.table_name IN (
          'game_connections', 'action_requests', 'character_event_streams', 'outbox_events',
          'event_consumer_cursors', 'bridge_channel_credentials', 'bridge_snapshots',
          'security_nonces', 'gameplay_audit'
        )
      ORDER BY BINARY kcu.table_name, BINARY kcu.column_name
    `);
    expect(foreignKeys).toEqual([
      { table_name: "action_requests", column_name: "character_id", referenced_table_name: "characters", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "action_requests", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_channel_credentials", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "bridge_snapshots", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "character_event_streams", column_name: "character_id", referenced_table_name: "characters", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "event_consumer_cursors", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "event_consumer_cursors", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "account_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "character_id", referenced_table_name: "characters", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "game_ticket_id", referenced_table_name: "game_tickets", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "game_connections", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "account_id", referenced_table_name: "accounts", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "character_id", referenced_table_name: "characters", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "gameplay_audit", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "outbox_events", column_name: "stream_id", referenced_table_name: "character_event_streams", referenced_column_name: "id", delete_rule: "RESTRICT" },
      { table_name: "security_nonces", column_name: "server_id", referenced_table_name: "skymp_servers", referenced_column_name: "id", delete_rule: "RESTRICT" },
    ]);
  });

  it("rejects invalid UUIDs, invalid states, and JSON payloads without a positive version", async () => {
    const serverId = "01987056-0000-7000-8000-000000000101";
    const accountId = "01987056-0000-7000-8000-000000000102";
    const characterId = "01987056-0000-7000-8000-000000000103";
    const streamId = "01987056-0000-7000-8000-000000000104";
    const at = "2026-08-03 00:00:00.000000";
    await connection.query("INSERT INTO accounts (id) VALUES (?)", [accountId]);
    await connection.query("INSERT INTO characters (id, account_id) VALUES (?, ?)", [characterId, accountId]);
    await connection.query("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'synthetic', 'v1', '{\"version\":1,\"allowed\":[\"admission\"]}', ?, ?)", [serverId, at, at]);
    await connection.query("INSERT INTO character_event_streams (id, character_id, stream_kind, created_at, updated_at) VALUES (?, ?, 'character', ?, ?)", [streamId, characterId, at, at]);

    await expect(connection.query("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES ('not-a-uuid', 'test', 'active', 'synthetic', 'v1', '{\"version\":1,\"allowed\":[]}', ?, ?)", [at, at])).rejects.toThrow();
    await expect(connection.query("UPDATE skymp_servers SET status = 'unknown' WHERE id = ?", [serverId])).rejects.toThrow();
    await expect(connection.query("UPDATE skymp_servers SET capabilities = '{\"version\":2,\"allowed\":[]}' WHERE id = ?", [serverId])).rejects.toThrow();
    await expect(connection.query("UPDATE skymp_servers SET capabilities = '{\"version\":1,\"allowed\":[],\"unknown\":true}' WHERE id = ?", [serverId])).rejects.toThrow();
    await expect(connection.query("INSERT INTO action_requests (id, server_id, character_id, idempotency_key, request_digest, action_type, action_version, state, correlation_id, created_at, updated_at) VALUES ('01987056-0000-7000-8000-000000000110', ?, ?, 'b', UNHEX(REPEAT('a', 64)), 'test', 1, 'received', 'bad-correlation', ?, ?)", [serverId, characterId, at, at])).rejects.toThrow();
    await expect(connection.query("INSERT INTO action_requests (id, server_id, character_id, idempotency_key, request_digest, action_type, action_version, state, response_code, response_payload, correlation_id, created_at, updated_at) VALUES ('01987056-0000-7000-8000-000000000105', ?, ?, 'a', UNHEX(REPEAT('a', 64)), 'test', 1, 'completed', 'ok', '{\"result\":true}', '01987056-0000-7000-8000-000000000106', ?, ?)", [serverId, characterId, at, at])).rejects.toThrow();
    await expect(connection.query("INSERT INTO outbox_events (id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest, delivery_state, available_at, correlation_id, created_at) VALUES ('01987056-0000-7000-8000-000000000107', ?, 1, 'test', 1, '{\"version\":0}', UNHEX(REPEAT('a', 64)), 'pending', ?, '01987056-0000-7000-8000-000000000108', ?)", [streamId, at, at])).rejects.toThrow();
    await expect(connection.query("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES ('01987056-0000-7000-8000-000000000109', ?, 1, '{\"version\":1.5}', UNHEX(REPEAT('a', 64)), ?)", [streamId, at])).rejects.toThrow();
  });

  it("keeps UTC DATETIME values stable across a non-UTC session and enforces lease and snapshot boundaries", async () => {
    const serverId = "01987056-0000-7000-8000-000000000201";
    const accountId = "01987056-0000-7000-8000-000000000202";
    const characterId = "01987056-0000-7000-8000-000000000203";
    const streamId = "01987056-0000-7000-8000-000000000204";
    const at = "2026-08-03 00:00:00.000000";
    await connection.query("SET time_zone = '+05:00'");
    await connection.query("INSERT INTO accounts (id) VALUES (?)", [accountId]);
    await connection.query("INSERT INTO characters (id, account_id) VALUES (?, ?)", [characterId, accountId]);
    await connection.query("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'utc', 'v1', '{\"version\":1,\"allowed\":[]}', ?, ?)", [serverId, at, at]);
    await connection.query("INSERT INTO character_event_streams (id, character_id, stream_kind, created_at, updated_at) VALUES (?, ?, 'character', ?, ?)", [streamId, characterId, at, at]);
    const [stored] = await connection.query<mysql.RowDataPacket[]>("SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s.%f') AS value FROM skymp_servers WHERE id = ?", [serverId]);
    expect(stored[0]?.value).toBe(at);
    await connection.query("INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at) VALUES ('synthetic', 'owner', ?, ?)", [at, at]);
    await expect(connection.query("INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at) VALUES ('synthetic', 'other', ?, ?)", [at, at])).rejects.toThrow();
    const [lease] = await connection.query<mysql.RowDataPacket[]>("SELECT owner_id, expires_at FROM bridge_worker_leases WHERE lease_name = 'synthetic'");
    expect(lease[0]?.owner_id).toBe("owner");
    expect(lease[0]?.expires_at).toBeInstanceOf(Date);
    await connection.query("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES ('01987056-0000-7000-8000-000000000205', ?, 1, '{\"version\":1}', UNHEX(REPEAT('b', 64)), ?)", [streamId, at]);
    await expect(connection.query("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES ('01987056-0000-7000-8000-000000000206', ?, 1, '{\"version\":1}', UNHEX(REPEAT('c', 64)), ?)", [streamId, at])).rejects.toThrow();
    const [snapshot] = await connection.query<mysql.RowDataPacket[]>("SELECT HEX(payload_digest) AS digest FROM bridge_snapshots WHERE stream_id = ?", [streamId]);
    expect(snapshot[0]?.digest).toBe("B".repeat(64));
  });

  it("reads authoritative server status, key versions, and capabilities through the MySQL provider", async () => {
    const serverId = "01987056-0000-7000-8000-000000000301";
    const at = "2026-08-03 00:00:00.000000";
    await connection.query(
      "INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at) VALUES (?, 'production', 'disabled', 'authority', 'v7', 'v8', '{\"version\":1,\"allowed\":[\"admission\",\"actions.write\"]}', ?, ?)",
      [serverId, at, at],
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
    const results = await Promise.all([
      withTransaction(pool, (worker) => acquireWorkerLease(worker, "concurrent", "one", expiresAt, now)),
      withTransaction(pool, (worker) => acquireWorkerLease(worker, "concurrent", "two", expiresAt, now)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const [lease] = await connection.query<mysql.RowDataPacket[]>("SELECT lease_name, owner_id, expires_at FROM bridge_worker_leases WHERE lease_name = 'concurrent'");
    expect(lease).toHaveLength(1);
    expect(["one", "two"]).toContain(lease[0]?.owner_id);
    expect(lease[0]?.expires_at).toBeInstanceOf(Date);
  });
});
