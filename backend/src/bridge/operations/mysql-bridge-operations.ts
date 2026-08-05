import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { BridgeRandom } from "../types.js";
import type { BridgeOperations, OperatorAuditEntry } from "../../routes/internal/bridge-operations.js";
import type { OperatorCapabilityProvider } from "./operator-capabilities.js";
import { withTransaction } from "../../db/transaction.js";
import { uuidToBuffer } from "../../db/uuid.js";

const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export class OperatorOperationError extends Error {
  constructor(readonly code: "operator_target_not_found" | "operator_conflict" | "operator_operation_failed") {
    super(code);
    this.name = "OperatorOperationError";
  }
}

type OperationContext = { operatorId: string; reason: string; correlationId: string; occurredAt: Date };

export class MySqlBridgeOperations implements BridgeOperations {
  constructor(private readonly options: {
    pool: Pool;
    capabilities: OperatorCapabilityProvider;
    random: BridgeRandom;
    liveChannels: { disconnect(serverId: string): boolean };
  }) {}

  authenticate(capability: string): Promise<{ operatorId: string } | null> {
    return this.options.capabilities.authenticate(capability);
  }

  async audit(entry: OperatorAuditEntry): Promise<void> {
    await withTransaction(this.options.pool, async (connection) => {
      await this.insertAudit(connection, entry);
    });
  }

