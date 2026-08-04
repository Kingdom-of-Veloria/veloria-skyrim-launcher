import type { ResultSetHeader, PoolConnection, RowDataPacket } from "mysql2/promise";
import { bufferToUuid } from "../../db/uuid.js";
import { redactedConnection, uuidBuffer } from "../repositories/boundary.js";
import { isAuthoritativeEventV1, type AuthoritativeEventV1 } from "./event-contract.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const maximumReleaseDelayMs = 300_000;

export class EventLeaseError extends Error {
  readonly code = "event_lease_invalid";

  constructor() {
    super("event_lease_invalid");
    this.name = "EventLeaseError";
  }
}

export interface ClaimEventsInput {
  leaseOwner: string;
  now: Date;
  leaseDurationSeconds: number;
  limit: number;
  maximumAttempts: number;
}

export interface ClaimedAuthoritativeEvent {
  event: AuthoritativeEventV1;
  leaseOwner: string;
  leaseExpiresAt: Date;
  deliveryAttempts: number;
}

export interface ReleaseEventLeaseInput {
  eventId: string;
  leaseOwner: string;
  transitionAt: Date;
  availableAt: Date;
}

export interface CompleteEventLeaseInput {
  eventId: string;
  leaseOwner: string;
  completedAt: Date;
}

function fail(): never {
  throw new EventLeaseError();
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function validateClaim(input: ClaimEventsInput): void {
  if (
    !uuidPattern.test(input.leaseOwner) || !validDate(input.now) ||
    !Number.isSafeInteger(input.leaseDurationSeconds) || input.leaseDurationSeconds < 1 || input.leaseDurationSeconds > 300 ||
    !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
    !Number.isSafeInteger(input.maximumAttempts) || input.maximumAttempts < 1 || input.maximumAttempts > 100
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

function mapClaim(row: RowDataPacket, leaseOwner: string, leaseExpiresAt: Date): ClaimedAuthoritativeEvent {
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
  if (!isAuthoritativeEventV1(event) || !Number.isSafeInteger(attempts) || attempts < 1) return fail();
  return { event, leaseOwner, leaseExpiresAt, deliveryAttempts: attempts };
}

export async function claimEvents(
  suppliedConnection: PoolConnection,
  input: ClaimEventsInput,
): Promise<ClaimedAuthoritativeEvent[]> {
  validateClaim(input);
  const leaseExpiresAt = new Date(input.now.getTime() + input.leaseDurationSeconds * 1_000);
  if (!validDate(leaseExpiresAt)) return fail();
  const connection = redactedConnection(suppliedConnection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest,
        event_key_version, event_mac, delivery_attempts, created_at
     FROM outbox_events AS candidate FORCE INDEX (ix_outbox_events_claim)
     WHERE candidate.available_at <= ?
       AND candidate.delivery_attempts < ?
       AND candidate.event_key_version IS NOT NULL
       AND candidate.event_mac IS NOT NULL
       AND (
         candidate.delivery_state = 'pending'
         OR (candidate.delivery_state = 'leased' AND candidate.delivery_lease_expires_at <= ?)
       )
       AND NOT EXISTS (
         SELECT 1
         FROM outbox_events AS preceding FORCE INDEX (uq_outbox_events_stream_sequence)
         WHERE preceding.stream_id = candidate.stream_id
           AND preceding.sequence_number < candidate.sequence_number
           AND preceding.delivery_state <> 'delivered'
       )
     ORDER BY candidate.available_at, candidate.stream_id, candidate.sequence_number, candidate.id
     LIMIT ? FOR UPDATE SKIP LOCKED`,
    [input.now, input.maximumAttempts, input.now, input.limit],
  );
  const claims = rows.map((row) => mapClaim(row, input.leaseOwner, leaseExpiresAt));
  if (claims.length === 0) return [];
  const ids = claims.map((claim) => uuidBuffer(claim.event.eventId));
  const placeholders = ids.map(() => "?").join(", ");
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE outbox_events
     SET delivery_state = 'leased', delivery_lease_owner = ?, delivery_lease_expires_at = ?,
       delivery_attempts = delivery_attempts + 1
     WHERE id IN (${placeholders})
       AND delivery_attempts < ?
       AND (delivery_state = 'pending' OR (delivery_state = 'leased' AND delivery_lease_expires_at <= ?))`,
    [uuidBuffer(input.leaseOwner), leaseExpiresAt, ...ids, input.maximumAttempts, input.now],
  );
  if (result.affectedRows !== claims.length) return fail();
  return claims;
}

function validateTransition(id: string, owner: string, at: Date): void {
  if (!uuidPattern.test(id) || !uuidPattern.test(owner) || !validDate(at)) return fail();
}

export async function releaseEventLease(
  suppliedConnection: PoolConnection,
  input: ReleaseEventLeaseInput,
): Promise<boolean> {
  validateTransition(input.eventId, input.leaseOwner, input.transitionAt);
  if (!validDate(input.availableAt)) return fail();
  const delayMs = input.availableAt.getTime() - input.transitionAt.getTime();
  if (delayMs < 0 || delayMs > maximumReleaseDelayMs) return fail();
  const connection = redactedConnection(suppliedConnection);
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE outbox_events
     SET delivery_state = 'pending', available_at = ?, delivery_lease_owner = NULL,
       delivery_lease_expires_at = NULL
     WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
       AND delivery_lease_expires_at > ?`,
    [input.availableAt, uuidBuffer(input.eventId), uuidBuffer(input.leaseOwner), input.transitionAt],
  );
  return result.affectedRows === 1;
}

export async function completeEventLease(
  suppliedConnection: PoolConnection,
  input: CompleteEventLeaseInput,
): Promise<boolean> {
  validateTransition(input.eventId, input.leaseOwner, input.completedAt);
  const connection = redactedConnection(suppliedConnection);
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE outbox_events
     SET delivery_state = 'delivered', available_at = ?, delivery_lease_owner = NULL,
       delivery_lease_expires_at = NULL
     WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
       AND delivery_lease_expires_at > ?`,
    [input.completedAt, uuidBuffer(input.eventId), uuidBuffer(input.leaseOwner), input.completedAt],
  );
  return result.affectedRows === 1;
}
