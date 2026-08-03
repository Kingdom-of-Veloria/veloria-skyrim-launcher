import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { GenericContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const migrationPath = fileURLToPath(
  new URL("../../../src/db/migrations/002_skymp_authority_bridge.sql", import.meta.url),
);

let connection: mysql.Connection;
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
  await connection.query(`
    CREATE TABLE accounts (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE characters (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, CONSTRAINT fk_characters_account FOREIGN KEY (account_id) REFERENCES accounts(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    CREATE TABLE game_tickets (id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, character_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL, CONSTRAINT fk_game_tickets_account FOREIGN KEY (account_id) REFERENCES accounts(id), CONSTRAINT fk_game_tickets_character FOREIGN KEY (character_id) REFERENCES characters(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  await connection.query(await readFile(migrationPath, "utf8"));
}, 180_000);

afterAll(async () => {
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
    expect(columns.some((column) => /secret|hmac.*key|channel.*key/i.test(String(column.column_name)))).toBe(false);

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
      SELECT constraint_name FROM information_schema.referential_constraints
      WHERE constraint_schema = DATABASE() AND table_name IN ('game_connections', 'action_requests', 'outbox_events', 'event_consumer_cursors', 'bridge_snapshots', 'security_nonces', 'gameplay_audit')
    `);
    expect(foreignKeys.length).toBeGreaterThanOrEqual(10);
  });
});
