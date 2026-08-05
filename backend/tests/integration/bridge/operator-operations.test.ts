import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MySqlBridgeOperations } from "../../../src/bridge/operations/mysql-bridge-operations.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const serverId = "01989c90-0000-7000-8000-000000000101";
const accountId = "01989c90-0000-7000-8000-000000000102";
const streamId = "01989c90-0000-7000-8000-000000000103";
const eventId = "01989c90-0000-7000-8000-000000000104";
const correlationId = "01989c90-0000-7000-8000-000000000105";
const at = new Date("2026-08-04T12:00:00.000Z");

describe.skipIf(!process.env.TEST_DATABASE_URL)("authoritative operator operations", () => {
  let database: TestMariaDb;
  let sequence = 200;
  const service = () => new MySqlBridgeOperations({
    pool: database.pool,
    capabilities: { authenticate: async () => ({ operatorId: "operator:synthetic-one" }) },
    random: { bytes: (length) => new Uint8Array(length), uuidV7: () => `01989c90-0000-7000-8000-${String(sequence++).padStart(12, "0")}` },
    liveChannels: { disconnect: () => true },
  });

  beforeAll(async () => {
    database = await startMariaDb();
    await runMigrations(database.pool);
    await database.pool.execute(`INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, version, auth_version, created_at, updated_at
    ) VALUES (?, 'operator@example.test', ?, 'Operator Test', ?, '$argon2id$synthetic', ?,
      'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), Buffer.from("operator@example.test"), Buffer.from("operator test"), at, at, at, at]);
    await database.pool.execute(`INSERT INTO skymp_servers
      (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
      VALUES (?, 'test', 'active', 'Operator Server', 'v1', NULL, '{"version":1,"allowed":["events"]}', ?, ?)`,
    [uuidToBuffer(serverId), at, at]);
    await database.pool.execute(`INSERT INTO character_event_streams
      (id, character_id, stream_kind, next_sequence, created_at, updated_at)
      VALUES (?, ?, 'character', 2, ?, ?)`, [uuidToBuffer(streamId), uuidToBuffer(accountId), at, at]);
    await database.pool.execute(`INSERT INTO outbox_events
      (id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
       event_key_version, event_mac, delivery_state, available_at, delivery_attempts, quarantined_at,
       correlation_id, created_at)
      VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1, '{"version":1}', ?, 'v1', ?,
       'quarantined', ?, 5, ?, ?, ?)`,
    [uuidToBuffer(eventId), uuidToBuffer(streamId), Buffer.alloc(32, 1), Buffer.alloc(32, 2), at, at, uuidToBuffer(correlationId), at]);
    await database.pool.execute(`INSERT INTO bridge_stream_recovery
      (stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
       quarantined_at, updated_at) VALUES (?, ?, 1, 5, 'quarantined', ?, ?)`,
    [uuidToBuffer(streamId), uuidToBuffer(eventId), at, at]);
    await database.pool.execute(`INSERT INTO event_consumer_cursors
      (server_id, stream_id, acknowledged_sequence, updated_at) VALUES (?, ?, 0, ?)`,
    [uuidToBuffer(serverId), uuidToBuffer(streamId), at]);
  }, 180_000);

  afterAll(async () => { await database?.stop(); });
  beforeEach(async () => {
    await database.pool.execute("DELETE FROM gameplay_audit WHERE operator_id = 'operator:synthetic-one'");
    await database.pool.execute("UPDATE skymp_servers SET status = 'active', current_key_version = 'v1', next_key_version = NULL WHERE id = ?", [uuidToBuffer(serverId)]);
  });

  it("commits server disablement and accepted outcome audit atomically", async () => {
    await service().disableServer({ serverId, operatorId: "operator:synthetic-one", reason: "approved maintenance", correlationId, occurredAt: at });
    const [servers] = await database.pool.execute<RowDataPacket[]>("SELECT status FROM skymp_servers WHERE id = ?", [uuidToBuffer(serverId)]);
    const [audit] = await database.pool.execute<RowDataPacket[]>("SELECT action_type, outcome FROM gameplay_audit WHERE correlation_id = ? ORDER BY created_at", [uuidToBuffer(correlationId)]);
    expect(servers[0]?.status).toBe("disabled");
    expect(audit).toEqual([expect.objectContaining({ action_type: "bridge.server.disable.v1", outcome: "accepted" })]);
  });

  it("rolls back a durable mutation when the accepted outcome audit cannot commit", async () => {
    await database.pool.query(`CREATE TRIGGER reject_operator_audit BEFORE INSERT ON gameplay_audit
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic audit failure'`);
    await expect(service().disableServer({ serverId, operatorId: "operator:synthetic-one", reason: "approved maintenance", correlationId, occurredAt: at })).rejects.toThrow();
    await database.pool.query("DROP TRIGGER reject_operator_audit");
    const [servers] = await database.pool.execute<RowDataPacket[]>("SELECT status FROM skymp_servers WHERE id = ?", [uuidToBuffer(serverId)]);
    expect(servers[0]?.status).toBe("active");
  });

  it("fences key rotation and atomically releases quarantine with its outcome", async () => {
    await expect(service().rotateServerKeyMetadata({ serverId, expectedCurrentKeyVersion: "stale", currentKeyVersion: "v2", nextKeyVersion: "v3", operatorId: "operator:synthetic-one", reason: "approved rotation", correlationId, occurredAt: at }))
      .rejects.toMatchObject({ code: "operator_conflict" });
    await service().releaseQuarantine({ streamId, operatorId: "operator:synthetic-one", reason: "approved replay", correlationId, occurredAt: at });
    const [events] = await database.pool.execute<RowDataPacket[]>("SELECT delivery_state, delivery_attempts FROM outbox_events WHERE id = ?", [uuidToBuffer(eventId)]);
    const [recovery] = await database.pool.execute<RowDataPacket[]>("SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ?", [uuidToBuffer(streamId)]);
    const [audit] = await database.pool.execute<RowDataPacket[]>("SELECT action_type, outcome FROM gameplay_audit WHERE correlation_id = ? AND action_type = 'bridge.quarantine.release.v1'", [uuidToBuffer(correlationId)]);
    expect(events).toEqual([expect.objectContaining({ delivery_state: "pending", delivery_attempts: 0 })]);
    expect(recovery).toEqual([]);
    expect(audit).toEqual([expect.objectContaining({ outcome: "accepted" })]);
  });
});
