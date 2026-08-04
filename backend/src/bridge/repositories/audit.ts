import type { PoolConnection } from "mysql2/promise";
import { nullableUuidBuffer, redactedConnection, uuidBuffer } from "./boundary.js";

export interface GameplayAuditRecord {
  id: string;
  serverId: string | null;
  accountId: string | null;
  characterId: string | null;
  actionType: string;
  aggregateType: string;
  aggregateId: string | null;
  beforeVersion: bigint | null;
  afterVersion: bigint | null;
  outcome: "accepted" | "rejected" | "failed";
  correlationId: string;
  createdAt: Date;
}

export async function recordGameplayAudit(
  connection: PoolConnection,
  audit: GameplayAuditRecord,
): Promise<GameplayAuditRecord> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO gameplay_audit (
      id, server_id, account_id, character_id, action_type, aggregate_type, aggregate_id,
      before_version, after_version, outcome, correlation_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(audit.id),
      nullableUuidBuffer(audit.serverId),
      nullableUuidBuffer(audit.accountId),
      nullableUuidBuffer(audit.characterId),
      audit.actionType,
      audit.aggregateType,
      audit.aggregateId,
      audit.beforeVersion?.toString() ?? null,
      audit.afterVersion?.toString() ?? null,
      audit.outcome,
      uuidBuffer(audit.correlationId),
      audit.createdAt,
    ],
  );
  return audit;
}
