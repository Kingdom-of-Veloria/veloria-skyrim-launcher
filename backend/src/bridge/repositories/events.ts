import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { VersionedPayload } from "./actions.js";
import {
  BridgeRepositoryError,
  invalidRecord,
  redactedConnection,
  requireVersionedPayload,
  uuidBuffer,
  uuidString,
} from "./boundary.js";

export interface CharacterEventStream {
  id: string;
  characterId: string;
  streamKind: "character";
  nextSequence: bigint;
  createdAt: Date;
  updatedAt: Date;
}

export interface OutboxEvent {
  id: string;
  streamId: string;
  sequenceNumber: bigint;
  eventType: string;
  schemaVersion: number;
  payload: VersionedPayload;
  payloadDigest: Uint8Array;
  eventKeyVersion: string;
  eventMac: Uint8Array;
  deliveryState: "pending" | "leased" | "delivered" | "quarantined";
  availableAt: Date;
  correlationId: string;
  createdAt: Date;
}

export interface BridgeSnapshot {
  id: string;
  streamId: string;
  snapshotVersion: bigint;
  payload: VersionedPayload;
  payloadDigest: Uint8Array;
  createdAt: Date;
}

function asSequence(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  return invalidRecord();
}

export async function createCharacterEventStream(
  connection: PoolConnection,
  stream: CharacterEventStream,
): Promise<CharacterEventStream> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(stream.id),
      uuidBuffer(stream.characterId),
      stream.streamKind,
      stream.nextSequence.toString(),
      stream.createdAt,
      stream.updatedAt,
    ],
  );
  return stream;
}

export async function reserveNextSequence(
  connection: PoolConnection,
  streamId: string,
  updatedAt: Date,
): Promise<bigint> {
  connection = redactedConnection(connection);
  try {
    const [rows] = await connection.execute<RowDataPacket[]>(
      "SELECT next_sequence FROM character_event_streams WHERE id = ? FOR UPDATE",
      [uuidBuffer(streamId)],
    );
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return invalidRecord();
    }
    const sequence = asSequence(row.next_sequence);
    await connection.execute(
      "UPDATE character_event_streams SET next_sequence = ?, updated_at = ? WHERE id = ?",
      [(sequence + 1n).toString(), updatedAt, uuidBuffer(streamId)],
    );
    return sequence;
  } catch (error) {
    if (error instanceof BridgeRepositoryError) {
      throw error;
    }
    throw error;
  }
}

export async function appendOutboxEvent(
  connection: PoolConnection,
  event: OutboxEvent,
): Promise<OutboxEvent> {
  connection = redactedConnection(connection);
  const payload = requireVersionedPayload(event.payload);
  if (
    !Number.isSafeInteger(event.schemaVersion) || event.schemaVersion < 1 || payload.version !== event.schemaVersion ||
    !(event.payloadDigest instanceof Uint8Array) || event.payloadDigest.byteLength !== 32 ||
    !(event.eventMac instanceof Uint8Array) || event.eventMac.byteLength !== 32 ||
    typeof event.eventKeyVersion !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(event.eventKeyVersion)
  ) {
    return invalidRecord();
  }
  await connection.execute(
    `INSERT INTO outbox_events (
      id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
      event_key_version, event_mac, delivery_state, available_at, correlation_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(event.id),
      uuidBuffer(event.streamId),
      event.sequenceNumber.toString(),
      event.eventType,
      event.schemaVersion,
      JSON.stringify(payload),
      Buffer.from(event.payloadDigest),
      event.eventKeyVersion,
      Buffer.from(event.eventMac),
      event.deliveryState,
      event.availableAt,
      uuidBuffer(event.correlationId),
      event.createdAt,
    ],
  );
  return event;
}

export async function acknowledgeEventSequence(
  connection: PoolConnection,
  serverId: string,
  streamId: string,
  acknowledgedSequence: bigint,
  updatedAt: Date,
): Promise<void> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO event_consumer_cursors (server_id, stream_id, acknowledged_sequence, updated_at)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE acknowledged_sequence = GREATEST(acknowledged_sequence, VALUES(acknowledged_sequence)),
       updated_at = VALUES(updated_at)`,
    [uuidBuffer(serverId), uuidBuffer(streamId), acknowledgedSequence.toString(), updatedAt],
  );
}

export async function createBridgeSnapshot(
  connection: PoolConnection,
  snapshot: BridgeSnapshot,
): Promise<BridgeSnapshot> {
  connection = redactedConnection(connection);
  const payload = requireVersionedPayload(snapshot.payload);
  await connection.execute(
    `INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(snapshot.id),
      uuidBuffer(snapshot.streamId),
      snapshot.snapshotVersion.toString(),
      JSON.stringify(payload),
      Buffer.from(snapshot.payloadDigest),
      snapshot.createdAt,
    ],
  );
  return snapshot;
}

export async function acquireWorkerLease(
  connection: PoolConnection,
  leaseName: string,
  ownerId: string,
  expiresAt: Date,
  now: Date,
): Promise<boolean> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO bridge_worker_leases (lease_name, owner_id, expires_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       owner_id = IF(expires_at <= VALUES(updated_at) OR owner_id = VALUES(owner_id), VALUES(owner_id), owner_id),
       expires_at = IF(expires_at <= VALUES(updated_at) OR owner_id = VALUES(owner_id), VALUES(expires_at), expires_at),
       updated_at = IF(expires_at <= VALUES(updated_at) OR owner_id = VALUES(owner_id), VALUES(updated_at), updated_at)`,
    [leaseName, uuidBuffer(ownerId), expiresAt, now],
  );
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT owner_id, expires_at FROM bridge_worker_leases WHERE lease_name = ?",
    [leaseName],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row || !(row.expires_at instanceof Date)) {
    return invalidRecord();
  }
  return uuidString(row.owner_id) === ownerId;
}
