import { randomUUID } from "node:crypto";
import type { ResultSetHeader, PoolConnection, RowDataPacket } from "mysql2/promise";
import { bufferToUuid } from "../../db/uuid.js";
import { redactedConnection, uuidBuffer } from "../repositories/boundary.js";
import { isAuthoritativeEvent, type AuthoritativeEvent } from "./event-contract.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export class EventLeaseError extends Error {
  readonly code = "event_lease_invalid";

  constructor() {
    super("event_lease_invalid");
    this.name = "EventLeaseError";
  }
}

export interface ClaimEventsInput {
  leaseOwner: string;
  leaseDurationSeconds: number;
  limit: number;
  maximumAttempts: number;
  consumerServerId?: string;
}

export interface ClaimedAuthoritativeEvent {
  event: AuthoritativeEvent;
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: Date;
  deliveryAttempts: number;
}

export interface EventLeaseFence {
  eventId: string;
  leaseOwner: string;
  leaseToken: string;
  deliveryAttempts: number;
}

export type ReleaseEventLeaseInput = EventLeaseFence & (
  | { disposition: "retry"; retryDelayMilliseconds: number }
  | { disposition: "shutdown" }
);

export interface CompleteEventLeaseInput {
  eventId: string;
  leaseOwner: string;
  leaseToken: string;
  deliveryAttempts: number;
}

function fail(): never {
  throw new EventLeaseError();
}

function validateClaim(input: ClaimEventsInput): void {
  if (
    !uuidPattern.test(input.leaseOwner) ||
    !Number.isSafeInteger(input.leaseDurationSeconds) || input.leaseDurationSeconds < 1 || input.leaseDurationSeconds > 300 ||
    !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
    !Number.isSafeInteger(input.maximumAttempts) || input.maximumAttempts < 1 || input.maximumAttempts > 100
    || (input.consumerServerId !== undefined && !uuidPattern.test(input.consumerServerId))
  ) return fail();
}

function parsedPayload(value: unknown): unknown {
  if (typeof value === "string") return JSON.parse(value) as unknown;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  return fail();
}

function uuid(value: unknown): string {
  try {
    if (!(value instanceof Uint8Array)) return fail();
    return bufferToUuid(value);
  } catch {
    return fail();
  }
}

function mapCandidate(row: RowDataPacket): { event: AuthoritativeEvent; deliveryAttempts: number } {
  if (
    !(row.created_at instanceof Date) || !(row.payload_digest instanceof Uint8Array) ||
    !(row.event_mac instanceof Uint8Array) || row.payload_digest.byteLength !== 32 || row.event_mac.byteLength !== 32 ||
    typeof row.event_key_version !== "string"
  ) return fail();
  const event = {
    eventId: uuid(row.id),
    streamId: uuid(row.stream_id),
    sequence: String(row.sequence_number),
    schemaVersion: Number(row.schema_version),
    eventType: row.event_type,
    createdAt: row.created_at.toISOString(),
    payload: parsedPayload(row.payload),
    payloadSha256: Buffer.from(row.payload_digest).toString("hex"),
    keyVersion: row.event_key_version,
    mac: Buffer.from(row.event_mac).toString("base64url"),
  };
  const attempts = Number(row.delivery_attempts) + 1;
  if (!isAuthoritativeEvent(event) || !Number.isSafeInteger(attempts) || attempts < 1) return fail();
  return { event, deliveryAttempts: attempts };
}

