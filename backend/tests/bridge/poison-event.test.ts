import { createHash } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  MySqlQuarantineRepository,
  PoisonEventQuarantine,
  QuarantinedStreamError,
  type QuarantineRepository,
} from "../../src/bridge/events/quarantine.js";
import { MySqlReplayRepository, ReplayService } from "../../src/bridge/events/replay.js";
import { signAuthoritativeEventV2 } from "../../src/bridge/events/event-mac.js";
import { runMigrations } from "../../src/db/migrate.js";
import { uuidToBuffer } from "../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const streamId = "01989c70-0000-7000-8000-000000000101";
const eventId = "01989c70-0000-7000-8000-000000000102";

class MemoryQuarantine implements QuarantineRepository {
  readonly quarantined = new Set<string>();
  readonly auditedActions: string[] = [];
  async quarantine(input: { streamId: string }): Promise<void> { this.quarantined.add(input.streamId); }
  async isQuarantined(input: { streamId: string }): Promise<boolean> { return this.quarantined.has(input.streamId); }
  async recover(input: { streamId: string; action: string }): Promise<void> {
    this.auditedActions.push(input.action);
    if (input.action === "release" || input.action === "replace") this.quarantined.delete(input.streamId);
  }
}

describe("poison-event quarantine", () => {
  it("quarantines exactly on the fifth failed delivery and blocks later aggregate events", async () => {
    const repository = new MemoryQuarantine();
    const quarantine = new PoisonEventQuarantine(repository);

    for (let deliveryAttempts = 1; deliveryAttempts < 5; deliveryAttempts += 1) {
      expect(await quarantine.recordFailure({ streamId, eventId, deliveryAttempts,
        leaseOwner: "01989c70-0000-7000-8000-000000000104",
        leaseToken: "01989c70-0000-7000-8000-000000000105",
        failedAt: new Date("2026-08-04T12:00:00.000Z") })).toBe(false);
    }
    expect(await quarantine.recordFailure({ streamId, eventId, deliveryAttempts: 5,
      leaseOwner: "01989c70-0000-7000-8000-000000000104",
      leaseToken: "01989c70-0000-7000-8000-000000000105",
      failedAt: new Date("2026-08-04T12:00:00.000Z") })).toBe(true);
    await expect(quarantine.assertCanAdvance(streamId))
      .rejects.toBeInstanceOf(QuarantinedStreamError);
  });

  it("requires an explicit audited operator action to release a quarantined stream", async () => {
    const repository = new MemoryQuarantine();
    repository.quarantined.add(streamId);
    const quarantine = new PoisonEventQuarantine(repository);

    await quarantine.recover({
      streamId,
      action: "release",
      operatorId: "operator:synthetic-1",
      correlationId: "01989c70-0000-7000-8000-000000000103",
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    });

    await expect(quarantine.assertCanAdvance(streamId)).resolves.toBeUndefined();
    expect(repository.auditedActions).toEqual(["release"]);
  });

  it("rejects replacement recovery without a newer schema version", async () => {
    const quarantine = new PoisonEventQuarantine(new MemoryQuarantine());
    const replacementPayload = { version: 1 };
    await expect(quarantine.recover({
      streamId,
      action: "replace",
      replacementSchemaVersion: 1,
      poisonedSchemaVersion: 1,
      replacement: {
        payload: replacementPayload,
        payloadSha256: createHash("sha256").update(JSON.stringify(replacementPayload)).digest("hex"),
        keyVersion: "channel-v1",
        mac: Buffer.alloc(32, 8).toString("base64url"),
      },
      operatorId: "operator:synthetic-1",
      correlationId: "01989c70-0000-7000-8000-000000000103",
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    })).rejects.toMatchObject({ code: "quarantine_recovery_invalid" });
  });

  it("keeps a permanently closed stream quarantined after auditing the operator action", async () => {
    const repository = new MemoryQuarantine();
    repository.quarantined.add(streamId);
    const quarantine = new PoisonEventQuarantine(repository);

    await quarantine.recover({
      streamId,
      action: "close",
      operatorId: "operator:synthetic-1",
      correlationId: "01989c70-0000-7000-8000-000000000103",
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    });

    await expect(quarantine.assertCanAdvance(streamId)).rejects.toBeInstanceOf(QuarantinedStreamError);
    expect(repository.auditedActions).toEqual(["close"]);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("MySQL poison-event recovery", () => {
  let database: TestMariaDb;
  const accountId = "01989c70-0000-7000-8000-000000000111";
  const leaseOwner = "01989c70-0000-7000-8000-000000000112";
  const leaseToken = "01989c70-0000-7000-8000-000000000113";
  const correlationId = "01989c70-0000-7000-8000-000000000114";
  const at = new Date("2026-08-04T12:00:00.000Z");
  const originalPayload = JSON.stringify({ version: 1, aggregateVersion: "1" });

  beforeAll(async () => {
    database = await startMariaDb();
    await runMigrations(database.pool);
    await database.pool.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
        whitelist_state, version, auth_version, created_at, updated_at
      ) VALUES (?, 'poison@example.test', ?, 'Poison Test', ?, '$argon2id$synthetic', ?,
        'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(accountId), Buffer.from("poison@example.test"), Buffer.from("poison test"), at, at, at, at],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 2, ?, ?)`,
      [uuidToBuffer(streamId), uuidToBuffer(accountId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO outbox_events (
        id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
        event_key_version, event_mac, delivery_state, available_at, delivery_lease_owner,
        delivery_lease_token, delivery_lease_expires_at, delivery_attempts, correlation_id, created_at
      ) VALUES (?, ?, 1, 'bridge.observation.accepted.v1', 1, ?, ?, 'channel-v1', ?,
        'leased', ?, ?, ?, ?, 5, ?, ?)`,
      [uuidToBuffer(eventId), uuidToBuffer(streamId), originalPayload,
        createHash("sha256").update(originalPayload).digest(),
        Buffer.alloc(32, 7), at, uuidToBuffer(leaseOwner), uuidToBuffer(leaseToken),
        new Date("2026-08-04T12:00:30.000Z"), uuidToBuffer(correlationId), at],
    );
  }, 180_000);

  afterAll(async () => { await database?.stop(); });

  beforeEach(async () => {
    await database.pool.execute("DELETE FROM bridge_stream_recovery WHERE stream_id = ?", [uuidToBuffer(streamId)]);
    await database.pool.execute(
      `UPDATE outbox_events SET event_type = 'bridge.observation.accepted.v1', schema_version = 1, payload = ?, payload_digest = ?,
         event_key_version = 'channel-v1', event_mac = ?, delivery_state = 'leased',
         available_at = ?, delivery_lease_owner = ?, delivery_lease_token = ?,
         delivery_lease_expires_at = ?, delivery_attempts = 5, quarantined_at = NULL
       WHERE id = ?`,
      [originalPayload, createHash("sha256").update(originalPayload).digest(), Buffer.alloc(32, 7), at,
        uuidToBuffer(leaseOwner), uuidToBuffer(leaseToken), new Date("2026-08-04T12:00:30.000Z"),
        uuidToBuffer(eventId)],
    );
    await database.pool.execute("DELETE FROM gameplay_audit WHERE correlation_id = ?", [uuidToBuffer(correlationId)]);
  });

  it("releases the poison event as a fresh retry and records the operator action atomically", async () => {
    const repository = new MySqlQuarantineRepository(database.pool);
    await repository.quarantine({ streamId, eventId, leaseOwner, leaseToken, deliveryAttempts: 5, failedAt: at });
    await repository.recover({
      streamId,
      action: "release",
      operatorId: "operator:synthetic-1",
      correlationId,
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    });

    const [events] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state, delivery_attempts, quarantined_at FROM outbox_events WHERE id = ?",
      [uuidToBuffer(eventId)],
    );
    const [audits] = await database.pool.execute<RowDataPacket[]>(
      "SELECT action_type, aggregate_id FROM gameplay_audit WHERE correlation_id = ?",
      [uuidToBuffer(correlationId)],
    );
    expect(events).toEqual([expect.objectContaining({
      delivery_state: "pending",
      delivery_attempts: 0,
      quarantined_at: null,
    })]);
    expect(audits).toEqual([expect.objectContaining({
      action_type: "bridge.quarantine.release.v1",
      aggregate_id: streamId,
    })]);
  });

  it("atomically replaces a poison event with a newly signed higher-schema event", async () => {
    const channelKeys = {
      getChannelKeys: async () => ({ current: { version: "channel-v2", secret: Buffer.alloc(32, 8) } }),
    };
    const repository = new MySqlQuarantineRepository(database.pool, channelKeys);
    const replacement = await signAuthoritativeEventV2({
      eventId,
      streamId,
      sequence: "1",
      schemaVersion: 2,
      eventType: "bridge.observation.accepted.v2",
      createdAt: at.toISOString(),
      payload: {
        version: 2,
        actionType: "bridge.observation.v1",
        aggregateVersion: "1",
        bindingId: "01989c70-0000-7000-8000-000000000116",
        characterId: accountId,
        observationKind: "presence",
        replacesSchemaVersion: 1,
      },
    }, channelKeys);
    await repository.quarantine({ streamId, eventId, leaseOwner, leaseToken, deliveryAttempts: 5, failedAt: at });
    await repository.recover({
      streamId,
      action: "replace",
      poisonedSchemaVersion: 1,
      replacementSchemaVersion: 2,
      replacement,
      operatorId: "operator:synthetic-1",
      correlationId,
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    });

    const [events] = await database.pool.execute<RowDataPacket[]>(
      `SELECT schema_version, payload, HEX(payload_digest) AS payload_digest,
         event_key_version, TO_BASE64(event_mac) AS event_mac, delivery_state, delivery_attempts
       FROM outbox_events WHERE id = ?`,
      [uuidToBuffer(eventId)],
    );
    expect(events[0]).toMatchObject({
      schema_version: 2,
      payload_digest: replacement.payloadSha256.toUpperCase(),
      event_key_version: "channel-v2",
      delivery_state: "pending",
      delivery_attempts: 0,
    });
    expect(typeof events[0]?.payload === "string" ? JSON.parse(events[0].payload) : events[0]?.payload)
      .toEqual(replacement.payload);
    expect(Buffer.from(String(events[0]?.event_mac).replaceAll("\n", ""), "base64").toString("base64url"))
      .toBe(replacement.mac);
    const replayed = await new MySqlReplayRepository(database.pool).readPage({
      serverId: leaseOwner,
      streamId,
      expectedSequence: 1n,
      limit: 1,
    });
    expect(replayed.events).toEqual([replacement]);
  });

  it("rejects a stale worker that no longer owns the exact event lease fence", async () => {
    const repository = new MySqlQuarantineRepository(database.pool);

    await expect(repository.quarantine({
      streamId,
      eventId,
      leaseOwner,
      leaseToken: "01989c70-0000-7000-8000-000000000199",
      deliveryAttempts: 5,
      failedAt: at,
    })).rejects.toMatchObject({ code: "quarantine_recovery_invalid" });

    const [events] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state FROM outbox_events WHERE id = ?",
      [uuidToBuffer(eventId)],
    );
    expect(events).toEqual([expect.objectContaining({ delivery_state: "leased" })]);
  });

  it("reconciles a crashed fifth attempt after its lease expires", async () => {
    const repository = new MySqlQuarantineRepository(database.pool);
    await database.pool.execute(
      "UPDATE outbox_events SET delivery_lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?",
      [uuidToBuffer(eventId)],
    );

    await expect(repository.reconcileExpired(new Date("2026-08-04T12:05:00.000Z"))).resolves.toBe(1);
    const [events] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state, delivery_attempts FROM outbox_events WHERE id = ?",
      [uuidToBuffer(eventId)],
    );
    const [recovery] = await database.pool.execute<RowDataPacket[]>(
      "SELECT recovery_state, delivery_attempts FROM bridge_stream_recovery WHERE stream_id = ?",
      [uuidToBuffer(streamId)],
    );
    expect(events).toEqual([expect.objectContaining({ delivery_state: "quarantined", delivery_attempts: 5 })]);
    expect(recovery).toEqual([expect.objectContaining({ recovery_state: "quarantined", delivery_attempts: 5 })]);
  });

  it("persists permanent closure and refuses every later recovery action", async () => {
    const repository = new MySqlQuarantineRepository(database.pool);
    await repository.quarantine({ streamId, eventId, leaseOwner, leaseToken, deliveryAttempts: 5, failedAt: at });
    await repository.recover({
      streamId,
      action: "close",
      operatorId: "operator:synthetic-1",
      correlationId,
      recoveredAt: new Date("2026-08-04T12:05:00.000Z"),
    });

    await expect(repository.recover({
      streamId,
      action: "release",
      operatorId: "operator:synthetic-2",
      correlationId: "01989c70-0000-7000-8000-000000000115",
      recoveredAt: new Date("2026-08-04T12:06:00.000Z"),
    })).rejects.toMatchObject({ code: "quarantine_recovery_invalid" });
    const [states] = await database.pool.execute<RowDataPacket[]>(
      "SELECT recovery_state, operator_id, recovery_action FROM bridge_stream_recovery WHERE stream_id = ?",
      [uuidToBuffer(streamId)],
    );
    expect(states).toEqual([expect.objectContaining({
      recovery_state: "closed",
      operator_id: "operator:synthetic-1",
      recovery_action: "close",
    })]);
  });

  it("blocks replay at the durable quarantine boundary", async () => {
    const quarantine = new MySqlQuarantineRepository(database.pool);
    await quarantine.quarantine({ streamId, eventId, leaseOwner, leaseToken, deliveryAttempts: 5, failedAt: at });
    const mysqlReplay = new MySqlReplayRepository(database.pool);
    const replay = new ReplayService({
      canConsume: async () => true,
      getCursor: async () => 0n,
      getRecoveryState: async (requestedStreamId) => await mysqlReplay.getRecoveryState(requestedStreamId),
      readPage: async (input) => await mysqlReplay.readPage(input),
      listConsumerStreams: async () => [],
    });

    await expect(replay.loadPage({ serverId: leaseOwner, streamId, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "replay_gap" });
  });
});
