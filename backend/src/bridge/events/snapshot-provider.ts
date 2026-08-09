import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { withTransaction } from "../../db/transaction.js";
import { acknowledgeEventSequence } from "../repositories/events.js";
import { stableJsonBytes } from "../protocol/action-result.js";
import type { ChannelKeyProvider } from "./event-mac.js";
import { authoritativeEventFromRow, MySqlReplayRepository } from "./replay.js";
import type { AuthoritativeEvent } from "./event-contract.js";
import { isAuthoritativeEvent } from "./event-contract.js";
import { createEconomyWalletSnapshotV1, isEconomyWalletSnapshotV1 } from "./economy-wallet-snapshot.js";
import { isCharacterStateSnapshotV1, isInventorySnapshotV1 } from "./inventory-snapshot.js";

const sequencePattern = /^(0|[1-9][0-9]{0,19})$/u;
const maxUint64 = 18_446_744_073_709_551_615n;

export interface SnapshotEnvelopeV1<T = unknown> {
  schemaVersion: 1;
  streamId: string;
  throughSequence: string;
  aggregateVersion: string;
  payload: T;
  payloadSha256: string;
  mac: string;
}

export interface SnapshotRepository {
  canConsume(input: { serverId: string; streamId: string }): Promise<boolean>;
  getRecoveryState?(streamId: string): Promise<"quarantined" | "closed" | null>;
  loadLatest(input: { streamId: string }): Promise<SnapshotEnvelopeV1 | null>;
  beginRecovery?(input: DurableRecoveryStart, materializer?: SnapshotRecoveryMaterializer): Promise<SnapshotRecoveryPage>;
  continueRecovery?(input: DurableRecoveryContinue): Promise<SnapshotRecoveryPage | null>;
  acknowledgeRecovery?(input: DurableRecoveryAcknowledgement): Promise<string>;
  store?<T>(input: {
    id: string;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    createdAt: Date;
  }, connection?: PoolConnection): Promise<SnapshotEnvelopeV1<T>>;
}

export interface SnapshotRecoveryPage {
  snapshot?: SnapshotEnvelopeV1;
  events: AuthoritativeEvent[];
  recoveryId: string;
  deliveredThroughSequence: string;
  requiresAcknowledgement: true;
}

interface DurableRecoveryStart {
  serverId: string;
  streamId: string;
  expectedSequence: string;
  limit: number;
  recoveryId: string;
  snapshotId: string;
  now: Date;
}

interface DurableRecoveryContinue {
  serverId: string;
  streamId: string;
  expectedSequence: string;
  limit: number;
  now: Date;
}

interface DurableRecoveryAcknowledgement {
  serverId: string;
  streamId: string;
  recoveryId: string;
  throughSequence: string;
  acknowledgedAt: Date;
}

export interface SnapshotProvider {
  recover(input: { serverId: string; streamId: string; expectedSequence: string; limit?: number }): Promise<{
    snapshot: SnapshotEnvelopeV1;
    events: AuthoritativeEvent[];
  } | SnapshotRecoveryPage>;
  continueRecovery?(input: {
    serverId: string;
    streamId: string;
    expectedSequence: string;
    limit?: number;
  }): Promise<SnapshotRecoveryPage | null>;
  acknowledge?(input: {
    serverId: string;
    streamId: string;
    recoveryId: string;
    throughSequence: string;
    acknowledgedAt: Date;
  }): Promise<string>;
}

interface SnapshotReplay {
  loadAfterSnapshot(input: {
    serverId: string;
    streamId: string;
    afterSequence: string;
    limit: number;
  }): Promise<AuthoritativeEvent[]>;
}

interface SnapshotVerifier {
  verify(snapshot: SnapshotEnvelopeV1): boolean | Promise<boolean>;
}

function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(stableJsonBytes(payload)).digest("hex");
}

function canonicalSnapshot(snapshot: Omit<SnapshotEnvelopeV1, "mac">): string {
  return ["KOV-SNAPSHOT-V1", snapshot.streamId, snapshot.throughSequence,
    snapshot.aggregateVersion, snapshot.payloadSha256].join("\n");
}