export async function claimEvents(
  suppliedConnection: PoolConnection,
  input: ClaimEventsInput,
): Promise<ClaimedAuthoritativeEvent[]> {
  validateClaim(input);
  const connection = redactedConnection(suppliedConnection);
  const consumerPredicate = input.consumerServerId === undefined ? "" : `
       AND EXISTS (
         SELECT 1 FROM character_event_streams stream
         JOIN game_connections binding ON binding.character_id = stream.character_id
         JOIN skymp_servers server ON server.id = binding.server_id
         WHERE stream.id = candidate.stream_id AND binding.server_id = ?
           AND binding.state = 'active' AND binding.expires_at > UTC_TIMESTAMP(6)
           AND server.status = 'active'
       )`;
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
        event_key_version, event_mac, delivery_attempts, created_at
     FROM outbox_events AS candidate FORCE INDEX (ix_outbox_events_claim)
     WHERE candidate.available_at <= UTC_TIMESTAMP(6)
       AND candidate.delivery_attempts < ?
       AND candidate.event_key_version IS NOT NULL
       AND candidate.event_mac IS NOT NULL
       AND (
         candidate.delivery_state = 'pending'
         OR (candidate.delivery_state = 'leased' AND candidate.delivery_lease_expires_at <= UTC_TIMESTAMP(6))
       )
       AND NOT EXISTS (
         SELECT 1
         FROM outbox_events AS preceding FORCE INDEX (uq_outbox_events_stream_sequence)
         WHERE preceding.stream_id = candidate.stream_id
           AND preceding.sequence_number < candidate.sequence_number
           AND preceding.delivery_state <> 'delivered'
       )
       AND NOT EXISTS (
         SELECT 1 FROM bridge_snapshot_recoveries snapshot_recovery
         WHERE snapshot_recovery.stream_id = candidate.stream_id
           AND snapshot_recovery.expires_at > UTC_TIMESTAMP(6)
       )
       ${consumerPredicate}
     ORDER BY candidate.available_at, candidate.stream_id, candidate.sequence_number, candidate.id
     LIMIT ? FOR UPDATE SKIP LOCKED`,
    [input.maximumAttempts,
      ...(input.consumerServerId === undefined ? [] : [uuidBuffer(input.consumerServerId)]), input.limit],
  );
  const candidates = rows.map(mapCandidate);
  if (candidates.length === 0) return [];
  const claims: ClaimedAuthoritativeEvent[] = [];
  for (const candidate of candidates) {
    const leaseToken = randomUUID();
    const [result] = await connection.execute<ResultSetHeader>(
      `UPDATE outbox_events
       SET delivery_state = 'leased', delivery_lease_owner = ?, delivery_lease_token = ?,
         delivery_lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND),
         delivery_attempts = delivery_attempts + 1
       WHERE id = ? AND delivery_attempts = ? AND delivery_attempts < ?
         AND (delivery_state = 'pending' OR
           (delivery_state = 'leased' AND delivery_lease_expires_at <= UTC_TIMESTAMP(6)))`,
      [uuidBuffer(input.leaseOwner), uuidBuffer(leaseToken), input.leaseDurationSeconds,
        uuidBuffer(candidate.event.eventId), candidate.deliveryAttempts - 1, input.maximumAttempts],
    );
    if (result.affectedRows !== 1) return fail();
    const [leaseRows] = await connection.execute<RowDataPacket[]>(
      `SELECT delivery_lease_expires_at, delivery_attempts,
         delivery_lease_expires_at > UTC_TIMESTAMP(6) AS lease_live
       FROM outbox_events
       WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
         AND delivery_lease_token = ? FOR UPDATE`,
      [uuidBuffer(candidate.event.eventId), uuidBuffer(input.leaseOwner), uuidBuffer(leaseToken)],
    );
    const lease = leaseRows[0];
    if (
      leaseRows.length !== 1 || !lease || !(lease.delivery_lease_expires_at instanceof Date) ||
      Number(lease.delivery_attempts) !== candidate.deliveryAttempts || Number(lease.lease_live) !== 1
    ) return fail();
    claims.push({
      event: candidate.event,
      leaseOwner: input.leaseOwner,
      leaseToken,
      leaseExpiresAt: lease.delivery_lease_expires_at,
      deliveryAttempts: candidate.deliveryAttempts,
    });
  }
  const fencePredicates = claims.map(() => "(id = ? AND delivery_lease_token = ? AND delivery_attempts = ?)").join(" OR ");
  const fenceValues = claims.flatMap((claim) => [
    uuidBuffer(claim.event.eventId), uuidBuffer(claim.leaseToken), claim.deliveryAttempts,
  ]);
  const [refresh] = await connection.execute<ResultSetHeader>(
    `UPDATE outbox_events
     SET delivery_lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND)
     WHERE delivery_state = 'leased' AND delivery_lease_owner = ?
       AND (${fencePredicates})`,
    [input.leaseDurationSeconds, uuidBuffer(input.leaseOwner), ...fenceValues],
  );
  if (refresh.affectedRows !== claims.length) return fail();
  const ids = claims.map((claim) => uuidBuffer(claim.event.eventId));
  const placeholders = ids.map(() => "?").join(", ");
  const [finalRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, delivery_lease_token, delivery_lease_expires_at, delivery_attempts,
       delivery_lease_expires_at > UTC_TIMESTAMP(6) AS lease_live
     FROM outbox_events
     WHERE delivery_state = 'leased' AND delivery_lease_owner = ?
       AND id IN (${placeholders}) FOR UPDATE`,
    [uuidBuffer(input.leaseOwner), ...ids],
  );
  if (finalRows.length !== claims.length) return fail();
  const finalById = new Map(finalRows.map((row) => [uuid(row.id), row]));
  return claims.map((claim) => {
    const row = finalById.get(claim.event.eventId);
    if (
      !row || !(row.delivery_lease_token instanceof Uint8Array) ||
      uuid(row.delivery_lease_token) !== claim.leaseToken ||
      !(row.delivery_lease_expires_at instanceof Date) ||
      Number(row.delivery_attempts) !== claim.deliveryAttempts || Number(row.lease_live) !== 1
    ) return fail();
    return { ...claim, leaseExpiresAt: row.delivery_lease_expires_at };
  });
}

