import { randomUUID } from "node:crypto";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { isAuthoritativeEventV2, type AuthoritativeEventV2 } from "./event-contract.js";
import { verifyAuthoritativeEventV2, type ChannelKeyProvider } from "./event-mac.js";
import type { BridgeTelemetry } from "../observability/metrics.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export type QuarantineRecoveryInput = {
  streamId: string;
  operatorId: string;
  correlationId: string;
  recoveredAt: Date;
} & (
  | { action: "release" }
  | { action: "close" }
  | {
      action: "replace";
      poisonedSchemaVersion: number;
      replacementSchemaVersion: number;
      replacement: AuthoritativeEventV2;
    }
);

export interface QuarantineRepository {
  quarantine(input: PoisonFailureInput): Promise<void>;
  isQuarantined(input: { streamId: string }): Promise<boolean>;
  recover(input: QuarantineRecoveryInput): Promise<void>;
  reconcileExpired?(failedAt: Date): Promise<number>;
}

export interface PoisonFailureInput {
  streamId: string;
  eventId: string;
  leaseOwner: string;
  leaseToken: string;
  deliveryAttempts: number;
  failedAt: Date;
}

export class QuarantinedStreamError extends Error {
  readonly code = "stream_quarantined";
  constructor() { super("stream_quarantined"); this.name = "QuarantinedStreamError"; }
}

export class QuarantineRecoveryError extends Error {
  readonly code = "quarantine_recovery_invalid";
  constructor() { super("quarantine_recovery_invalid"); this.name = "QuarantineRecoveryError"; }
}

function validRecovery(input: QuarantineRecoveryInput): boolean {
  if (!uuidPattern.test(input.streamId) || !uuidPattern.test(input.correlationId)
    || !input.operatorId || input.operatorId.length > 128 || !(input.recoveredAt instanceof Date)
    || !Number.isFinite(input.recoveredAt.getTime())) return false;
  if (input.action !== "replace") return true;
  if (!(Number.isSafeInteger(input.poisonedSchemaVersion) && input.poisonedSchemaVersion > 0
    && Number.isSafeInteger(input.replacementSchemaVersion)
    && input.replacementSchemaVersion > input.poisonedSchemaVersion)) return false;
  return input.replacementSchemaVersion === 2 && isAuthoritativeEventV2(input.replacement)
    && input.replacement.schemaVersion === input.replacementSchemaVersion
    && input.replacement.payload.replacesSchemaVersion === input.poisonedSchemaVersion;
}

export class PoisonEventQuarantine {
  constructor(private readonly repository: QuarantineRepository, private readonly instrumentation?: {
    telemetry: BridgeTelemetry; environment: "development" | "test" | "production";
  }) {}

  async recordFailure(input: PoisonFailureInput): Promise<boolean> {
    if (!uuidPattern.test(input.streamId) || !uuidPattern.test(input.eventId)
      || !uuidPattern.test(input.leaseOwner) || !uuidPattern.test(input.leaseToken)
      || !Number.isSafeInteger(input.deliveryAttempts) || input.deliveryAttempts < 1 || input.deliveryAttempts > 100
      || !(input.failedAt instanceof Date) || !Number.isFinite(input.failedAt.getTime())) {
      throw new QuarantineRecoveryError();
    }
    if (input.deliveryAttempts < 5) return false;
    await this.repository.quarantine(input);
    this.instrumentation?.telemetry.observe("quarantine_total", 1, { outcomeCode: "quarantined", environment: this.instrumentation.environment });
    return true;
  }

  async assertCanAdvance(streamId: string): Promise<void> {
    if (!uuidPattern.test(streamId)) throw new QuarantineRecoveryError();
    if (await this.repository.isQuarantined({ streamId })) throw new QuarantinedStreamError();
  }

  async recover(input: QuarantineRecoveryInput): Promise<void> {
    if (!validRecovery(input)) throw new QuarantineRecoveryError();
    await this.repository.recover(input);
    this.instrumentation?.telemetry.observe("quarantine_total", 1, { outcomeCode: "accepted", environment: this.instrumentation.environment });
  }

  async reconcileExpired(failedAt: Date): Promise<number> {
    if (!(failedAt instanceof Date) || !Number.isFinite(failedAt.getTime())) throw new QuarantineRecoveryError();
    return await this.repository.reconcileExpired?.(failedAt) ?? 0;
  }
}