export async function signSnapshotV1<T>(
  input: Omit<SnapshotEnvelopeV1<T>, "payloadSha256" | "mac">,
  keys: ChannelKeyProvider,
): Promise<SnapshotEnvelopeV1<T>> {
  if (input.schemaVersion !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.streamId)
    || sequence(input.throughSequence, true) !== sequence(input.aggregateVersion, true)
    || typeof input.payload !== "object" || input.payload === null || Array.isArray(input.payload)) {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
  const payloadSha256 = payloadDigest(input.payload);
  const current = (await keys.getChannelKeys()).current;
  if (!(current.secret instanceof Uint8Array) || current.secret.byteLength < 32) {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
  const unsigned = { ...input, payloadSha256 };
  return { ...unsigned, mac: createHmac("sha256", current.secret).update(canonicalSnapshot(unsigned)).digest("base64url") };
}

export class SnapshotMacVerifier implements SnapshotVerifier {
  constructor(private readonly keys: ChannelKeyProvider) {}

  async verify(snapshot: SnapshotEnvelopeV1): Promise<boolean> {
    try {
      const supplied = Buffer.from(snapshot.mac, "base64url");
      if (supplied.byteLength !== 32 || supplied.toString("base64url") !== snapshot.mac) return false;
      const keys = await this.keys.getChannelKeys();
      return [keys.current, keys.next].filter((key) => key !== undefined).some((key) => {
        if (!(key.secret instanceof Uint8Array) || key.secret.byteLength < 32) return false;
        const expected = createHmac("sha256", key.secret)
          .update(canonicalSnapshot(snapshot)).digest();
        return timingSafeEqual(expected, supplied);
      });
    } catch { return false; }
  }
}

export class MySqlSnapshotRepository implements SnapshotRepository {
  constructor(private readonly pool: Pool, private readonly keys?: ChannelKeyProvider) {}

  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS active_bindings,
          SUM(binding.server_id = ?) AS owning_bindings
       FROM character_event_streams stream
       JOIN game_connections binding ON binding.character_id = stream.character_id
       JOIN skymp_servers server ON server.id = binding.server_id
       WHERE stream.id = ? AND binding.state = 'active'
         AND binding.expires_at > UTC_TIMESTAMP(6) AND server.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM bridge_stream_recovery recovery WHERE recovery.stream_id = stream.id)
       GROUP BY stream.id HAVING active_bindings = 1 AND owning_bindings = 1`,
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows.length === 1;
  }

  async getRecoveryState(streamId: string): Promise<"quarantined" | "closed" | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? LIMIT 1",
      [uuidToBuffer(streamId)],
    );
    const state = rows[0]?.recovery_state;
    if (state === undefined) return null;
    if (state !== "quarantined" && state !== "closed") throw new SnapshotRecoveryError("snapshot_invalid");
    return state;
  }

  async loadLatest(input: { streamId: string }): Promise<SnapshotEnvelopeV1 | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT stream_id, schema_version, through_sequence, aggregate_version,
          payload, payload_digest, snapshot_mac
       FROM bridge_snapshots snapshot WHERE stream_id = ? AND schema_version = 1
         AND through_sequence IS NOT NULL AND aggregate_version IS NOT NULL AND snapshot_mac IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM bridge_stream_recovery recovery WHERE recovery.stream_id = snapshot.stream_id)
       ORDER BY through_sequence DESC, created_at DESC LIMIT 1`,
      [uuidToBuffer(input.streamId)],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      schemaVersion: 1,
      streamId: bufferToUuid(row.stream_id as Uint8Array),
      throughSequence: String(row.through_sequence),
      aggregateVersion: String(row.aggregate_version),
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) as unknown : row.payload,
      payloadSha256: Buffer.from(row.payload_digest as Uint8Array).toString("hex"),
      mac: Buffer.from(row.snapshot_mac as Uint8Array).toString("base64url"),
    };
  }

  async store<T>(input: {
    id: string;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    createdAt: Date;
  }, connection?: PoolConnection): Promise<SnapshotEnvelopeV1<T>> {
    if (!connection) {
      return await withTransaction(this.pool, async (transaction) => await this.store(input, transaction));
    }
    if (!this.keys || !(input.createdAt instanceof Date) || !Number.isFinite(input.createdAt.getTime())) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const requestedVersion = sequence(input.aggregateVersion, true);
    await connection.execute(
      "SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE",
      [uuidToBuffer(input.streamId)],
    );
    const [versions] = await connection.execute<RowDataPacket[]>(
      `SELECT snapshot_version FROM bridge_snapshots WHERE stream_id = ?
       ORDER BY snapshot_version DESC LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(input.streamId)],
    );
    const latestVersion = versions[0] ? BigInt(String(versions[0].snapshot_version)) : undefined;
    const snapshotVersion = latestVersion !== undefined && latestVersion >= requestedVersion
      ? latestVersion + 1n : requestedVersion;
    if (snapshotVersion > maxUint64) throw new SnapshotRecoveryError("snapshot_invalid");
    const snapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId: input.streamId,
      throughSequence: input.throughSequence,
      aggregateVersion: input.aggregateVersion,
      payload: input.payload,
    }, this.keys);
    await connection.execute(
      `INSERT INTO bridge_snapshots (
         id, stream_id, snapshot_version, schema_version, through_sequence, aggregate_version,
         payload, payload_digest, snapshot_mac, created_at
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      [uuidToBuffer(input.id), uuidToBuffer(input.streamId), snapshotVersion.toString(),
        input.throughSequence, input.aggregateVersion, JSON.stringify(snapshot.payload),
        Buffer.from(snapshot.payloadSha256, "hex"), Buffer.from(snapshot.mac, "base64url"), input.createdAt],
    );
    return snapshot;
  }

  async beginRecovery(
    input: DurableRecoveryStart,
    materializer?: SnapshotRecoveryMaterializer,
  ): Promise<SnapshotRecoveryPage> {
    if (!this.keys || !validDate(input.now)) throw new SnapshotRecoveryError("snapshot_invalid");
    const keys = this.keys;
    const expected = sequence(input.expectedSequence, false);
    const expiresAt = new Date(input.now.getTime() + 5 * 60_000);
    return await withTransaction(this.pool, async (connection) => {
      const authority = await this.lockAuthorizedStream(connection, input);
      const nextSequence = authority.nextSequence;
      const cursor = await this.lockCursor(connection, input);
      const existing = await this.lockRecovery(connection, input.serverId, input.streamId);
      if (existing && new Date(existing.expires_at as Date).getTime() > input.now.getTime()) {
        const acknowledged = BigInt(String(existing.acknowledged_sequence));
        const snapshotThrough = BigInt(String(existing.snapshot_through_sequence));
        if (cursor !== acknowledged || cursor >= snapshotThrough || expected > snapshotThrough) {
          throw new SnapshotRecoveryError("snapshot_stale");
        }
        const loaded = await this.loadSnapshotForUpdate(
          connection,
          existing.snapshot_id as Uint8Array,
          input.streamId,
          authority.characterId,
        );
        return {
          snapshot: loaded,
          events: [],
          recoveryId: bufferToUuid(existing.id as Uint8Array),
          deliveredThroughSequence: snapshotThrough.toString(),
          requiresAcknowledgement: true,
        };
      }
      if (existing) {
        await connection.execute("DELETE FROM bridge_snapshot_recoveries WHERE id = ?", [existing.id]);
      }
      let snapshotRow = await this.latestSupportedSnapshotForUpdate(
        connection,
        input.streamId,
        materializer !== undefined,
      );
      if (snapshotRow) {
        const existingSnapshot = snapshotFromRow(snapshotRow);
        if (!validSnapshotShape(existingSnapshot, input.streamId)
          || !await new SnapshotMacVerifier(keys).verify(existingSnapshot)
          || !validCharacterSnapshot(existingSnapshot.payload, authority.characterId)) {
          throw new SnapshotRecoveryError("snapshot_invalid");
        }
        if (sequence(existingSnapshot.throughSequence, true) < expected) snapshotRow = undefined;
      }
      if (!snapshotRow && materializer) {
        try {
          await materializer.materializeRecovery({ streamId: input.streamId }, connection);
        } catch {
          throw new SnapshotRecoveryError("snapshot_unavailable");
        }
        snapshotRow = await this.latestSupportedSnapshotForUpdate(connection, input.streamId, true);
      }
      if (!snapshotRow) {
        if (authority.balanceMinor === undefined || authority.walletVersion === undefined) {
          throw new SnapshotRecoveryError("snapshot_unavailable");
        }
        const throughSequence = (authority.nextSequence - 1n).toString();
        const snapshotInput = {
          id: input.snapshotId,
          streamId: input.streamId,
          throughSequence,
          aggregateVersion: throughSequence,
          payload: createEconomyWalletSnapshotV1({
            characterId: authority.characterId,
            balanceMinor: authority.balanceMinor,
            walletVersion: authority.walletVersion,
            streamSequence: throughSequence,
            generatedAt: input.now.toISOString(),
          }),
          createdAt: input.now,
        };
        await this.store(snapshotInput, connection);
        snapshotRow = await this.latestSupportedSnapshotForUpdate(connection, input.streamId, false);
      }
      if (!snapshotRow) throw new SnapshotRecoveryError("snapshot_unavailable");
      const snapshot = snapshotFromRow(snapshotRow);
      if (!validSnapshotShape(snapshot, input.streamId) || !await new SnapshotMacVerifier(keys).verify(snapshot)
        || !validCharacterSnapshot(snapshot.payload, authority.characterId)) {
        throw new SnapshotRecoveryError("snapshot_invalid");
      }
      const through = sequence(snapshot.throughSequence, true);
      sequence(snapshot.aggregateVersion, true);
      if (through < expected || through <= cursor || through >= nextSequence) {
        throw new SnapshotRecoveryError("snapshot_stale");
      }
      await connection.execute(
        `INSERT INTO bridge_snapshot_recoveries (
           id, server_id, stream_id, snapshot_id, snapshot_through_sequence,
           delivered_through_sequence, acknowledged_sequence, created_at, updated_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuidToBuffer(input.recoveryId), uuidToBuffer(input.serverId), uuidToBuffer(input.streamId),
          snapshotRow.id, through.toString(), through.toString(), cursor.toString(), input.now, input.now, expiresAt],
      );
      return {
        snapshot,
        events: [],
        recoveryId: input.recoveryId,
        deliveredThroughSequence: through.toString(),
        requiresAcknowledgement: true,
      };
    });
  }

  async continueRecovery(input: DurableRecoveryContinue): Promise<SnapshotRecoveryPage | null> {
    if (!validDate(input.now)) throw new SnapshotRecoveryError("snapshot_invalid");
    const expected = sequence(input.expectedSequence, false);
    return await withTransaction(this.pool, async (connection) => {
      const authority = await this.lockAuthorizedStream(connection, input);
      const { nextSequence } = authority;
      const recovery = await this.lockRecovery(connection, input.serverId, input.streamId);
      if (!recovery) return null;
      if (new Date(recovery.expires_at as Date).getTime() <= input.now.getTime()) {
        await connection.execute("DELETE FROM bridge_snapshot_recoveries WHERE id = ?", [recovery.id]);
        return null;
      }
      await this.loadSnapshotForUpdate(
        connection,
        recovery.snapshot_id as Uint8Array,
        input.streamId,
        authority.characterId,
      );
      const cursor = await this.lockCursor(connection, input);
      const snapshotThrough = BigInt(String(recovery.snapshot_through_sequence));
      const acknowledged = BigInt(String(recovery.acknowledged_sequence));
      if (cursor !== acknowledged || cursor < snapshotThrough || expected !== cursor + 1n) {
        throw new SnapshotRecoveryError("snapshot_invalid");
      }
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT event.id, event.stream_id, event.sequence_number, event.event_type, event.schema_version,
           event.payload, event.payload_digest, event.event_key_version, event.event_mac, event.created_at
         FROM outbox_events event
         WHERE event.stream_id = ? AND event.sequence_number >= ?
           AND event.event_key_version IS NOT NULL AND event.event_mac IS NOT NULL
           AND event.delivery_state <> 'quarantined'
         ORDER BY event.sequence_number LIMIT ? FOR UPDATE`,
        [uuidToBuffer(input.streamId), expected.toString(), input.limit],
      );
      const events = rows.map(authoritativeEventFromRow);
      let next = expected;
      for (const event of events) {
        if (event.streamId !== input.streamId || BigInt(event.sequence) !== next || !isAuthoritativeEvent(event)) {
          throw new SnapshotRecoveryError("snapshot_invalid");
        }
        next += 1n;
      }
      if (events.length === 0 && expected < nextSequence) throw new SnapshotRecoveryError("snapshot_invalid");
      const deliveredThrough = events.length === 0 ? cursor : next - 1n;
      await connection.execute(
        `UPDATE bridge_snapshot_recoveries
         SET delivered_through_sequence = ?, updated_at = ?, expires_at = ? WHERE id = ?`,
        [deliveredThrough.toString(), input.now, new Date(input.now.getTime() + 5 * 60_000), recovery.id],
      );
      return {
        events,
        recoveryId: bufferToUuid(recovery.id as Uint8Array),
        deliveredThroughSequence: deliveredThrough.toString(),
        requiresAcknowledgement: true,
      };
    });
  }

  async acknowledgeRecovery(input: DurableRecoveryAcknowledgement): Promise<string> {
    if (!validDate(input.acknowledgedAt)) throw new SnapshotRecoveryError("snapshot_invalid");
    const through = sequence(input.throughSequence, true);
    return await withTransaction(this.pool, async (connection) => {
      const authority = await this.lockAuthorizedStream(connection, input);
      const { nextSequence } = authority;
      const recovery = await this.lockRecovery(connection, input.serverId, input.streamId);
      if (!recovery || bufferToUuid(recovery.id as Uint8Array) !== input.recoveryId
        || new Date(recovery.expires_at as Date).getTime() <= input.acknowledgedAt.getTime()) {
        throw new SnapshotRecoveryError("snapshot_denied");
      }
      await this.loadSnapshotForUpdate(
        connection,
        recovery.snapshot_id as Uint8Array,
        input.streamId,
        authority.characterId,
      );
      const cursor = await this.lockCursor(connection, input);
      const snapshotThrough = BigInt(String(recovery.snapshot_through_sequence));
      const deliveredThrough = BigInt(String(recovery.delivered_through_sequence));
      const recordedAcknowledged = BigInt(String(recovery.acknowledged_sequence));
      if (cursor !== recordedAcknowledged || through <= cursor || through !== deliveredThrough) {
        throw new SnapshotRecoveryError("snapshot_invalid");
      }
      if (cursor < snapshotThrough) {
        if (through !== snapshotThrough) throw new SnapshotRecoveryError("snapshot_invalid");
      } else {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT COUNT(*) AS event_count, MIN(sequence_number) AS minimum_sequence,
             MAX(sequence_number) AS maximum_sequence
           FROM outbox_events
           WHERE stream_id = ? AND sequence_number > ? AND sequence_number <= ?
             AND event_key_version IS NOT NULL AND event_mac IS NOT NULL
             AND delivery_state <> 'quarantined' FOR UPDATE`,
          [uuidToBuffer(input.streamId), cursor.toString(), through.toString()],
        );
        const row = rows[0];
        const expectedCount = through - cursor;
        if (!row || BigInt(String(row.event_count)) !== expectedCount
          || BigInt(String(row.minimum_sequence)) !== cursor + 1n
          || BigInt(String(row.maximum_sequence)) !== through) {
          throw new SnapshotRecoveryError("snapshot_invalid");
        }
      }
      await acknowledgeEventSequence(connection, input.serverId, input.streamId, through, input.acknowledgedAt);
      if (through >= nextSequence - 1n) {
        await connection.execute("DELETE FROM bridge_snapshot_recoveries WHERE id = ?", [recovery.id]);
      } else {
        await connection.execute(
          `UPDATE bridge_snapshot_recoveries
           SET acknowledged_sequence = ?, updated_at = ?, expires_at = ? WHERE id = ?`,
          [through.toString(), input.acknowledgedAt,
            new Date(input.acknowledgedAt.getTime() + 5 * 60_000), recovery.id],
        );
      }
      return through.toString();
    });
  }

  private async lockAuthorizedStream(
    connection: PoolConnection,
    input: { serverId: string; streamId: string },
  ): Promise<{ nextSequence: bigint; characterId: string; balanceMinor?: string; walletVersion?: string }> {
    const [servers] = await connection.execute<RowDataPacket[]>(
      "SELECT status FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
      [uuidToBuffer(input.serverId)],
    );
    if (servers[0]?.status !== "active") throw new SnapshotRecoveryError("snapshot_denied");
    const [bindings] = await connection.execute<RowDataPacket[]>(
      `SELECT id, server_id FROM game_connections
       WHERE character_id = (SELECT character_id FROM character_event_streams WHERE id = ?)
         AND state = 'active' AND expires_at > UTC_TIMESTAMP(6)
       ORDER BY id FOR UPDATE`,
      [uuidToBuffer(input.streamId)],
    );
    if (bindings.length !== 1 || !Buffer.from(bindings[0]!.server_id as Uint8Array)
      .equals(uuidToBuffer(input.serverId))) throw new SnapshotRecoveryError("snapshot_denied");
    const [wallets] = await connection.execute<RowDataPacket[]>(
      `SELECT wallet.character_id, wallet.balance_minor, wallet.version
       FROM character_wallets wallet
       WHERE wallet.character_id = (SELECT character_id FROM character_event_streams WHERE id = ?)
       FOR UPDATE`,
      [uuidToBuffer(input.streamId)],
    );
    const [inventories] = await connection.execute<RowDataPacket[]>(
      `SELECT inventory.character_id
       FROM character_inventories inventory
       WHERE inventory.character_id = (SELECT character_id FROM character_event_streams WHERE id = ?)
       FOR UPDATE`,
      [uuidToBuffer(input.streamId)],
    );
    const [streams] = await connection.execute<RowDataPacket[]>(
      "SELECT character_id, next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
      [uuidToBuffer(input.streamId)],
    );
    const stream = streams[0];
    if (!stream || !(stream.character_id instanceof Uint8Array)) throw new SnapshotRecoveryError("snapshot_denied");
    const wallet = wallets[0];
    if (wallet && (!(wallet.character_id instanceof Uint8Array)
      || !Buffer.from(wallet.character_id).equals(Buffer.from(stream.character_id)))) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const inventory = inventories[0];
    if (inventory && (!(inventory.character_id instanceof Uint8Array)
      || !Buffer.from(inventory.character_id).equals(Buffer.from(stream.character_id)))) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const [recovery] = await connection.execute<RowDataPacket[]>(
      "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? FOR UPDATE",
      [uuidToBuffer(input.streamId)],
    );
    if (recovery[0]) throw new SnapshotRecoveryError("snapshot_denied");
    return {
      nextSequence: BigInt(String(stream.next_sequence)),
      characterId: bufferToUuid(stream.character_id as Uint8Array),
      ...(wallet ? { balanceMinor: String(wallet.balance_minor), walletVersion: String(wallet.version) } : {}),
    };
  }

  private async lockCursor(
    connection: PoolConnection,
    input: { serverId: string; streamId: string },
  ): Promise<bigint> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT acknowledged_sequence FROM event_consumer_cursors
       WHERE server_id = ? AND stream_id = ? FOR UPDATE`,
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows[0] ? BigInt(String(rows[0].acknowledged_sequence)) : 0n;
  }

  private async lockRecovery(connection: PoolConnection, serverId: string, streamId: string): Promise<RowDataPacket | undefined> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, snapshot_id, snapshot_through_sequence, delivered_through_sequence,
         acknowledged_sequence, expires_at
       FROM bridge_snapshot_recoveries WHERE server_id = ? AND stream_id = ? FOR UPDATE`,
      [uuidToBuffer(serverId), uuidToBuffer(streamId)],
    );
    return rows[0];
  }

  private async latestSupportedSnapshotForUpdate(
    connection: PoolConnection,
    streamId: string,
    domainComplete: boolean,
  ): Promise<RowDataPacket | undefined> {
    const snapshotTypes = domainComplete
      ? "= 'character.state.snapshot.v1'"
      : "IN ('economy.wallet.snapshot.v1', 'inventory.snapshot.v1', 'character.state.snapshot.v1')";
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, stream_id, schema_version, through_sequence, aggregate_version,
          payload, payload_digest, snapshot_mac
       FROM bridge_snapshots WHERE stream_id = ? AND schema_version = 1
         AND through_sequence IS NOT NULL AND aggregate_version IS NOT NULL AND snapshot_mac IS NOT NULL
         AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.snapshotType')) ${snapshotTypes}
       ORDER BY through_sequence DESC, created_at DESC, snapshot_version DESC LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(streamId)],
    );
    return rows[0];
  }

  private async loadSnapshotForUpdate(
    connection: PoolConnection,
    snapshotId: Uint8Array,
    streamId: string,
    characterId: string,
  ): Promise<SnapshotEnvelopeV1> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, stream_id, schema_version, through_sequence, aggregate_version,
          payload, payload_digest, snapshot_mac
       FROM bridge_snapshots WHERE id = ? FOR UPDATE`,
      [snapshotId],
    );
    const row = rows[0];
    if (!row) throw new SnapshotRecoveryError("snapshot_unavailable");
    const snapshot = snapshotFromRow(row);
    if (!this.keys || !validSnapshotShape(snapshot, streamId)
      || !await new SnapshotMacVerifier(this.keys).verify(snapshot)
      || !validCharacterSnapshot(snapshot.payload, characterId)) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    return snapshot;
  }

}

export class MySqlSnapshotReplay implements SnapshotReplay {
  readonly #replay: MySqlReplayRepository;
  constructor(pool: Pool) { this.#replay = new MySqlReplayRepository(pool); }
  async loadAfterSnapshot(input: { serverId: string; streamId: string; afterSequence: string; limit: number }) {
    return (await this.#replay.readPage({
      serverId: input.serverId,
      streamId: input.streamId,
      expectedSequence: BigInt(input.afterSequence) + 1n,
      limit: input.limit,
    })).events;
  }
}

