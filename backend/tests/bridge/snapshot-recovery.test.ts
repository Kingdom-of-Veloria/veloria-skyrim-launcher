import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthoritativeEventV1 } from "../../src/bridge/events/event-contract.js";
import { stableJsonBytes } from "../../src/bridge/protocol/action-result.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  signSnapshotV1,
  SnapshotMacVerifier,
  SnapshotRecoveryError,
  type SnapshotEnvelopeV1,
  type SnapshotRepository,
} from "../../src/bridge/events/snapshot-provider.js";
import { runMigrations } from "../../src/db/migrate.js";
import { uuidToBuffer } from "../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";
import { appendEvent } from "../../src/bridge/events/append-event.js";
import { withTransaction } from "../../src/db/transaction.js";
import { ReplayService, MySqlReplayRepository } from "../../src/bridge/events/replay.js";
import { claimEvents } from "../../src/bridge/events/claim-events.js";
import { MySqlQuarantineRepository } from "../../src/bridge/events/quarantine.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "../../src/bridge/events/acknowledge.js";
import type { RowDataPacket } from "mysql2/promise";
import {
  MySqlEconomyWalletSnapshotMaterializer,
  isEconomyWalletSnapshotV1,
} from "../../src/bridge/events/economy-wallet-snapshot.js";

const serverId = "01989c70-0000-7000-8000-000000000001";
const streamId = "01989c70-0000-7000-8000-000000000101";

