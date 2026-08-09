import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { withTransaction } from "../../db/transaction.js";
import {
  releaseEventLease,
  type ClaimedAuthoritativeEvent,
} from "./claim-events.js";
import { EqualJitterEventRetrySchedule, type EventRetrySchedule } from "./retry-schedule.js";

const uint64Pattern = /^(0|[1-9][0-9]{0,19})$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const maxUint64 = 18_446_744_073_709_551_615n;
const maximumAcknowledgementEvents = 100n;

export type DeliveredEventProof =
  | { mode: "replay"; eventId: string; streamId: string; sequence: string }
  | {
      mode: "claimed";
      eventId: string;
      streamId: string;
      sequence: string;
      leaseOwner: string;
      leaseToken: string;
      deliveryAttempts: number;
    };

export interface AcknowledgementRepository {
  getCursor(input: { serverId: string; streamId: string }): Promise<bigint>;
  reconcileAcknowledgement(input: {
    serverId: string;
    streamId: string;
    acknowledgedSequence: bigint;
    deliveredFrom: bigint;
    deliveredThrough: bigint;
    deliveredEvents: readonly DeliveredEventProof[];
    updatedAt: Date;
  }): Promise<bigint>;
  releaseClaims(input: {
    claims: readonly ClaimedAuthoritativeEvent[];
    disposition: "retry" | "shutdown";
  }): Promise<void>;
}

export class AcknowledgementError extends Error {
  readonly code = "acknowledgement_invalid";

  constructor() {
    super("acknowledgement_invalid");
    this.name = "AcknowledgementError";
  }
}

function fail(): never {
  throw new AcknowledgementError();
}

function sequence(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!uint64Pattern.test(value) || parsed > maxUint64 || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch {
    return fail();
  }
}

function validateProof(proof: DeliveredEventProof, streamId: string, expectedSequence: bigint): void {
  if (
    !uuidPattern.test(proof.eventId)
    || proof.streamId !== streamId
    || sequence(proof.sequence) !== expectedSequence
    || (proof.mode !== "replay" && proof.mode !== "claimed")
    || (proof.mode === "claimed" && (
      !uuidPattern.test(proof.leaseOwner)
      || !uuidPattern.test(proof.leaseToken)
      || !Number.isSafeInteger(proof.deliveryAttempts)
      || proof.deliveryAttempts < 1
      || proof.deliveryAttempts > 100
    ))
  ) return fail();
}

function validateProofRange(input: {
  streamId: string;
  acknowledgedSequence: bigint;
  deliveredFrom: bigint;
  deliveredThrough: bigint;
  deliveredEvents: readonly DeliveredEventProof[];
}): void {
  if (input.acknowledgedSequence > input.deliveredThrough || input.deliveredFrom > input.deliveredThrough + 1n) return fail();
  if (input.deliveredEvents.length === 0) return;
  if (input.acknowledgedSequence < input.deliveredFrom) {
    return fail();
  }
  const count = input.acknowledgedSequence - input.deliveredFrom + 1n;
  if (count < 1n || count > maximumAcknowledgementEvents || BigInt(input.deliveredEvents.length) !== count) return fail();
  const eventIds = new Set<string>();
  for (let index = 0; index < input.deliveredEvents.length; index += 1) {
    const proof = input.deliveredEvents[index]!;
    validateProof(proof, input.streamId, input.deliveredFrom + BigInt(index));
    if (eventIds.has(proof.eventId)) return fail();
    eventIds.add(proof.eventId);
  }
}

export class AcknowledgementService {
  constructor(private readonly repository: AcknowledgementRepository) {}

  async acknowledge(input: {
    serverId: string;
    streamId: string;
    sequence: string;
    deliveredThrough: string;
    deliveredFrom: string;
    deliveredEvents?: readonly DeliveredEventProof[];
    updatedAt: Date;
  }): Promise<string> {
    const acknowledgedSequence = sequence(input.sequence);
    const deliveredThrough = sequence(input.deliveredThrough);
    const deliveredFrom = sequence(input.deliveredFrom);
    const deliveredEvents = input.deliveredEvents ?? [];
    if (
      !uuidPattern.test(input.serverId)
      || !uuidPattern.test(input.streamId)
      || !(input.updatedAt instanceof Date)
      || !Number.isFinite(input.updatedAt.getTime())
    ) return fail();
    validateProofRange({
      streamId: input.streamId,
      acknowledgedSequence,
      deliveredFrom,
      deliveredThrough,
      deliveredEvents,
    });
    return (await this.repository.reconcileAcknowledgement({
      serverId: input.serverId,
      streamId: input.streamId,
      acknowledgedSequence,
      deliveredFrom,
      deliveredThrough,
      deliveredEvents,
      updatedAt: input.updatedAt,
    })).toString();
  }