export class SnapshotRecoveryError extends Error {
  constructor(readonly code: "snapshot_denied" | "snapshot_unavailable" | "snapshot_stale" | "snapshot_invalid") {
    super(code);
    this.name = "SnapshotRecoveryError";
  }
}

function sequence(value: string, allowZero: boolean): bigint {
  try {
    const parsed = BigInt(value);
    if (!sequencePattern.test(value) || parsed > maxUint64 || (!allowZero && parsed === 0n) || parsed.toString() !== value) {
      throw new Error();
    }
    return parsed;
  } catch {
    throw new SnapshotRecoveryError("snapshot_invalid");
  }
}

function validSnapshotShape(value: SnapshotEnvelopeV1, streamId: string): boolean {
  if (
    value.schemaVersion !== 1 || value.streamId !== streamId ||
    typeof value.payloadSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(value.payloadSha256) ||
    typeof value.mac !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value.mac) ||
    typeof value.payload !== "object" || value.payload === null || Array.isArray(value.payload)
  ) return false;
  if (isEconomyWalletSnapshotV1(value.payload)
    && (value.payload.streamSequence !== value.throughSequence
      || value.payload.streamSequence !== value.aggregateVersion)) return false;
  if ((value.payload as Record<string, unknown>).snapshotType === "economy.wallet.snapshot.v1"
    && !isEconomyWalletSnapshotV1(value.payload)) return false;
  if (isInventorySnapshotV1(value.payload)
    && (value.payload.streamSequence !== value.throughSequence
      || value.payload.streamSequence !== value.aggregateVersion)) return false;
  if ((value.payload as Record<string, unknown>).snapshotType === "inventory.snapshot.v1"
    && !isInventorySnapshotV1(value.payload)) return false;
  if (isCharacterStateSnapshotV1(value.payload)
    && (value.payload.streamSequence !== value.throughSequence
      || value.payload.streamSequence !== value.aggregateVersion)) return false;
  if ((value.payload as Record<string, unknown>).snapshotType === "character.state.snapshot.v1"
    && !isCharacterStateSnapshotV1(value.payload)) return false;
  const actualDigest = payloadDigest(value.payload);
  return actualDigest === value.payloadSha256;
}