function event(sequence: number): AuthoritativeEventV1 {
  return {
    eventId: `01989c70-0000-7000-8000-${String(sequence).padStart(12, "0")}`,
    streamId,
    sequence: String(sequence),
    schemaVersion: 1,
    eventType: "bridge.observation.accepted.v1",
    createdAt: `2026-08-04T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    payload: {
      version: 1,
      actionType: "bridge.observation.v1",
      aggregateVersion: String(sequence),
      bindingId: "01989c70-0000-7000-8000-000000000201",
      characterId: "01989c70-0000-7000-8000-000000000301",
      observationKind: "presence",
    },
    payloadSha256: "a".repeat(64),
    keyVersion: "channel-v1",
    mac: Buffer.alloc(32, sequence).toString("base64url"),
  };
}

function snapshot(throughSequence = "5"): SnapshotEnvelopeV1<{ version: 1; balanceMinor: string }> {
  const payload = { version: 1 as const, balanceMinor: "2500" };
  return {
    schemaVersion: 1,
    streamId,
    throughSequence,
    aggregateVersion: throughSequence,
    payload,
    payloadSha256: createHash("sha256").update(stableJsonBytes(payload)).digest("hex"),
    mac: Buffer.alloc(32, 7).toString("base64url"),
  };
}

class MemorySnapshots implements SnapshotRepository {
  latest: SnapshotEnvelopeV1 | null = snapshot();
  recoveryState: "quarantined" | "closed" | null = null;
  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    return input.serverId === serverId && input.streamId === streamId;
  }
  async loadLatest(): Promise<SnapshotEnvelopeV1 | null> { return this.latest; }
  async getRecoveryState(): Promise<"quarantined" | "closed" | null> { return this.recoveryState; }
}

describe("snapshot recovery", () => {
  it("accepts only the exact canonical economy wallet snapshot payload", () => {
    const valid = {
      version: 1 as const,
      snapshotType: "economy.wallet.snapshot.v1" as const,
      characterId: "01989c70-0000-7000-8000-000000000301",
      balanceMinor: "2500",
      walletVersion: "9",
      streamSequence: "5",
      generatedAt: "2026-08-04T12:00:00.000Z",
    };
    expect(isEconomyWalletSnapshotV1(valid)).toBe(true);
    for (const invalid of [
      { ...valid, balanceMinor: "02500" },
      { ...valid, balanceMinor: "-1" },
      { ...valid, walletVersion: "0" },
      { ...valid, streamSequence: "05" },
      { ...valid, generatedAt: "2026-08-04T12:00:00Z" },
      { ...valid, unexpected: true },
    ]) expect(isEconomyWalletSnapshotV1(invalid)).toBe(false);
  });

  it("cryptographically signs snapshots and rejects a tampered boundary", async () => {
    const keys = { getChannelKeys: async () => ({
      current: { version: "channel-v1", secret: Buffer.alloc(32, 7) },
    }) };
    const signed = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, balanceMinor: "2500" },
    }, keys);
    const verifier = new SnapshotMacVerifier(keys);

    await expect(verifier.verify(signed)).resolves.toBe(true);
    await expect(verifier.verify({ ...signed, throughSequence: "6" })).resolves.toBe(false);
  });

  it("recovers a pruned gap from an authenticated snapshot and only returns events after its boundary", async () => {
    const repository = new MemorySnapshots();
    const requestedAfter: string[] = [];
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: {
        async loadAfterSnapshot(input) {
          requestedAfter.push(input.afterSequence);
          return [event(6), event(7)];
        },
      },
    });

    const recovery = await provider.recover({ serverId, streamId, expectedSequence: "2" });

    expect(recovery.snapshot).toEqual(snapshot());
    expect(recovery.events.map((item) => item.sequence)).toEqual(["6", "7"]);
    expect(requestedAfter).toEqual(["5"]);
  });

  it("rejects a stale snapshot that cannot cover the requested gap", async () => {
    const repository = new MemorySnapshots();
    repository.latest = snapshot("4");
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });

    await expect(provider.recover({ serverId, streamId, expectedSequence: "5" }))
      .rejects.toEqual(expect.objectContaining<Partial<SnapshotRecoveryError>>({ code: "snapshot_stale" }));
  });

  it("rejects a snapshot whose digest or MAC does not authenticate", async () => {
    const repository = new MemorySnapshots();
    repository.latest = { ...snapshot(), payloadSha256: "0".repeat(64) };
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });
    await expect(provider.recover({ serverId, streamId, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_invalid" });

    repository.latest = snapshot();
    const badMac = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => false },
      replay: { loadAfterSnapshot: async () => [] },
    });
    await expect(badMac.recover({ serverId, streamId, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_invalid" });
  });

  it("never recovers a quarantined or permanently closed stream through a snapshot", async () => {
    const repository = new MemorySnapshots();
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });
    for (const recoveryState of ["quarantined", "closed"] as const) {
      repository.recoveryState = recoveryState;
      await expect(provider.recover({ serverId, streamId, expectedSequence: "1" }))
        .rejects.toMatchObject({ code: "snapshot_denied" });
    }
  });
});

describe("MySQL authenticated snapshot recovery", () => {
  let database: TestMariaDb;
  const keys = { getChannelKeys: async () => ({
    current: { version: "channel-v1", secret: Buffer.alloc(32, 7) },
  }) };
  const accountId = "01989c70-0000-7000-8000-000000000301";
  const bindingId = "01989c70-0000-7000-8000-000000000302";
  const snapshotId = "01989c70-0000-7000-8000-000000000303";
  const at = new Date("2026-08-04T12:00:00.000Z");

  beforeAll(async () => {
    database = await startMariaDb();
    await runMigrations(database.pool);
    await database.pool.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', 'Snapshot Test', 'request-v1', '{"version":1,"allowed":["events"]}', ?, ?)`,
      [uuidToBuffer(serverId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
        version, auth_version, created_at, updated_at)
       VALUES (?, 'snapshot@example.test', 'snapshot@example.test', 'Snapshot Test', 'snapshot test',
         '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(accountId), at, at, at, at],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 6, ?, ?)`,
      [uuidToBuffer(streamId), uuidToBuffer(accountId), at, at],
    );
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 2500, 1, ?, ?)",
      [uuidToBuffer(accountId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, 'actor:snapshot', 'active', 1, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(bindingId), uuidToBuffer(serverId), uuidToBuffer(accountId), uuidToBuffer(accountId), at],
    );
  }, 180_000);

  afterAll(async () => { await database?.stop(); });

  it("materializes an exact wallet snapshot from one locked wallet/stream boundary without pruning events", async () => {
    const materializerAccount = "01989c70-0000-7000-8000-000000000311";
    const materializerStream = "01989c70-0000-7000-8000-000000000312";
    const materializerBinding = "01989c70-0000-7000-8000-000000000313";
    await database.pool.execute(
      `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
        version, auth_version, created_at, updated_at)
       VALUES (?, 'wallet-snapshot@example.test', 'wallet-snapshot@example.test', 'Wallet Snapshot', 'wallet snapshot',
         '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(materializerAccount), at, at, at, at],
    );
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 2500, 9, ?, ?)",
      [uuidToBuffer(materializerAccount), at, at],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 6, ?, ?)`,
      [uuidToBuffer(materializerStream), uuidToBuffer(materializerAccount), at, at],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, 'actor:wallet-snapshot', 'active', 1, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(materializerBinding), uuidToBuffer(serverId), uuidToBuffer(materializerAccount),
        uuidToBuffer(materializerAccount), at],
    );
    await database.pool.execute(
      `INSERT INTO outbox_events (id, stream_id, sequence_number, event_type, schema_version, payload,
         payload_digest, event_key_version, event_mac, delivery_state, available_at, correlation_id, created_at)
       VALUES (?, ?, 5, 'bridge.observation.accepted.v1', 1,
         '{"version":1,"actionType":"bridge.observation.v1","aggregateVersion":"5","bindingId":"01989c70-0000-7000-8000-000000000313","characterId":"01989c70-0000-7000-8000-000000000311","observationKind":"presence"}',
         UNHEX(REPEAT('11', 32)), 'channel-v1', UNHEX(REPEAT('22', 32)), 'pending', ?, ?, ?)`,
      [uuidToBuffer("01989c70-0000-7000-8000-000000000314"), uuidToBuffer(materializerStream), at,
        uuidToBuffer("01989c70-0000-7000-8000-000000000315"), at],
    );
    const repository = new MySqlSnapshotRepository(database.pool, keys);
    const materializer = new MySqlEconomyWalletSnapshotMaterializer({
      pool: database.pool,
      repository,
      clock: { now: () => at },
      random: { uuidV7: () => "01989c70-0000-7000-8000-000000000316" },
    });

    const created = await materializer.materialize({ streamId: materializerStream });

    expect(Object.keys(created.payload)).toEqual([
      "version", "snapshotType", "characterId", "balanceMinor", "walletVersion", "streamSequence", "generatedAt",
    ]);
    expect(created).toMatchObject({
      schemaVersion: 1,
      streamId: materializerStream,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: {
        version: 1,
        snapshotType: "economy.wallet.snapshot.v1",
        characterId: materializerAccount,
        balanceMinor: "2500",
        walletVersion: "9",
        streamSequence: "5",
        generatedAt: "2026-08-04T12:00:00.000Z",
      },
    });
    expect(isEconomyWalletSnapshotV1(created.payload)).toBe(true);
    await expect(new SnapshotMacVerifier(keys).verify(created)).resolves.toBe(true);
    const [events] = await database.pool.execute<RowDataPacket[]>(
      "SELECT sequence_number FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number",
      [uuidToBuffer(materializerStream)],
    );
    expect(events.map((row) => String(row.sequence_number))).toEqual(["5"]);

    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: new SnapshotMacVerifier(keys),
      replay: new MySqlSnapshotReplay(database.pool),
      clock: { now: () => at },
      random: { uuidV7: () => "01989c70-0000-7000-8000-000000000398" },
    });
    const generic = await signSnapshotV1({
      schemaVersion: 1,
      streamId: materializerStream,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, observations: 5 },
    }, keys);
    await database.pool.execute(
      `UPDATE bridge_snapshots SET payload = ?, payload_digest = ?, snapshot_mac = ?
       WHERE stream_id = ? AND snapshot_version = 5`,
      [JSON.stringify(generic.payload), Buffer.from(generic.payloadSha256, "hex"),
        Buffer.from(generic.mac, "base64url"), uuidToBuffer(materializerStream)],
    );
    const recovered = await provider.recover({ serverId, streamId: materializerStream, expectedSequence: "1" });
    expect(recovered).toMatchObject({ snapshot: { payload: created.payload } });
    await database.pool.execute(
      "DELETE FROM bridge_snapshot_recoveries WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverId), uuidToBuffer(materializerStream)],
    );

    const wrongCharacter = await signSnapshotV1({
      schemaVersion: 1,
      streamId: materializerStream,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { ...created.payload, characterId: "01989c70-0000-7000-8000-000000000399" },
    }, keys);
    await database.pool.execute(
      `UPDATE bridge_snapshots SET payload = ?, payload_digest = ?, snapshot_mac = ?
       WHERE stream_id = ? AND snapshot_version = 6`,
      [JSON.stringify(wrongCharacter.payload), Buffer.from(wrongCharacter.payloadSha256, "hex"),
        Buffer.from(wrongCharacter.mac, "base64url"), uuidToBuffer(materializerStream)],
    );
    await expect(provider.recover({ serverId, streamId: materializerStream, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_invalid" });
  });

  it("preserves a referenced generic snapshot while concurrent wallet recovery appends one wallet snapshot", async () => {
    const immutableAccount = "01989c70-0000-7000-8000-000000000321";
    const immutableStream = "01989c70-0000-7000-8000-000000000322";
    const immutableBinding = "01989c70-0000-7000-8000-000000000323";
    const genericSnapshotId = "01989c70-0000-7000-8000-000000000324";
    const legacyServerId = "01989c70-0000-7000-8000-000000000325";
    const legacyRecoveryId = "01989c70-0000-7000-8000-000000000326";
    await database.pool.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', 'Immutable Snapshot Reference', 'request-v1',
         '{"version":1,"allowed":["events"]}', ?, ?)`,
      [uuidToBuffer(legacyServerId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
        version, auth_version, created_at, updated_at)
       VALUES (?, 'immutable-snapshot@example.test', 'immutable-snapshot@example.test',
         'Immutable Snapshot', 'immutable snapshot', '$argon2id$synthetic', ?, 'seven-edicts-v1', ?,
         'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(immutableAccount), at, at, at, at],
    );
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 7400, 4, ?, ?)",
      [uuidToBuffer(immutableAccount), at, at],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 6, ?, ?)`,
      [uuidToBuffer(immutableStream), uuidToBuffer(immutableAccount), at, at],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, 'actor:immutable-snapshot', 'active', 1, ?,
         DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(immutableBinding), uuidToBuffer(serverId), uuidToBuffer(immutableAccount),
        uuidToBuffer(immutableAccount), at],
    );
    const repository = new MySqlSnapshotRepository(database.pool, keys);
    const generic = await repository.store({
      id: genericSnapshotId,
      streamId: immutableStream,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, observations: 5 },
      createdAt: at,
    });
    await database.pool.execute(
      `INSERT INTO bridge_snapshot_recoveries (
         id, server_id, stream_id, snapshot_id, snapshot_through_sequence,
         delivered_through_sequence, acknowledged_sequence, created_at, updated_at, expires_at
       ) VALUES (?, ?, ?, ?, 5, 5, 0, ?, ?, ?)`,
      [uuidToBuffer(legacyRecoveryId), uuidToBuffer(legacyServerId), uuidToBuffer(immutableStream),
        uuidToBuffer(genericSnapshotId), at, at, new Date("2026-08-04T12:05:00.000Z")],
    );
    const [genericBefore] = await database.pool.execute<RowDataPacket[]>(
      `SELECT HEX(id) AS id, HEX(stream_id) AS stream_id, CAST(snapshot_version AS CHAR) AS snapshot_version,
         schema_version, CAST(through_sequence AS CHAR) AS through_sequence,
         CAST(aggregate_version AS CHAR) AS aggregate_version, CAST(payload AS CHAR) AS payload,
         HEX(payload_digest) AS payload_digest, HEX(snapshot_mac) AS snapshot_mac,
         DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at
       FROM bridge_snapshots WHERE id = ?`,
      [uuidToBuffer(genericSnapshotId)],
    );
    const [recoveryBefore] = await database.pool.execute<RowDataPacket[]>(
      `SELECT HEX(id) AS id, HEX(server_id) AS server_id, HEX(stream_id) AS stream_id,
         HEX(snapshot_id) AS snapshot_id, CAST(snapshot_through_sequence AS CHAR) AS snapshot_through_sequence,
         CAST(delivered_through_sequence AS CHAR) AS delivered_through_sequence,
         CAST(acknowledged_sequence AS CHAR) AS acknowledged_sequence,
         DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at,
         DATE_FORMAT(updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS updated_at,
         DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at
       FROM bridge_snapshot_recoveries WHERE id = ?`,
      [uuidToBuffer(legacyRecoveryId)],
    );
    const provider = (ids: string[]) => new AuthoritativeSnapshotProvider({
      repository,
      verifier: new SnapshotMacVerifier(keys),
      replay: new MySqlSnapshotReplay(database.pool),
      clock: { now: () => new Date("2026-08-04T12:01:00.000Z") },
      random: { uuidV7: () => {
        const id = ids.shift();
        if (!id) throw new Error("missing_test_uuid");
        return id;
      } },
    });

    const [first, second] = await Promise.all([
      provider([
        "01989c70-0000-7000-8000-000000000327",
        "01989c70-0000-7000-8000-000000000328",
      ]).recover({ serverId, streamId: immutableStream, expectedSequence: "1" }),
      provider([
        "01989c70-0000-7000-8000-000000000329",
        "01989c70-0000-7000-8000-000000000330",
      ]).recover({ serverId, streamId: immutableStream, expectedSequence: "1" }),
    ]);

    expect(first.snapshot).toEqual(second.snapshot);
    expect(first.snapshot.payload).toMatchObject({
      snapshotType: "economy.wallet.snapshot.v1",
      characterId: immutableAccount,
      balanceMinor: "7400",
      walletVersion: "4",
      streamSequence: "5",
    });
    await expect(new SnapshotMacVerifier(keys).verify(first.snapshot)).resolves.toBe(true);
    const [genericAfter] = await database.pool.execute<RowDataPacket[]>(
      `SELECT HEX(id) AS id, HEX(stream_id) AS stream_id, CAST(snapshot_version AS CHAR) AS snapshot_version,
         schema_version, CAST(through_sequence AS CHAR) AS through_sequence,
         CAST(aggregate_version AS CHAR) AS aggregate_version, CAST(payload AS CHAR) AS payload,
         HEX(payload_digest) AS payload_digest, HEX(snapshot_mac) AS snapshot_mac,
         DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at
       FROM bridge_snapshots WHERE id = ?`,
      [uuidToBuffer(genericSnapshotId)],
    );
    const [recoveryAfter] = await database.pool.execute<RowDataPacket[]>(
      `SELECT HEX(id) AS id, HEX(server_id) AS server_id, HEX(stream_id) AS stream_id,
         HEX(snapshot_id) AS snapshot_id, CAST(snapshot_through_sequence AS CHAR) AS snapshot_through_sequence,
         CAST(delivered_through_sequence AS CHAR) AS delivered_through_sequence,
         CAST(acknowledged_sequence AS CHAR) AS acknowledged_sequence,
         DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS created_at,
         DATE_FORMAT(updated_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS updated_at,
         DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at
       FROM bridge_snapshot_recoveries WHERE id = ?`,
      [uuidToBuffer(legacyRecoveryId)],
    );
    expect(genericAfter).toEqual(genericBefore);
    expect(recoveryAfter).toEqual(recoveryBefore);
    const [snapshots] = await database.pool.execute<RowDataPacket[]>(
      `SELECT HEX(id) AS id, CAST(snapshot_version AS CHAR) AS snapshot_version,
         CAST(payload AS CHAR) AS payload, HEX(payload_digest) AS payload_digest, HEX(snapshot_mac) AS snapshot_mac
       FROM bridge_snapshots WHERE stream_id = ? ORDER BY snapshot_version`,
      [uuidToBuffer(immutableStream)],
    );
    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((row) => String(row.snapshot_version))).toEqual(["5", "6"]);
    expect(snapshots[0]).toMatchObject({
      id: genericSnapshotId.replaceAll("-", "").toUpperCase(),
      payload: JSON.stringify(generic.payload),
      payload_digest: generic.payloadSha256.toUpperCase(),
      snapshot_mac: Buffer.from(generic.mac, "base64url").toString("hex").toUpperCase(),
    });
    const walletRows = snapshots.filter((row) => row.id !== genericSnapshotId.replaceAll("-", "").toUpperCase());
    expect(walletRows).toHaveLength(1);
    expect(JSON.parse(String(walletRows[0]!.payload))).toEqual(first.snapshot.payload);
    expect(String(walletRows[0]!.payload_digest).toLowerCase()).toBe(first.snapshot.payloadSha256);
    expect(Buffer.from(first.snapshot.mac, "base64url").toString("hex")).toBe(
      String(walletRows[0]!.snapshot_mac).toLowerCase(),
    );
  });

  it("durably acknowledges a snapshot boundary and continues over multiple pages after reconnect", async () => {
    const repository = new MySqlSnapshotRepository(database.pool, keys);
    await repository.store({
      id: snapshotId,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: {
        version: 1,
        snapshotType: "economy.wallet.snapshot.v1",
        characterId: accountId,
        balanceMinor: "2500",
        walletVersion: "1",
        streamSequence: "5",
        generatedAt: at.toISOString(),
      },
      createdAt: at,
    });
    let eventCounter = 400;
    for (let index = 0; index < 150; index += 1) {
      await withTransaction(database.pool, async (connection) => await appendEvent(connection, {
        streamId,
        eventType: "bridge.observation.accepted.v1",
        correlationId: `01989c70-0000-7000-8000-${String(eventCounter++).padStart(12, "0")}`,
        payload: {
          version: 1,
          actionType: "bridge.observation.v1",
          bindingId,
          characterId: accountId,
          observationKind: "presence",
        },
      }, {
        clock: { now: () => new Date(at.getTime() + index * 1_000) },
        random: { bytes: (length) => Buffer.alloc(length, 0x41),
          uuidV7: () => `01989c70-0000-7000-8000-${String(eventCounter++).padStart(12, "0")}` },
        channelKeys: keys,
      }));
    }
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: new SnapshotMacVerifier(keys),
      replay: new MySqlSnapshotReplay(database.pool),
      clock: { now: () => new Date("2026-08-04T12:10:00.000Z") },
      random: { uuidV7: () => "01989c70-0000-7000-8000-000000000399" },
    });
    expect((provider as unknown as { acknowledge?: unknown }).acknowledge).toBeTypeOf("function");
    expect((provider as unknown as { continueRecovery?: unknown }).continueRecovery).toBeTypeOf("function");

    const first = await provider.recover({ serverId, streamId, expectedSequence: "2" });
    expect(first).toMatchObject({
      snapshot: {
        streamId,
        throughSequence: "5",
        aggregateVersion: "5",
        payload: {
          version: 1,
          snapshotType: "economy.wallet.snapshot.v1",
          characterId: accountId,
          balanceMinor: "2500",
          walletVersion: "1",
          streamSequence: "5",
        },
      },
      events: [],
      deliveredThroughSequence: "5",
    });
    const recoveryId = (first as unknown as { recoveryId: string }).recoveryId;
    await (provider as unknown as { acknowledge(input: object): Promise<string> }).acknowledge({
      serverId, streamId, recoveryId, throughSequence: "5",
      acknowledgedAt: new Date("2026-08-04T12:10:01.000Z"),
    });
    await expect(new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool)).acknowledge({
      serverId,
      streamId,
      sequence: "155",
      deliveredFrom: "6",
      deliveredThrough: "155",
      updatedAt: new Date("2026-08-04T12:10:01.500Z"),
    })).rejects.toMatchObject({ code: "acknowledgement_invalid" });

    const pageOne = await (provider as unknown as { continueRecovery(input: object): Promise<{
      events: AuthoritativeEventV1[]; deliveredThroughSequence: string;
    } | null> }).continueRecovery({ serverId, streamId, expectedSequence: "6", limit: 100 });
    expect(pageOne?.events).toHaveLength(100);
    expect(pageOne?.events[0]?.sequence).toBe("6");
    expect(pageOne?.deliveredThroughSequence).toBe("105");
    await expect((provider as unknown as { acknowledge(input: object): Promise<string> }).acknowledge({
      serverId, streamId, recoveryId, throughSequence: "100",
      acknowledgedAt: new Date("2026-08-04T12:10:01.750Z"),
    })).rejects.toMatchObject({ code: "snapshot_invalid" });
    await (provider as unknown as { acknowledge(input: object): Promise<string> }).acknowledge({
      serverId, streamId, recoveryId, throughSequence: "105",
      acknowledgedAt: new Date("2026-08-04T12:10:02.000Z"),
    });

    const reconnected = new AuthoritativeSnapshotProvider({
      repository: new MySqlSnapshotRepository(database.pool, keys),
      verifier: new SnapshotMacVerifier(keys),
      replay: new MySqlSnapshotReplay(database.pool),
      clock: { now: () => new Date("2026-08-04T12:10:03.000Z") },
      random: { uuidV7: () => "01989c70-0000-7000-8000-000000000398" },
    });
    const pageTwo = await (reconnected as unknown as { continueRecovery(input: object): Promise<{
      events: AuthoritativeEventV1[]; deliveredThroughSequence: string;
    } | null> }).continueRecovery({ serverId, streamId, expectedSequence: "106", limit: 100 });
    expect(pageTwo?.events).toHaveLength(50);
    expect(pageTwo?.events[0]?.sequence).toBe("106");
    expect(pageTwo?.events.at(-1)?.sequence).toBe("155");
    await (reconnected as unknown as { acknowledge(input: object): Promise<string> }).acknowledge({
      serverId, streamId, recoveryId, throughSequence: "155",
      acknowledgedAt: new Date("2026-08-04T12:10:04.000Z"),
    });

    await expect(new ReplayService(new MySqlReplayRepository(database.pool)).loadPage({
      serverId, streamId, expectedSequence: "156", limit: 100,
    })).resolves.toEqual([]);

    await database.pool.execute(
      `UPDATE event_consumer_cursors SET acknowledged_sequence = 5, updated_at = ?
       WHERE server_id = ? AND stream_id = ?`,
      [new Date("2026-08-04T12:00:00.000Z"), uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    await database.pool.execute(
      `INSERT INTO bridge_snapshot_recoveries (
         id, server_id, stream_id, snapshot_id, snapshot_through_sequence,
         delivered_through_sequence, acknowledged_sequence, created_at, updated_at, expires_at
       ) VALUES (?, ?, ?, ?, 5, 5, 5, ?, ?, ?)`,
      [uuidToBuffer("01989c70-0000-7000-8000-000000000396"), uuidToBuffer(serverId),
        uuidToBuffer(streamId), uuidToBuffer(snapshotId), at, at, new Date("2026-08-04T12:01:00.000Z")],
    );
    const recoveryConnection = await database.pool.getConnection();
    try {
      await recoveryConnection.beginTransaction();
      await recoveryConnection.execute("SELECT id FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(serverId)]);
      await recoveryConnection.execute(
        "SELECT id FROM game_connections WHERE id = ? AND server_id = ? FOR UPDATE",
        [uuidToBuffer(bindingId), uuidToBuffer(serverId)],
      );
      const ordinaryAck = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool)).acknowledge({
        serverId,
        streamId,
        sequence: "6",
        deliveredFrom: "6",
        deliveredThrough: "6",
        deliveredEvents: [{
          mode: "replay",
          eventId: pageOne!.events[0]!.eventId,
          streamId,
          sequence: "6",
        }],
        updatedAt: new Date("2026-08-04T12:10:05.000Z"),
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      await expect(recoveryConnection.execute(
        "SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE",
        [uuidToBuffer(streamId)],
      )).resolves.toBeDefined();
      await recoveryConnection.commit();
      await expect(ordinaryAck).resolves.toBe("6");
    } finally {
      await recoveryConnection.rollback().catch(() => {});
      recoveryConnection.release();
    }
    const [expiredRows] = await database.pool.execute<RowDataPacket[]>(
      "SELECT id FROM bridge_snapshot_recoveries WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    expect(expiredRows).toEqual([]);

    await database.pool.execute(
      "DELETE FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_state = 'delivered', available_at = UTC_TIMESTAMP(6),
         delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
       WHERE stream_id = ? AND sequence_number < 6`,
      [uuidToBuffer(streamId)],
    );
    await database.pool.execute(
      `UPDATE outbox_events SET delivery_state = 'pending', available_at = UTC_TIMESTAMP(6), delivery_attempts = 4,
         delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
       WHERE stream_id = ? AND sequence_number = 6`,
      [uuidToBuffer(streamId)],
    );
    await database.pool.execute(
      `UPDATE game_connections SET state = 'closed', closed_at = UTC_TIMESTAMP(6)
       WHERE server_id = ? AND character_id <> ? AND state = 'active'`,
      [uuidToBuffer(serverId), uuidToBuffer(accountId)],
    );
    const leaseOwner = "01989c70-0000-7000-8000-000000000397";
    const [claim] = await withTransaction(database.pool, async (connection) => await claimEvents(connection, {
      leaseOwner, leaseDurationSeconds: 30, limit: 1, maximumAttempts: 5, consumerServerId: serverId,
    }));
    expect(claim?.event.sequence).toBe("6");
    const actionConnection = await database.pool.getConnection();
    let racedOffer: Awaited<ReturnType<typeof provider.recover>>;
    try {
      await actionConnection.beginTransaction();
      await actionConnection.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [uuidToBuffer(accountId)]);
      await actionConnection.execute("SELECT id FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(serverId)]);
      await actionConnection.execute(
        "SELECT id FROM game_connections WHERE id = ? AND server_id = ? FOR UPDATE",
        [uuidToBuffer(bindingId), uuidToBuffer(serverId)],
      );
      const offerPromise = provider.recover({ serverId, streamId, expectedSequence: "2" });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      await expect(actionConnection.execute(
        "SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE",
        [uuidToBuffer(streamId)],
      )).resolves.toBeDefined();
      await actionConnection.commit();
      racedOffer = await offerPromise;
    } finally {
      await actionConnection.rollback().catch(() => {});
      actionConnection.release();
    }
    await database.pool.execute(
      `UPDATE bridge_snapshot_recoveries SET expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE)
       WHERE server_id = ? AND stream_id = ?`,
      [uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    await new MySqlQuarantineRepository(database.pool).quarantine({
      streamId,
      eventId: claim!.event.eventId,
      leaseOwner,
      leaseToken: claim!.leaseToken,
      deliveryAttempts: 5,
      failedAt: new Date("2026-08-04T12:10:05.000Z"),
    });

    await expect((provider as unknown as { acknowledge(input: object): Promise<string> }).acknowledge({
      serverId, streamId,
      recoveryId: (racedOffer as unknown as { recoveryId: string }).recoveryId,
      throughSequence: "5",
      acknowledgedAt: new Date("2026-08-04T12:10:06.000Z"),
    })).rejects.toMatchObject({ code: "snapshot_denied" });
    const [cursors] = await database.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    expect(cursors).toEqual([]);
  });
});