function validateTransition(id: string, owner: string, token: string, attempts: number): void {
  if (
    !uuidPattern.test(id) || !uuidPattern.test(owner) || !uuidPattern.test(token) ||
    !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 100
  ) return fail();
}

export async function releaseEventLease(
  suppliedConnection: PoolConnection,
  input: ReleaseEventLeaseInput,
): Promise<boolean> {
  validateTransition(input.eventId, input.leaseOwner, input.leaseToken, input.deliveryAttempts);
  if (
    input.disposition !== "retry" && input.disposition !== "shutdown"
    || (input.disposition === "retry" && (
      !Number.isSafeInteger(input.retryDelayMilliseconds)
      || input.retryDelayMilliseconds < 1
      || input.retryDelayMilliseconds > 300_000
    ))
  ) return fail();
  const connection = redactedConnection(suppliedConnection);
  const commonParameters = [uuidBuffer(input.eventId), uuidBuffer(input.leaseOwner),
    uuidBuffer(input.leaseToken), input.deliveryAttempts];
  const [result] = input.disposition === "retry"
    ? await connection.execute<ResultSetHeader>(
      `UPDATE outbox_events
       SET delivery_state = 'pending',
         available_at = TIMESTAMPADD(MICROSECOND, ?, UTC_TIMESTAMP(6)),
         delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
       WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
         AND delivery_lease_token = ? AND delivery_attempts = ?
         AND delivery_lease_expires_at > UTC_TIMESTAMP(6)`,
      [input.retryDelayMilliseconds * 1_000, ...commonParameters],
    )
    : await connection.execute<ResultSetHeader>(
      `UPDATE outbox_events
       SET delivery_state = 'pending', available_at = UTC_TIMESTAMP(6),
         delivery_attempts = GREATEST(delivery_attempts - 1, 0),
         delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
       WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
         AND delivery_lease_token = ? AND delivery_attempts = ?
         AND delivery_lease_expires_at > UTC_TIMESTAMP(6)`,
      commonParameters,
    );
  return result.affectedRows === 1;
}

export async function completeEventLease(
  suppliedConnection: PoolConnection,
  input: CompleteEventLeaseInput,
): Promise<boolean> {
  validateTransition(input.eventId, input.leaseOwner, input.leaseToken, input.deliveryAttempts);
  const connection = redactedConnection(suppliedConnection);
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE outbox_events
     SET delivery_state = 'delivered', available_at = UTC_TIMESTAMP(6),
       delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
     WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
       AND delivery_lease_token = ? AND delivery_attempts = ?
       AND delivery_lease_expires_at > UTC_TIMESTAMP(6)`,
    [uuidBuffer(input.eventId), uuidBuffer(input.leaseOwner), uuidBuffer(input.leaseToken), input.deliveryAttempts],
  );
  return result.affectedRows === 1;
}
