import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  BridgeRepositoryError,
  invalidRecord,
  redactedConnection,
  requireVersionedPayload,
  uuidBuffer,
  uuidString,
} from "./boundary.js";

export type ActionRequestState = "received" | "processing" | "completed" | "rejected" | "failed";
export type VersionedPayload = { version: number; [key: string]: unknown };

export interface ActionRequest {
  id: string;
  serverId: string;
  characterId: string;
  idempotencyKey: string;
  requestDigest: string;
  actionType: string;
  actionVersion: number;
  state: ActionRequestState;
  responseCode: string | null;
  responsePayload: VersionedPayload | null;
  amountMinor: bigint | null;
  correlationId: string;
  createdAt: Date;
  updatedAt: Date;
}

function stringField(row: Record<string, unknown>, name: string, nullable = false): string | null {
  const value = row[name];
  if (value === null && nullable) {
    return null;
  }
  if (typeof value !== "string") {
    return invalidRecord();
  }
  return value;
}

function dateField(row: Record<string, unknown>, name: string): Date {
  const value = row[name];
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    return invalidRecord();
  }
  return value;
}

function bigintField(row: Record<string, unknown>, name: string): bigint | null {
  const value = row[name];
  if (value === null) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    return invalidRecord();
  }
  try {
    return BigInt(value);
  } catch {
    return invalidRecord();
  }
}

function versionedPayload(value: unknown): VersionedPayload | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return invalidRecord();
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      parsed === null ||
      Array.isArray(parsed) ||
      typeof parsed !== "object" ||
      !Number.isSafeInteger((parsed as { version?: unknown }).version) ||
      (parsed as { version: number }).version < 1
    ) {
      return invalidRecord();
    }
    return requireVersionedPayload(parsed);
  } catch {
    return invalidRecord();
  }
}

function actionState(value: string | null): ActionRequestState {
  if (value === "received" || value === "processing" || value === "completed" || value === "rejected" || value === "failed") {
    return value;
  }
  return invalidRecord();
}

function actionRequestFromRow(row: RowDataPacket): ActionRequest {
  const record = row as Record<string, unknown>;
  const actionVersion = record.action_version;
  if (typeof actionVersion !== "number" || !Number.isSafeInteger(actionVersion) || actionVersion < 1) {
    return invalidRecord();
  }
  return {
    id: uuidString(record.id),
    serverId: uuidString(record.server_id),
    characterId: uuidString(record.character_id),
    idempotencyKey: uuidString(record.idempotency_key),
    requestDigest: stringField(record, "request_digest") as string,
    actionType: stringField(record, "action_type") as string,
    actionVersion,
    state: actionState(stringField(record, "state")),
    responseCode: stringField(record, "response_code", true),
    responsePayload: versionedPayload(record.response_payload),
    amountMinor: bigintField(record, "amount_minor"),
    correlationId: uuidString(record.correlation_id),
    createdAt: dateField(record, "created_at"),
    updatedAt: dateField(record, "updated_at"),
  };
}

export async function findActionRequest(
  connection: PoolConnection,
  actionRequestId: string,
): Promise<ActionRequest | null> {
  connection = redactedConnection(connection);
  try {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id, server_id, character_id, idempotency_key, HEX(request_digest) AS request_digest,
        action_type, action_version, state, response_code, response_payload, amount_minor,
        correlation_id, created_at, updated_at
       FROM action_requests WHERE id = ?`,
      [uuidBuffer(actionRequestId)],
    );
    const row = rows[0];
    return row ? actionRequestFromRow(row) : null;
  } catch (error) {
    if (error instanceof BridgeRepositoryError) {
      throw error;
    }
    throw error;
  }
}

export async function actionRequestExists(
  suppliedConnection: Pool | PoolConnection,
  serverId: string,
  idempotencyKey: string,
): Promise<boolean> {
  const connection = redactedConnection(suppliedConnection as PoolConnection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT 1 AS present FROM action_requests WHERE server_id = ? AND idempotency_key = ? LIMIT 1",
    [uuidBuffer(serverId), uuidBuffer(idempotencyKey)],
  );
  return rows.length === 1 && Number(rows[0]?.present) === 1;
}

export async function createActionRequest(
  connection: PoolConnection,
  request: ActionRequest,
): Promise<ActionRequest> {
  connection = redactedConnection(connection);
  if (request.responsePayload !== null) {
    requireVersionedPayload(request.responsePayload);
  }
  await connection.execute(
    `INSERT INTO action_requests (
      id, server_id, character_id, idempotency_key, request_digest, action_type, action_version,
      state, response_code, response_payload, amount_minor, correlation_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, UNHEX(?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(request.id),
      uuidBuffer(request.serverId),
      uuidBuffer(request.characterId),
      uuidBuffer(request.idempotencyKey),
      request.requestDigest,
      request.actionType,
      request.actionVersion,
      request.state,
      request.responseCode,
      request.responsePayload === null ? null : JSON.stringify(request.responsePayload),
      request.amountMinor?.toString() ?? null,
      uuidBuffer(request.correlationId),
      request.createdAt,
      request.updatedAt,
    ],
  );
  return request;
}

export async function completeActionRequest(
  connection: PoolConnection,
  actionRequestId: string,
  responseCode: string,
  responsePayload: VersionedPayload,
  completedAt: Date,
): Promise<void> {
  return finalizeActionRequest(connection, actionRequestId, "completed", responseCode, responsePayload, completedAt);
}

export async function rejectActionRequest(
  connection: PoolConnection,
  actionRequestId: string,
  responseCode: string,
  responsePayload: VersionedPayload,
  rejectedAt: Date,
): Promise<void> {
  return finalizeActionRequest(connection, actionRequestId, "rejected", responseCode, responsePayload, rejectedAt);
}

async function finalizeActionRequest(
  connection: PoolConnection,
  actionRequestId: string,
  state: "completed" | "rejected",
  responseCode: string,
  responsePayload: VersionedPayload,
  completedAt: Date,
): Promise<void> {
  connection = redactedConnection(connection);
  requireVersionedPayload(responsePayload);
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE action_requests
     SET state = ?, response_code = ?, response_payload = ?, updated_at = ?
     WHERE id = ? AND state IN ('received', 'processing')`,
    [state, responseCode, JSON.stringify(responsePayload), completedAt, uuidBuffer(actionRequestId)],
  );
  if (result.affectedRows !== 1) {
    throw new BridgeRepositoryError("bridge_repository_invalid_record");
  }
}