export class MySqlQuarantineRepository implements QuarantineRepository {
  constructor(private readonly pool: Pool, private readonly channelKeys?: ChannelKeyProvider) {}

  async quarantine(input: PoisonFailureInput): Promise<void> {
    await withTransaction(this.pool, async (connection) => {
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM character_event_streams WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      if (streams.length !== 1) throw new QuarantineRecoveryError();
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE outbox_events SET delivery_state = 'quarantined', quarantined_at = ?,
           delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
         WHERE id = ? AND stream_id = ? AND delivery_state = 'leased'
           AND delivery_lease_owner = ? AND delivery_lease_token = ? AND delivery_attempts = ?
           AND delivery_attempts >= 5`,
        [input.failedAt, uuidToBuffer(input.eventId), uuidToBuffer(input.streamId),
          uuidToBuffer(input.leaseOwner), uuidToBuffer(input.leaseToken), input.deliveryAttempts],
      );
      if (result.affectedRows !== 1) throw new QuarantineRecoveryError();
      await connection.execute(
        "DELETE FROM bridge_snapshot_recoveries WHERE stream_id = ?",
        [uuidToBuffer(input.streamId)],
      );
      await connection.execute(
        `INSERT INTO bridge_stream_recovery (
           stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
           operator_id, recovery_action, correlation_id, quarantined_at, recovered_at, updated_at
         ) SELECT stream_id, id, sequence_number, delivery_attempts, 'quarantined',
             NULL, NULL, NULL, ?, NULL, ?
           FROM outbox_events WHERE id = ? AND stream_id = ? AND delivery_state = 'quarantined'`,
        [input.failedAt, input.failedAt, uuidToBuffer(input.eventId), uuidToBuffer(input.streamId)],
      );
    });
  }

  async isQuarantined(input: { streamId: string }): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 AS poisoned FROM bridge_stream_recovery
       WHERE stream_id = ? AND recovery_state IN ('quarantined', 'closed') LIMIT 1`,
      [uuidToBuffer(input.streamId)],
    );
    return rows.length === 1;
  }

  async reconcileExpired(failedAt: Date): Promise<number> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, stream_id, sequence_number, delivery_attempts
         FROM outbox_events
         WHERE delivery_state = 'leased' AND delivery_attempts >= 5
           AND delivery_lease_expires_at <= UTC_TIMESTAMP(6)
         ORDER BY delivery_lease_expires_at, id LIMIT 100`,
    );
    let reconciled = 0;
    for (const row of rows) {
      reconciled += await withTransaction(this.pool, async (connection) => {
        const [streams] = await connection.execute<RowDataPacket[]>(
          "SELECT id FROM character_event_streams WHERE id = ? LIMIT 1 FOR UPDATE",
          [row.stream_id],
        );
        if (streams.length !== 1) return 0;
        const [updated] = await connection.execute<ResultSetHeader>(
          `UPDATE outbox_events SET delivery_state = 'quarantined', quarantined_at = ?,
             delivery_lease_owner = NULL, delivery_lease_token = NULL, delivery_lease_expires_at = NULL
           WHERE id = ? AND stream_id = ? AND delivery_state = 'leased'
             AND delivery_attempts = ? AND delivery_lease_expires_at <= UTC_TIMESTAMP(6)`,
          [failedAt, row.id, row.stream_id, Number(row.delivery_attempts)],
        );
        if (updated.affectedRows !== 1) return 0;
        await connection.execute("DELETE FROM bridge_snapshot_recoveries WHERE stream_id = ?", [row.stream_id]);
        await connection.execute(
          `INSERT INTO bridge_stream_recovery (
             stream_id, poisoned_event_id, poisoned_sequence, delivery_attempts, recovery_state,
             operator_id, recovery_action, correlation_id, quarantined_at, recovered_at, updated_at
           ) VALUES (?, ?, ?, ?, 'quarantined', NULL, NULL, NULL, ?, NULL, ?)`,
          [row.stream_id, row.id, String(row.sequence_number), Number(row.delivery_attempts), failedAt, failedAt],
        );
        return 1;
      });
    }
    return reconciled;
  }

  async recover(input: QuarantineRecoveryInput): Promise<void> {
    await withTransaction(this.pool, async (connection) => {
      const [streams] = await connection.execute<RowDataPacket[]>(
        "SELECT id FROM character_event_streams WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidToBuffer(input.streamId)],
      );
      if (streams.length !== 1) throw new QuarantineRecoveryError();
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT event.id, event.stream_id, event.sequence_number, event.schema_version,
            event.created_at, recovery.recovery_state
         FROM bridge_stream_recovery recovery
         JOIN outbox_events event ON event.id = recovery.poisoned_event_id
         WHERE recovery.stream_id = ? AND event.delivery_state = 'quarantined'
         ORDER BY sequence_number LIMIT 1 FOR UPDATE`,
        [uuidToBuffer(input.streamId)],
      );
      const poisoned = rows[0];
      if (!poisoned) throw new QuarantineRecoveryError();
      if (poisoned.recovery_state !== "quarantined") throw new QuarantineRecoveryError();
      if (input.action === "replace" && Number(poisoned.schema_version) !== input.poisonedSchemaVersion) {
        throw new QuarantineRecoveryError();
      }
      if (input.action === "replace") {
        const replacement = input.replacement;
        if (!this.channelKeys || !await verifyAuthoritativeEventV2(replacement, this.channelKeys)
          || replacement.eventId !== bufferToUuid(poisoned.id as Uint8Array)
          || replacement.streamId !== bufferToUuid(poisoned.stream_id as Uint8Array)
          || replacement.sequence !== String(poisoned.sequence_number)
          || replacement.createdAt !== (poisoned.created_at as Date).toISOString()) {
          throw new QuarantineRecoveryError();
        }
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE outbox_events SET schema_version = ?, event_type = ?, payload = ?, payload_digest = ?,
             event_key_version = ?, event_mac = ?, delivery_state = 'pending', available_at = ?,
             delivery_attempts = 0, quarantined_at = NULL
           WHERE id = ? AND stream_id = ? AND delivery_state = 'quarantined' AND schema_version = ?`,
          [input.replacementSchemaVersion, replacement.eventType, JSON.stringify(replacement.payload),
            Buffer.from(replacement.payloadSha256, "hex"), replacement.keyVersion,
            Buffer.from(replacement.mac, "base64url"), input.recoveredAt, poisoned.id,
            uuidToBuffer(input.streamId), input.poisonedSchemaVersion],
        );
        if (result.affectedRows !== 1) throw new QuarantineRecoveryError();
      } else if (input.action === "release") {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE outbox_events SET delivery_state = 'pending', available_at = ?, delivery_attempts = 0,
             quarantined_at = NULL
           WHERE id = ? AND stream_id = ? AND delivery_state = 'quarantined'`,
          [input.recoveredAt, poisoned.id, uuidToBuffer(input.streamId)],
        );
        if (result.affectedRows !== 1) throw new QuarantineRecoveryError();
      } else {
        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE bridge_stream_recovery SET recovery_state = 'closed', operator_id = ?,
             recovery_action = 'close', correlation_id = ?, recovered_at = ?, updated_at = ?
           WHERE stream_id = ? AND poisoned_event_id = ? AND recovery_state = 'quarantined'`,
          [input.operatorId, uuidToBuffer(input.correlationId), input.recoveredAt, input.recoveredAt,
            uuidToBuffer(input.streamId), poisoned.id],
        );
        if (result.affectedRows !== 1) throw new QuarantineRecoveryError();
      }
      if (input.action !== "close") {
        const [removed] = await connection.execute<ResultSetHeader>(
          `DELETE FROM bridge_stream_recovery
           WHERE stream_id = ? AND poisoned_event_id = ? AND recovery_state = 'quarantined'`,
          [uuidToBuffer(input.streamId), poisoned.id],
        );
        if (removed.affectedRows !== 1) throw new QuarantineRecoveryError();
      }
      await connection.execute(
        `INSERT INTO gameplay_audit
          (id, server_id, account_id, character_id, operator_id, action_type, aggregate_type, aggregate_id,
           before_version, after_version, outcome, correlation_id, created_at)
         VALUES (?, NULL, NULL, NULL, ?, ?, 'event_stream', ?, NULL, NULL, 'accepted', ?, ?)`,
        [uuidToBuffer(randomUUID()), input.operatorId, `bridge.quarantine.${input.action}.v1`, input.streamId,
          uuidToBuffer(input.correlationId), input.recoveredAt],
      );
    });
  }
}