  async getCursor(input: { serverId: string; streamId: string }): Promise<string> {
    return (await this.repository.getCursor(input)).toString();
  }

  async release(
    claims: readonly ClaimedAuthoritativeEvent[],
    disposition: "retry" | "shutdown" = "retry",
  ): Promise<void> {
    if (claims.length > 0) await this.repository.releaseClaims({ claims, disposition });
  }
}

export type AcknowledgementFaultPoint = "after_outbox_settlement" | "after_cursor_write";

export class MySqlAcknowledgementRepository implements AcknowledgementRepository {
  private readonly retrySchedule: EventRetrySchedule;
  private readonly fault?: (point: AcknowledgementFaultPoint) => void | Promise<void>;

  constructor(
    private readonly pool: Pool,
    options: {
      retrySchedule?: EventRetrySchedule;
      fault?: (point: AcknowledgementFaultPoint) => void | Promise<void>;
    } = {},
  ) {
    this.retrySchedule = options.retrySchedule ?? new EqualJitterEventRetrySchedule();
    this.fault = options.fault;
  }

  async getCursor(input: { serverId: string; streamId: string }): Promise<bigint> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?",
      [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
    );
    return rows[0] ? BigInt(String(rows[0].acknowledged_sequence)) : 0n;
  }

  async reconcileAcknowledgement(input: {
    serverId: string;
    streamId: string;
    acknowledgedSequence: bigint;
    deliveredFrom: bigint;
    deliveredThrough: bigint;
    deliveredEvents: readonly DeliveredEventProof[];
    updatedAt: Date;
  }): Promise<bigint> {
    validateProofRange(input);
    return await withTransaction(this.pool, async (connection) => {
      const [servers] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM skymp_servers
         WHERE id = ? AND status = 'active'
           AND JSON_CONTAINS(capabilities, JSON_QUOTE('events'), '$.allowed')
         LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.serverId)],
      );
      if (!servers[0]) return fail();
      const [streamIdentityRows] = await connection.execute<RowDataPacket[]>(
        "SELECT character_id FROM character_event_streams WHERE id = ? LIMIT 1",
        [uuidToBuffer(input.streamId)],
      );
      const streamIdentity = streamIdentityRows[0];
      if (!streamIdentity || !(streamIdentity.character_id instanceof Uint8Array)) return fail();
      const [bindings] = await connection.execute<RowDataPacket[]>(
        `SELECT id, character_id FROM game_connections FORCE INDEX (ix_game_connections_server_id)
         WHERE server_id = ? AND character_id = ?
           AND state = 'active' AND expires_at > UTC_TIMESTAMP(6)
         ORDER BY id FOR UPDATE`,
        [uuidToBuffer(input.serverId), streamIdentity.character_id],
      );
      if (bindings.length === 0) return fail();
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT id, character_id FROM character_event_streams WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      const lockedStream = streams[0];
      if (
        !lockedStream
        || !(lockedStream.character_id instanceof Uint8Array)
        || bufferToUuid(lockedStream.character_id) !== bufferToUuid(streamIdentity.character_id)
      ) return fail();
      const [recoveries] = await connection.execute<RowDataPacket[]>(
        "SELECT recovery_state FROM bridge_stream_recovery WHERE stream_id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      if (recoveries[0]) return fail();
      await connection.execute(
        `DELETE FROM bridge_snapshot_recoveries
         WHERE server_id = ? AND stream_id = ? AND expires_at <= UTC_TIMESTAMP(6)`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
      );
      const [snapshotRecovery] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM bridge_snapshot_recoveries
         WHERE server_id = ? AND stream_id = ? LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
      );
      if (snapshotRecovery[0]) return fail();
      await connection.execute(
        `INSERT INTO event_consumer_cursors (server_id, stream_id, acknowledged_sequence, updated_at)
         VALUES (?, ?, 0, ?)
         ON DUPLICATE KEY UPDATE acknowledged_sequence = acknowledged_sequence`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId), input.updatedAt],
      );
      const [cursorRows] = await connection.execute<RowDataPacket[]>(
        `SELECT acknowledged_sequence FROM event_consumer_cursors
         WHERE server_id = ? AND stream_id = ? FOR UPDATE`,
        [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)],
      );
      const cursorRow = cursorRows[0];
      if (!cursorRow) return fail();
      const current = BigInt(String(cursorRow.acknowledged_sequence));
      if (input.acknowledgedSequence <= current) return current;
      if (input.deliveredFrom > current + 1n || input.acknowledgedSequence - current > maximumAcknowledgementEvents) return fail();

      const [eventRows] = await connection.execute<RowDataPacket[]>(
        `SELECT id, stream_id, sequence_number, delivery_state, delivery_lease_owner,
           delivery_lease_token, delivery_attempts,
           delivery_lease_expires_at > UTC_TIMESTAMP(6) AS lease_live
         FROM outbox_events FORCE INDEX (uq_outbox_events_stream_sequence)
         WHERE stream_id = ? AND sequence_number BETWEEN ? AND ?
         ORDER BY sequence_number FOR UPDATE`,
        [uuidToBuffer(input.streamId), (current + 1n).toString(), input.acknowledgedSequence.toString()],
      );
      const expectedRows = input.acknowledgedSequence - current;
      if (BigInt(eventRows.length) !== expectedRows) return fail();
      const proofBySequence = new Map(input.deliveredEvents.map((proof) => [BigInt(proof.sequence), proof]));
      for (let index = 0; index < eventRows.length; index += 1) {
        const expectedSequence = current + BigInt(index) + 1n;
        const row = eventRows[index]!;
        if (BigInt(String(row.sequence_number)) !== expectedSequence) return fail();
        const proof = proofBySequence.get(expectedSequence);
        if (
          !proof
          || proof.eventId !== bufferToUuid(row.id as Uint8Array)
          || proof.streamId !== bufferToUuid(row.stream_id as Uint8Array)
        ) return fail();
        if (row.delivery_state === "delivered") continue;
        if (row.delivery_state === "pending") {
          if (proof.mode !== "replay") return fail();
          const [settled] = await connection.execute<ResultSetHeader>(
            `UPDATE outbox_events SET delivery_state = 'delivered', available_at = UTC_TIMESTAMP(6),
               delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
             WHERE id = ? AND stream_id = ? AND sequence_number = ? AND delivery_state = 'pending'`,
            [uuidToBuffer(proof.eventId), uuidToBuffer(input.streamId), expectedSequence.toString()],
          );
          if (settled.affectedRows !== 1) return fail();
          continue;
        }
        if (row.delivery_state === "leased") {
          if (
            proof.mode !== "claimed"
            || !(row.delivery_lease_owner instanceof Uint8Array)
            || !(row.delivery_lease_token instanceof Uint8Array)
            || proof.leaseOwner !== bufferToUuid(row.delivery_lease_owner)
            || proof.leaseToken !== bufferToUuid(row.delivery_lease_token)
            || proof.deliveryAttempts !== Number(row.delivery_attempts)
            || Number(row.lease_live) !== 1
          ) return fail();
          const [settled] = await connection.execute<ResultSetHeader>(
            `UPDATE outbox_events SET delivery_state = 'delivered', available_at = UTC_TIMESTAMP(6),
               delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
             WHERE id = ? AND delivery_state = 'leased' AND delivery_lease_owner = ?
               AND delivery_lease_token = ? AND delivery_attempts = ?
               AND delivery_lease_expires_at > UTC_TIMESTAMP(6)`,
            [uuidToBuffer(proof.eventId), uuidToBuffer(proof.leaseOwner), uuidToBuffer(proof.leaseToken),
              proof.deliveryAttempts],
          );
          if (settled.affectedRows !== 1) return fail();
          continue;
        }
        return fail();
      }
      await this.fault?.("after_outbox_settlement");
      const [cursorUpdate] = await connection.execute<ResultSetHeader>(
        `UPDATE event_consumer_cursors SET acknowledged_sequence = ?, updated_at = ?
         WHERE server_id = ? AND stream_id = ? AND acknowledged_sequence = ?`,
        [input.acknowledgedSequence.toString(), input.updatedAt, uuidToBuffer(input.serverId),
          uuidToBuffer(input.streamId), current.toString()],
      );
      if (cursorUpdate.affectedRows !== 1) return fail();
      await this.fault?.("after_cursor_write");
      return input.acknowledgedSequence;
    });
  }

  async releaseClaims(input: {
    claims: readonly ClaimedAuthoritativeEvent[];
    disposition: "retry" | "shutdown";
  }): Promise<void> {
    await withTransaction(this.pool, async (connection) => {
      for (const claim of input.claims) {
        const released = await releaseEventLease(connection, {
          eventId: claim.event.eventId,
          leaseOwner: claim.leaseOwner,
          leaseToken: claim.leaseToken,
          deliveryAttempts: claim.deliveryAttempts,
          ...(input.disposition === "retry"
            ? { disposition: "retry" as const,
              retryDelayMilliseconds: this.retrySchedule.delayMilliseconds(claim.deliveryAttempts) }
            : { disposition: "shutdown" as const }),
        });
        if (!released) continue;
      }
    });
  }
}