function validDate(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function snapshotFromRow(row: RowDataPacket): SnapshotEnvelopeV1 {
  return {
    schemaVersion: Number(row.schema_version) as 1,
    streamId: bufferToUuid(row.stream_id as Uint8Array),
    throughSequence: String(row.through_sequence),
    aggregateVersion: String(row.aggregate_version),
    payload: typeof row.payload === "string" ? JSON.parse(row.payload) as unknown : row.payload,
    payloadSha256: Buffer.from(row.payload_digest as Uint8Array).toString("hex"),
    mac: Buffer.from(row.snapshot_mac as Uint8Array).toString("base64url"),
  };
}

export interface SnapshotRecoveryMaterializer {
  materializeRecovery(
    input: { streamId: string },
    connection?: PoolConnection,
  ): Promise<SnapshotEnvelopeV1>;
}

function validCharacterSnapshot(payload: unknown, characterId: string): boolean {
  return (isEconomyWalletSnapshotV1(payload) || isInventorySnapshotV1(payload)
      || isCharacterStateSnapshotV1(payload))
    && payload.characterId === characterId;
}

export class AuthoritativeSnapshotProvider implements SnapshotProvider {
  constructor(private readonly dependencies: {
    repository: SnapshotRepository;
    replay: SnapshotReplay;
    verifier: SnapshotVerifier;
    clock?: { now(): Date };
    random?: { uuidV7(): string };
    materializer?: SnapshotRecoveryMaterializer;
  }) {}

  async recover(input: { serverId: string; streamId: string; expectedSequence: string; limit?: number }): Promise<{
    snapshot: SnapshotEnvelopeV1;
    events: AuthoritativeEvent[];
  } | SnapshotRecoveryPage> {
    const expected = sequence(input.expectedSequence, false);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new SnapshotRecoveryError("snapshot_invalid");
    if (this.dependencies.repository.beginRecovery) {
      const now = this.dependencies.clock?.now();
      const recoveryId = this.dependencies.random?.uuidV7();
      if (!now || !validDate(now) || !recoveryId) throw new SnapshotRecoveryError("snapshot_invalid");
      return await this.dependencies.repository.beginRecovery({
        ...input,
        expectedSequence: expected.toString(),
        limit,
        recoveryId,
        snapshotId: this.dependencies.random!.uuidV7(),
        now,
      }, this.dependencies.materializer);
    }
    if (!await this.dependencies.repository.canConsume(input)) throw new SnapshotRecoveryError("snapshot_denied");
    if (await this.dependencies.repository.getRecoveryState?.(input.streamId)) {
      throw new SnapshotRecoveryError("snapshot_denied");
    }
    const snapshot = await this.dependencies.repository.loadLatest({ streamId: input.streamId });
    if (!snapshot) throw new SnapshotRecoveryError("snapshot_unavailable");
    if (!validSnapshotShape(snapshot, input.streamId) || !await this.dependencies.verifier.verify(snapshot)) {
      throw new SnapshotRecoveryError("snapshot_invalid");
    }
    const through = sequence(snapshot.throughSequence, true);
    sequence(snapshot.aggregateVersion, true);
    if (through < expected) throw new SnapshotRecoveryError("snapshot_stale");
    const events = await this.dependencies.replay.loadAfterSnapshot({
      serverId: input.serverId,
      streamId: input.streamId,
      afterSequence: snapshot.throughSequence,
      limit,
    });
    let next = through + 1n;
    for (const event of events) {
      if (!isAuthoritativeEvent(event) || event.streamId !== input.streamId || BigInt(event.sequence) !== next) {
        throw new SnapshotRecoveryError("snapshot_invalid");
      }
      next += 1n;
    }
    return { snapshot, events };
  }

  async continueRecovery(input: {
    serverId: string;
    streamId: string;
    expectedSequence: string;
    limit?: number;
  }): Promise<SnapshotRecoveryPage | null> {
    const expected = sequence(input.expectedSequence, false);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new SnapshotRecoveryError("snapshot_invalid");
    const now = this.dependencies.clock?.now();
    if (!this.dependencies.repository.continueRecovery || !now || !validDate(now)) return null;
    return await this.dependencies.repository.continueRecovery({
      ...input,
      expectedSequence: expected.toString(),
      limit,
      now,
    });
  }

  async acknowledge(input: {
    serverId: string;
    streamId: string;
    recoveryId: string;
    throughSequence: string;
    acknowledgedAt: Date;
  }): Promise<string> {
    sequence(input.throughSequence, true);
    if (!this.dependencies.repository.acknowledgeRecovery) throw new SnapshotRecoveryError("snapshot_denied");
    return await this.dependencies.repository.acknowledgeRecovery(input);
  }
}