  async disableServer(input: { serverId: string } & OperationContext): Promise<void> {
    await this.mutate("bridge.server.disable.v1", input.serverId, input, input.serverId, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT status FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(input.serverId)]);
      if (rows.length !== 1) throw new OperatorOperationError("operator_target_not_found");
      if (rows[0]?.status !== "disabled") {
        await connection.execute("UPDATE skymp_servers SET status = 'disabled', updated_at = ? WHERE id = ?", [input.occurredAt, uuidToBuffer(input.serverId)]);
      }
    });
  }

  async rotateServerKeyMetadata(input: { serverId: string; expectedCurrentKeyVersion: string; currentKeyVersion: string; nextKeyVersion: string | null } & OperationContext): Promise<void> {
    if (![input.expectedCurrentKeyVersion, input.currentKeyVersion].every((value) => versionPattern.test(value))
      || (input.nextKeyVersion !== null && !versionPattern.test(input.nextKeyVersion))
      || input.nextKeyVersion === input.currentKeyVersion) throw new OperatorOperationError("operator_conflict");
    await this.mutate("bridge.server.key_metadata.rotate.v1", input.serverId, input, input.serverId, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT current_key_version, next_key_version FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(input.serverId)]);
      const row = rows[0];
      if (!row) throw new OperatorOperationError("operator_target_not_found");
      if (row.current_key_version === input.currentKeyVersion && row.next_key_version === input.nextKeyVersion) return;
      if (row.current_key_version !== input.expectedCurrentKeyVersion) throw new OperatorOperationError("operator_conflict");
      await connection.execute("UPDATE skymp_servers SET current_key_version = ?, next_key_version = ?, updated_at = ? WHERE id = ?", [input.currentKeyVersion, input.nextKeyVersion, input.occurredAt, uuidToBuffer(input.serverId)]);
    });
  }

  async inspectQuarantine(input: { streamId: string } & OperationContext): Promise<{ state: "quarantined" | "closed"; deliveryAttempts: number } | null> {
    return await this.query("bridge.quarantine.inspect.v1", input.streamId, input, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT recovery_state, delivery_attempts FROM bridge_stream_recovery WHERE stream_id = ?", [uuidToBuffer(input.streamId)]);
      const row = rows[0];
      if (!row) return null;
      return { state: row.recovery_state as "quarantined" | "closed", deliveryAttempts: Number(row.delivery_attempts) };
    });
  }

  async releaseQuarantine(input: { streamId: string } & OperationContext): Promise<void> {
    await this.mutate("bridge.quarantine.release.v1", input.streamId, input, null, async (connection) => {
      const [streams] = await connection.execute<RowDataPacket[]>("SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE", [uuidToBuffer(input.streamId)]);
      if (streams.length !== 1) throw new OperatorOperationError("operator_target_not_found");
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT poisoned_event_id FROM bridge_stream_recovery
         WHERE stream_id = ? AND recovery_state = 'quarantined' FOR UPDATE`, [uuidToBuffer(input.streamId)]);
      const row = rows[0];
      if (!row) throw new OperatorOperationError("operator_target_not_found");
      const [updated] = await connection.execute<ResultSetHeader>(
        `UPDATE outbox_events SET delivery_state = 'pending', available_at = ?, delivery_attempts = 0,
           quarantined_at = NULL WHERE id = ? AND stream_id = ? AND delivery_state = 'quarantined'`,
        [input.occurredAt, row.poisoned_event_id, uuidToBuffer(input.streamId)]);
      if (updated.affectedRows !== 1) throw new OperatorOperationError("operator_conflict");
      const [removed] = await connection.execute<ResultSetHeader>("DELETE FROM bridge_stream_recovery WHERE stream_id = ? AND poisoned_event_id = ? AND recovery_state = 'quarantined'", [uuidToBuffer(input.streamId), row.poisoned_event_id]);
      if (removed.affectedRows !== 1) throw new OperatorOperationError("operator_conflict");
    });
  }

  async inspectCursor(input: { serverId: string; streamId: string } & OperationContext): Promise<{ acknowledgedSequence: string } | null> {
    return await this.query("bridge.cursor.inspect.v1", input.streamId, input, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>("SELECT acknowledged_sequence FROM event_consumer_cursors WHERE server_id = ? AND stream_id = ?", [uuidToBuffer(input.serverId), uuidToBuffer(input.streamId)]);
      return rows[0] ? { acknowledgedSequence: String(rows[0].acknowledged_sequence) } : null;
    });
  }

  async disconnectChannel(input: { serverId: string } & OperationContext): Promise<boolean> {
    const disconnected = this.options.liveChannels.disconnect(input.serverId);
    await this.audit({ phase: "outcome", outcome: disconnected ? "accepted" : "rejected", operatorId: input.operatorId,
      actionType: "bridge.channel.disconnect.v1", aggregateId: input.serverId, reason: input.reason,
      correlationId: input.correlationId, occurredAt: input.occurredAt });
    return disconnected;
  }

  private async mutate(actionType: string, aggregateId: string, context: OperationContext, serverId: string | null, operation: (connection: PoolConnection) => Promise<void>): Promise<void> {
    try {
      await withTransaction(this.options.pool, async (connection) => {
        await operation(connection);
        await this.insertAudit(connection, { phase: "outcome", outcome: "accepted", actionType, aggregateId,
          operatorId: context.operatorId, reason: context.reason, correlationId: context.correlationId,
          occurredAt: context.occurredAt }, serverId);
      });
    } catch (error) {
      const outcome = error instanceof OperatorOperationError && error.code !== "operator_operation_failed" ? "rejected" : "failed";
      await this.audit({ phase: "outcome", outcome, actionType, aggregateId, operatorId: context.operatorId,
        reason: context.reason, correlationId: context.correlationId, occurredAt: context.occurredAt }).catch(() => {});
      throw error;
    }
  }

  private async query<T>(actionType: string, aggregateId: string, context: OperationContext, operation: (connection: PoolConnection) => Promise<T>): Promise<T> {
    try {
      return await withTransaction(this.options.pool, async (connection) => {
        const result = await operation(connection);
        await this.insertAudit(connection, { phase: "outcome", outcome: result === null ? "rejected" : "accepted",
          actionType, aggregateId, operatorId: context.operatorId, reason: context.reason,
          correlationId: context.correlationId, occurredAt: context.occurredAt });
        return result;
      });
    } catch (error) {
      await this.audit({ phase: "outcome", outcome: "failed", actionType, aggregateId,
        operatorId: context.operatorId, reason: context.reason, correlationId: context.correlationId,
        occurredAt: context.occurredAt }).catch(() => {});
      throw error;
    }
  }

  private async insertAudit(connection: PoolConnection, entry: OperatorAuditEntry, serverId: string | null = null): Promise<void> {
    await connection.execute(
      `INSERT INTO gameplay_audit
       (id, server_id, account_id, character_id, operator_id, operator_phase, operator_reason,
        action_type, aggregate_type, aggregate_id, before_version, after_version, outcome, correlation_id, created_at)
       VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, 'bridge_operation', ?, NULL, NULL, ?, ?, ?)`,
      [uuidToBuffer(this.options.random.uuidV7()), serverId ? uuidToBuffer(serverId) : null, entry.operatorId,
        entry.phase, entry.reason, entry.actionType, entry.aggregateId, entry.outcome,
        uuidToBuffer(entry.correlationId), entry.occurredAt],
    );
  }
}
