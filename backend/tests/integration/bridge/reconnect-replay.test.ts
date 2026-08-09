import { createHash } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendEvent } from "../../../src/bridge/events/append-event.js";
import { claimEvents } from "../../../src/bridge/events/claim-events.js";
import {
  AcknowledgementService,
  MySqlAcknowledgementRepository,
  type DeliveredEventProof,
} from "../../../src/bridge/events/acknowledge.js";
import { MySqlReplayRepository, ReplayService } from "../../../src/bridge/events/replay.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import {
  BridgeChannelCredentialService,
  MySqlChannelCredentialRepository,
} from "../../../src/bridge/security/channel-credentials.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  SnapshotMacVerifier,
} from "../../../src/bridge/events/snapshot-provider.js";
import { BridgeHealthProbeWorker } from "../../../src/workers/bridge-health-probe.js";
import type { BridgeMetricLabels, BridgeMetricName } from "../../../src/bridge/observability/metrics.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const serverOne = "01989c70-0000-7000-8000-000000000001";
const serverTwo = "01989c70-0000-7000-8000-000000000002";
const accountId = "01989c70-0000-7000-8000-000000000101";
const streamId = "01989c70-0000-7000-8000-000000000201";
let counter = 300;
let database: TestMariaDb;

function uuid() { return `01989c70-0000-7000-8000-${String(counter++).padStart(12, "0")}`; }

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  for (const [id, name] of [[serverOne, "Task Seven One"], [serverTwo, "Task Seven Two"]]) {
    await database.pool.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', ?, 'request-v1', NULL, '{"version":1,"allowed":["events"]}', ?, ?)`,
      [uuidToBuffer(id), name, now, now],
    );
  }
  await database.pool.execute(
    `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
      version, auth_version, created_at, updated_at)
     VALUES (?, 'task7@example.test', 'task7@example.test', 'Task Seven', 'task seven', '$argon2id$synthetic', ?,
       'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), now, now, now, now],
  );
  await database.pool.execute(
    "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
    [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
  );
  for (const serverId of [serverOne, serverTwo]) {
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, DATE_ADD(?, INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(uuid()), uuidToBuffer(serverId), uuidToBuffer(accountId), uuidToBuffer(accountId), `actor:${serverId.slice(-4)}`, now, new Date("2027-08-04T12:00:00.000Z")],
    );
  }
  for (let index = 0; index < 3; index += 1) {
    await withTransaction(database.pool, (connection) => appendEvent(connection, {
      streamId,
      eventType: "bridge.observation.accepted.v1",
      payload: { version: 1, actionType: "bridge.observation.v1", bindingId: uuid(), characterId: accountId, observationKind: "presence" },
      correlationId: uuid(),
    }, {
      clock: { now: () => new Date(now.getTime() + index * 1_000) },
      random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
      channelKeys: { async getChannelKeys() { return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x61) } }; } },
    }));
  }
}, 180_000);

afterAll(async () => { await database?.stop(); });

async function createAcknowledgementFixture(eventCount = 2, bindServerTwo = false) {
  const fixtureAccountId = uuid();
  const fixtureStreamId = uuid();
  const suffix = String(counter);
  await database.pool.execute(
    `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
      version, auth_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', UTC_TIMESTAMP(6), 'seven-edicts-v1', UTC_TIMESTAMP(6),
       'active', 1, 'approved', 1, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
    [uuidToBuffer(fixtureAccountId), `ack-${suffix}@example.test`, `ack-${suffix}@example.test`,
      `Ack ${suffix}`, `ack ${suffix}`],
  );
  await database.pool.execute(
    `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
     VALUES (?, ?, 'character', 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
    [uuidToBuffer(fixtureStreamId), uuidToBuffer(fixtureAccountId)],
  );
  for (const boundServerId of bindServerTwo ? [serverOne, serverTwo] : [serverOne]) {
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, UTC_TIMESTAMP(6),
         DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(uuid()), uuidToBuffer(boundServerId), uuidToBuffer(fixtureAccountId),
        uuidToBuffer(fixtureAccountId), `actor:ack:${suffix}:${boundServerId.slice(-4)}`],
    );
  }
  const events = [];
  for (let index = 0; index < eventCount; index += 1) {
    events.push(await withTransaction(database.pool, (connection) => appendEvent(connection, {
      streamId: fixtureStreamId,
      eventType: "bridge.observation.accepted.v1",
      payload: { version: 1, actionType: "bridge.observation.v1", bindingId: uuid(),
        characterId: fixtureAccountId, observationKind: "presence" },
      correlationId: uuid(),
    }, {
      clock: { now: () => new Date(now.getTime() + index * 1_000) },
      random: { bytes: (length) => Buffer.alloc(length, 0x52), uuidV7: uuid },
      channelKeys: { async getChannelKeys() {
        return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x61) } };
      } },
    })));
  }
  return { accountId: fixtureAccountId, streamId: fixtureStreamId, events };
}

function replayProofs(events: readonly { eventId: string; streamId: string; sequence: string }[]): DeliveredEventProof[] {
  return events.map((event) => ({ mode: "replay", eventId: event.eventId, streamId: event.streamId, sequence: event.sequence }));
}

describe("durable reconnect replay", () => {
  it("serves a covering wallet snapshot only to its active owning server and retains replay after the boundary", async () => {
    const walletAccount = uuid();
    const walletStream = uuid();
    const walletBinding = uuid();
    await database.pool.execute(
      `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
        version, auth_version, created_at, updated_at)
       VALUES (?, ?, ?, 'Replay Wallet', 'replay wallet', '$argon2id$synthetic', ?, 'seven-edicts-v1', ?,
         'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(walletAccount), `${walletAccount}@example.test`, `${walletAccount}@example.test`, now, now, now, now],
    );
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 800, 4, ?, ?)",
      [uuidToBuffer(walletAccount), now, now],
    );
    await database.pool.execute(
      "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
      [uuidToBuffer(walletStream), uuidToBuffer(walletAccount), now, now],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(walletBinding), uuidToBuffer(serverOne), uuidToBuffer(walletAccount), uuidToBuffer(walletAccount),
        `actor:${walletBinding}`, now],
    );
    const keys = { async getChannelKeys() {
      return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x62) } };
    } };
    for (let index = 0; index < 2; index += 1) {
      await withTransaction(database.pool, (connection) => appendEvent(connection, {
        streamId: walletStream,
        eventType: "bridge.observation.accepted.v1",
        payload: { version: 1, actionType: "bridge.observation.v1", bindingId: walletBinding,
          characterId: walletAccount, observationKind: "presence" },
        correlationId: uuid(),
      }, { clock: { now: () => new Date(now.getTime() + index * 1_000) },
        random: { bytes: (length) => Buffer.alloc(length, 0x63), uuidV7: uuid }, channelKeys: keys }));
    }
    const repository = new MySqlSnapshotRepository(database.pool, keys);
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      replay: new MySqlSnapshotReplay(database.pool),
      verifier: new SnapshotMacVerifier(keys),
      clock: { now: () => new Date() },
      random: { uuidV7: uuid },
    });

    await expect(provider.recover({ serverId: serverTwo, streamId: walletStream, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_denied" });
    const offered = await provider.recover({ serverId: serverOne, streamId: walletStream, expectedSequence: "1" });
    expect(offered).toMatchObject({
      deliveredThroughSequence: "2",
      snapshot: {
        throughSequence: "2",
        aggregateVersion: "2",
        payload: {
          snapshotType: "economy.wallet.snapshot.v1",
          characterId: walletAccount,
          balanceMinor: "800",
          walletVersion: "4",
          streamSequence: "2",
        },
      },
    });
    await withTransaction(database.pool, (connection) => appendEvent(connection, {
      streamId: walletStream,
      eventType: "bridge.observation.accepted.v1",
      payload: { version: 1, actionType: "bridge.observation.v1", bindingId: walletBinding,
        characterId: walletAccount, observationKind: "presence" },
      correlationId: uuid(),
    }, { clock: { now: () => new Date(now.getTime() + 3_000) },
      random: { bytes: (length) => Buffer.alloc(length, 0x64), uuidV7: uuid }, channelKeys: keys }));
    expect((await new MySqlSnapshotReplay(database.pool).loadAfterSnapshot({
      serverId: serverOne, streamId: walletStream, afterSequence: "2", limit: 100,
    })).map((item) => item.sequence)).toEqual(["3"]);
    const [retained] = await database.pool.execute<RowDataPacket[]>(
      "SELECT sequence_number FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number",
      [uuidToBuffer(walletStream)],
    );
    expect(retained.map((row) => String(row.sequence_number))).toEqual(["1", "2", "3"]);

    await database.pool.execute(
      "DELETE FROM bridge_snapshot_recoveries WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverOne), uuidToBuffer(walletStream)],
    );
    const refreshed = await provider.recover({ serverId: serverOne, streamId: walletStream, expectedSequence: "3" });
    expect(refreshed).toMatchObject({
      deliveredThroughSequence: "3",
      snapshot: { throughSequence: "3", aggregateVersion: "3", payload: { streamSequence: "3" } },
    });

    await database.pool.execute("UPDATE game_connections SET expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE id = ?", [uuidToBuffer(walletBinding)]);
    await expect(provider.recover({ serverId: serverOne, streamId: walletStream, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_denied" });
  });

  it("rejects a first acknowledgement that would leap from durable cursor zero to sequence ten", async () => {
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));
    await expect(acknowledgements.acknowledge({
      serverId: serverOne,
      streamId,
      sequence: "10",
      deliveredFrom: "10",
      deliveredThrough: "10",
      updatedAt: now,
    })).rejects.toMatchObject({ code: "acknowledgement_invalid" });
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverOne), uuidToBuffer(streamId)],
    );
    expect(rows).toEqual([]);
  });

  it("persists exact credential bindings and cannot move a credential when server metadata changes", async () => {
    const credentials = new BridgeChannelCredentialService({
      repository: new MySqlChannelCredentialRepository(database.pool),
      servers: new MySqlSkyMpServerMetadataProvider(database.pool),
      clock: { now: () => now },
      random: { bytes: (length) => Buffer.alloc(length, 0x77), uuidV7: uuid },
    });
    const issued = await credentials.issue({
      server: {
        id: serverTwo,
        environment: "test",
        publicName: "Task Seven Two",
        capabilities: ["events"],
        keyVersion: "request-v1",
        requestDigest: Buffer.alloc(32),
        requestTimestamp: now,
        nonceDigest: Buffer.alloc(32),
        nonceExpiresAt: new Date(now.getTime() + 60_000),
      },
    });
    const [stored] = await database.pool.execute<RowDataPacket[]>(
      "SELECT environment, scopes, HEX(credential_digest) AS digest, revoked_at FROM bridge_channel_credentials WHERE server_id = ?",
      [uuidToBuffer(serverTwo)],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ environment: "test", revoked_at: null });
    const storedScopes = typeof stored[0]?.scopes === "string" ? JSON.parse(stored[0].scopes) : stored[0]?.scopes;
    expect(storedScopes).toEqual({ version: 1, allowed: ["events:read", "events:ack"] });
    expect(String(stored[0]?.digest)).toMatch(/^[A-F0-9]{64}$/u);
    await expect(database.pool.execute(
      `UPDATE bridge_channel_credentials SET scopes = '{"version":1,"allowed":["events:ack","events:read"]}' WHERE server_id = ?`,
      [uuidToBuffer(serverTwo)],
    )).rejects.toThrow();

    await database.pool.execute("UPDATE skymp_servers SET environment = 'production' WHERE id = ?", [uuidToBuffer(serverTwo)]);
    await expect(credentials.consume({
      credential: issued.credential,
      serverId: serverTwo,
      environment: "production",
    })).rejects.toMatchObject({ code: "channel_denied" });
    const [notBurned] = await database.pool.execute<RowDataPacket[]>(
      "SELECT revoked_at FROM bridge_channel_credentials WHERE server_id = ?",
      [uuidToBuffer(serverTwo)],
    );
    expect(notBurned[0]?.revoked_at).toBeNull();
    await database.pool.execute("UPDATE skymp_servers SET environment = 'test' WHERE id = ?", [uuidToBuffer(serverTwo)]);
    await expect(credentials.consume({
      credential: issued.credential,
      serverId: serverTwo,
      environment: "test",
    })).resolves.toMatchObject({ environment: "test", scopes: ["events:read", "events:ack"] });
  });

  it("admits exactly one concurrent durable reservation, refunds it, and commits one later acceptance", async () => {
    const credentials = new BridgeChannelCredentialService({
      repository: new MySqlChannelCredentialRepository(database.pool),
      servers: new MySqlSkyMpServerMetadataProvider(database.pool),
      clock: { now: () => now },
      random: { bytes: (length) => Buffer.alloc(length, 0x78), uuidV7: uuid },
    });
    const issued = await credentials.issue({
      server: { id: serverOne, environment: "test", capabilities: ["events"] } as never,
    });
    const attempts = await Promise.allSettled([
      credentials.reserve({ credential: issued.credential, serverId: serverOne, environment: "test" }),
      credentials.reserve({ credential: issued.credential, serverId: serverOne, environment: "test" }),
    ]);
    const admitted = attempts.filter((attempt): attempt is PromiseFulfilledResult<Awaited<ReturnType<typeof credentials.reserve>>> =>
      attempt.status === "fulfilled");
    expect(admitted).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    const [reservedRow] = await database.pool.execute<RowDataPacket[]>(
      "SELECT revoked_at, reservation_token, reservation_expires_at FROM bridge_channel_credentials WHERE credential_digest = UNHEX(?)",
      [createHash("sha256").update("veloria:bridge-channel:v1\0").update(issued.credential).digest("hex")],
    );
    expect(reservedRow[0]?.revoked_at).toBeNull();
    expect(reservedRow[0]?.reservation_token).toBeInstanceOf(Buffer);
    expect(reservedRow[0]?.reservation_expires_at).toBeInstanceOf(Date);

    await admitted[0]!.value.release();
    const retried = await credentials.reserve({ credential: issued.credential, serverId: serverOne, environment: "test" });
    await retried.commit();
    const [committedRow] = await database.pool.execute<RowDataPacket[]>(
      "SELECT revoked_at, reservation_token, reservation_expires_at FROM bridge_channel_credentials WHERE credential_digest = UNHEX(?)",
      [createHash("sha256").update("veloria:bridge-channel:v1\0").update(issued.credential).digest("hex")],
    );
    expect(committedRow[0]?.revoked_at).toBeInstanceOf(Date);
    expect(committedRow[0]?.reservation_token).toBeNull();
    expect(committedRow[0]?.reservation_expires_at).toBeNull();
    await expect(credentials.reserve({ credential: issued.credential, serverId: serverOne, environment: "test" }))
      .rejects.toMatchObject({ code: "channel_denied" });
  });

  it("settles pending replay rows and the authenticated server cursor atomically while preserving independent replay", async () => {
    const fixture = await createAcknowledgementFixture(2, true);
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));

    await expect(acknowledgements.acknowledge({
      serverId: serverOne,
      streamId: fixture.streamId,
      sequence: "2",
      deliveredFrom: "1",
      deliveredThrough: "2",
      deliveredEvents: replayProofs(fixture.events),
      updatedAt: now,
    })).resolves.toBe("2");

    const [rows] = await database.pool.execute<RowDataPacket[]>(
      `SELECT sequence_number, delivery_state FROM outbox_events
       WHERE stream_id = ? ORDER BY sequence_number`,
      [uuidToBuffer(fixture.streamId)],
    );
    expect(rows).toEqual([
      expect.objectContaining({ sequence_number: "1", delivery_state: "delivered" }),
      expect.objectContaining({ sequence_number: "2", delivery_state: "delivered" }),
    ]);
    expect((await new ReplayService(new MySqlReplayRepository(database.pool)).loadPage({
      serverId: serverTwo, streamId: fixture.streamId, expectedSequence: "1", limit: 100,
    })).map((event) => event.sequence)).toEqual(["1", "2"]);
  });

  it("requires the exact live claim fence and rejects a replay proof after the row is claimed", async () => {
    const fixture = await createAcknowledgementFixture(2);
    const leaseOwner = uuid();
    const leaseToken = uuid();
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_state = 'leased', delivery_lease_owner = ?, delivery_lease_token = ?,
         delivery_lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), delivery_attempts = 1
       WHERE id = ?`,
      [uuidToBuffer(leaseOwner), uuidToBuffer(leaseToken), uuidToBuffer(fixture.events[0]!.eventId)],
    );
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));

    await expect(acknowledgements.acknowledge({
      serverId: serverOne, streamId: fixture.streamId, sequence: "1",
      deliveredFrom: "1", deliveredThrough: "1", deliveredEvents: [replayProofs(fixture.events)[0]!], updatedAt: now,
    })).rejects.toMatchObject({ code: "acknowledgement_invalid" });
    await expect(acknowledgements.acknowledge({
      serverId: serverOne, streamId: fixture.streamId, sequence: "1",
      deliveredFrom: "1", deliveredThrough: "1", deliveredEvents: [{
        mode: "claimed", eventId: fixture.events[0]!.eventId, streamId: fixture.streamId, sequence: "1",
        leaseOwner, leaseToken, deliveryAttempts: 1,
      }], updatedAt: now,
    })).resolves.toBe("1");
  });

  it("keeps the durable cursor monotonic under real concurrent acknowledgements", async () => {
    const fixture = await createAcknowledgementFixture(3);
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));

    const results = await Promise.all([
      acknowledgements.acknowledge({
        serverId: serverOne, streamId: fixture.streamId, sequence: "2",
        deliveredFrom: "1", deliveredThrough: "3", deliveredEvents: replayProofs(fixture.events.slice(0, 2)),
        updatedAt: now,
      }),
      acknowledgements.acknowledge({
        serverId: serverOne, streamId: fixture.streamId, sequence: "3",
        deliveredFrom: "1", deliveredThrough: "3", deliveredEvents: replayProofs(fixture.events),
        updatedAt: new Date(now.getTime() + 1_000),
      }),
    ]);

    expect(results).toEqual(expect.arrayContaining(["3"]));
    expect(results.every((value) => BigInt(value) >= 2n && BigInt(value) <= 3n)).toBe(true);
    const [cursors] = await database.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverOne), uuidToBuffer(fixture.streamId)],
    );
    expect(cursors).toEqual([expect.objectContaining({ acknowledged_sequence: "3" })]);
    const [events] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number",
      [uuidToBuffer(fixture.streamId)],
    );
    expect(events.map((row) => row.delivery_state)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it.each(["inactive_binding", "quarantine", "snapshot_recovery"] as const)(
    "rejects acknowledgement while the real MariaDB stream is blocked by %s",
    async (blocker) => {
      const fixture = await createAcknowledgementFixture(1);
      if (blocker === "inactive_binding") {
        await database.pool.execute(
          `UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6)
           WHERE server_id = ? AND character_id = ?`,
          [uuidToBuffer(serverOne), uuidToBuffer(fixture.accountId)],
        );
      } else if (blocker === "quarantine") {
        await database.pool.execute(
          `UPDATE outbox_events SET delivery_state = 'quarantined', delivery_attempts = 5,
             quarantined_at = UTC_TIMESTAMP(6) WHERE id = ?`,
          [uuidToBuffer(fixture.events[0]!.eventId)],
        );
        await database.pool.execute(
          `INSERT INTO bridge_stream_recovery (
             stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
             quarantined_at, updated_at
           ) VALUES (?, ?, 1, 5, 'quarantined', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
          [uuidToBuffer(fixture.streamId), uuidToBuffer(fixture.events[0]!.eventId)],
        );
      } else {
        const snapshotId = uuid();
        await database.pool.execute(
          `INSERT INTO bridge_snapshots (
             id, stream_id, snapshot_version, schema_version, through_sequence, aggregate_version,
             payload, payload_digest, snapshot_mac, created_at
           ) VALUES (?, ?, 1, 1, 1, 1, '{"version":1}', ?, ?, UTC_TIMESTAMP(6))`,
          [uuidToBuffer(snapshotId), uuidToBuffer(fixture.streamId), Buffer.alloc(32, 0x71), Buffer.alloc(32, 0x72)],
        );
        await database.pool.execute(
          `INSERT INTO bridge_snapshot_recoveries (
             id, server_id, stream_id, snapshot_id, snapshot_through_sequence,
             delivered_through_sequence, acknowledged_sequence, created_at, updated_at, expires_at
           ) VALUES (?, ?, ?, ?, 1, 1, 0, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6),
             DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE))`,
          [uuidToBuffer(uuid()), uuidToBuffer(serverOne), uuidToBuffer(fixture.streamId), uuidToBuffer(snapshotId)],
        );
      }
      const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));

      await expect(acknowledgements.acknowledge({
        serverId: serverOne, streamId: fixture.streamId, sequence: "1",
        deliveredFrom: "1", deliveredThrough: "1", deliveredEvents: replayProofs(fixture.events), updatedAt: now,
      })).rejects.toMatchObject({ code: "acknowledgement_invalid" });

      const [cursors] = await database.pool.execute<RowDataPacket[]>(
        "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
        [uuidToBuffer(serverOne), uuidToBuffer(fixture.streamId)],
      );
      expect(cursors).toEqual([]);
      await database.pool.execute(
        `UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6)
         WHERE server_id = ? AND character_id = ? AND state = 'active'`,
        [uuidToBuffer(serverOne), uuidToBuffer(fixture.accountId)],
      );
    },
  );

  it("classifies seeded MariaDB backlog rows across bounded readiness scopes", async () => {
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_state = 'delivered', delivery_lease_owner = NULL,
         delivery_lease_token = NULL, delivery_lease_expires_at = NULL
       WHERE delivery_state IN ('pending', 'leased')`,
    );
    const ready = await createAcknowledgementFixture(1);
    const retry = await createAcknowledgementFixture(1);
    const expired = await createAcknowledgementFixture(1);
    const inactive = await createAcknowledgementFixture(1);
    const quarantine = await createAcknowledgementFixture(1);
    const snapshot = await createAcknowledgementFixture(1);
    const seeds = [ready, retry, expired, inactive, quarantine, snapshot];
    for (let index = 0; index < seeds.length; index += 1) {
      await database.pool.execute(
        `UPDATE outbox_events SET created_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL ? SECOND),
           available_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)
         WHERE id = ?`,
        [60 - index * 10, uuidToBuffer(seeds[index]!.events[0]!.eventId)],
      );
    }
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_attempts = 2,
         available_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE) WHERE id = ?`,
      [uuidToBuffer(retry.events[0]!.eventId)],
    );
    await database.pool.execute(
      "UPDATE game_connections SET expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE character_id = ?",
      [uuidToBuffer(expired.accountId)],
    );
    await database.pool.execute(
      `UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6) WHERE character_id = ?`,
      [uuidToBuffer(inactive.accountId)],
    );
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_state = 'quarantined', delivery_attempts = 5,
         quarantined_at = UTC_TIMESTAMP(6) WHERE id = ?`,
      [uuidToBuffer(quarantine.events[0]!.eventId)],
    );
    await database.pool.execute(
      `INSERT INTO bridge_stream_recovery (
         stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
         quarantined_at, updated_at
       ) VALUES (?, ?, 1, 5, 'quarantined', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
      [uuidToBuffer(quarantine.streamId), uuidToBuffer(quarantine.events[0]!.eventId)],
    );
    const snapshotId = uuid();
    await database.pool.execute(
      `INSERT INTO bridge_snapshots (
         id, stream_id, snapshot_version, schema_version, through_sequence, aggregate_version,
         payload, payload_digest, snapshot_mac, created_at
       ) VALUES (?, ?, 1, 1, 1, 1, '{"version":1}', ?, ?, UTC_TIMESTAMP(6))`,
      [uuidToBuffer(snapshotId), uuidToBuffer(snapshot.streamId), Buffer.alloc(32, 0x73), Buffer.alloc(32, 0x74)],
    );
    await database.pool.execute(
      `INSERT INTO bridge_snapshot_recoveries (
         id, server_id, stream_id, snapshot_id, snapshot_through_sequence,
         delivered_through_sequence, acknowledged_sequence, created_at, updated_at, expires_at
       ) VALUES (?, ?, ?, ?, 1, 1, 0, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6),
         DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE))`,
      [uuidToBuffer(uuid()), uuidToBuffer(serverOne), uuidToBuffer(snapshot.streamId), uuidToBuffer(snapshotId)],
    );
    const observations: Array<{ name: BridgeMetricName; value: number; labels?: BridgeMetricLabels }> = [];
    const worker = new BridgeHealthProbeWorker({
      redis: { async ping() { return true; } },
      pool: database.pool,
      telemetry: { observe: (name, value, labels) => { observations.push({ name, value, labels }); } },
      environment: "test",
      intervalMs: 1_000,
    });

    await worker.probeOnce();

    await database.pool.execute(
      `UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6)
       WHERE character_id IN (?, ?, ?, ?, ?, ?) AND state = 'active'`,
      seeds.map((fixture) => uuidToBuffer(fixture.accountId)),
    );

    const depths = Object.fromEntries(observations
      .filter(({ name }) => name === "outbox_depth")
      .map(({ value, labels }) => [labels?.outboxScope, value]));
    const ages = Object.fromEntries(observations
      .filter(({ name }) => name === "outbox_age_seconds")
      .map(({ value, labels }) => [labels?.outboxScope, value]));
    expect(depths).toEqual({ total: 5, active_binding_ready: 1, retry_scheduled: 1 });
    expect(ages.total).toBeGreaterThanOrEqual(59);
    expect(ages.total).toBeLessThan(65);
    expect(ages.active_binding_ready).toBeGreaterThanOrEqual(59);
    expect(ages.active_binding_ready).toBeLessThan(65);
    expect(ages.retry_scheduled).toBeGreaterThanOrEqual(49);
    expect(ages.retry_scheduled).toBeLessThan(55);
  });

  it.each(["after_outbox_settlement", "after_cursor_write"] as const)(
    "rolls back outbox settlement and cursor advancement on an injected %s failure",
    async (faultPoint) => {
      const fixture = await createAcknowledgementFixture(1);
      const repository = new MySqlAcknowledgementRepository(database.pool, { fault: async (point) => {
        if (point === faultPoint) throw new Error(`injected:${point}`);
      } });

      await expect(new AcknowledgementService(repository).acknowledge({
        serverId: serverOne, streamId: fixture.streamId, sequence: "1",
        deliveredFrom: "1", deliveredThrough: "1", deliveredEvents: replayProofs(fixture.events), updatedAt: now,
      })).rejects.toThrow(`injected:${faultPoint}`);
      const [events] = await database.pool.execute<RowDataPacket[]>(
        "SELECT delivery_state FROM outbox_events WHERE id = ?",
        [uuidToBuffer(fixture.events[0]!.eventId)],
      );
      const [cursors] = await database.pool.execute<RowDataPacket[]>(
        "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
        [uuidToBuffer(serverOne), uuidToBuffer(fixture.streamId)],
      );
      expect(events[0]?.delivery_state).toBe("pending");
      expect(cursors).toEqual([]);
    },
  );

  it("replays from each server's independent durable cursor after disconnect and acknowledgement loss", async () => {
    const replay = new ReplayService(new MySqlReplayRepository(database.pool));
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));
    expect((await replay.loadPage({ serverId: serverOne, streamId, expectedSequence: "1", limit: 100 })).map((item) => item.sequence))
      .toEqual(["1", "2", "3"]);
    await acknowledgements.acknowledge({
      serverId: serverOne, streamId, sequence: "2", deliveredFrom: "1", deliveredThrough: "3",
      deliveredEvents: replayProofs((await replay.loadPage({ serverId: serverOne, streamId, expectedSequence: "1", limit: 100 })).slice(0, 2)),
      updatedAt: now,
    });

    const resumedOne = await replay.resume(serverOne);
    const resumedTwo = await replay.resume(serverTwo);
    expect(resumedOne.find((page) => page.streamId === streamId)?.events.map((item) => item.sequence)).toEqual(["3"]);
    expect(resumedTwo.find((page) => page.streamId === streamId)?.events.map((item) => item.sequence)).toEqual(["1", "2", "3"]);

    await acknowledgements.acknowledge({
      serverId: serverTwo, streamId, sequence: "3", deliveredFrom: "1", deliveredThrough: "3",
      deliveredEvents: replayProofs(await replay.loadPage({ serverId: serverTwo, streamId, expectedSequence: "1", limit: 100 })),
      updatedAt: now,
    });
    expect((await replay.resume(serverTwo)).find((page) => page.streamId === streamId))
      .toEqual({ streamId, expectedSequence: "4", events: [] });
    expect((await replay.resume(serverOne)).find((page) => page.streamId === streamId)?.events.map((item) => item.sequence))
      .toEqual(["3"]);

  });
});
