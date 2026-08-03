import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { invalidRecord, redactedConnection, requireVersionedPayload } from "./boundary.js";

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
    id: stringField(record, "id") as string,
    serverId: stringField(record, "server_id") as string,
    characterId: stringField(record, "character_id") as string,
    idempotencyKey: stringField(record, "idempotency_key") as string,
    requestDigest: stringField(record, "request_digest") as string,
    actionType: stringField(record, "action_type") as string,
    actionVersion,
    state: actionState(stringField(record, "state")),
    responseCode: stringField(record, "response_code", true),
    responsePayload: versionedPayload(record.response_payload),
    amountMinor: bigintField(record, "amount_minor"),
    correlationId: stringField(record, "correlation_id") as string,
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
      [actionRequestId],
    );
    const row = rows[0];
    return row ? actionRequestFromRow(row) : null;
  } catch (error) {
    if (error instanceof Error && error.message === "bridge_repository_invalid_record") {
      throw error;
    }
    throw new Error("bridge_repository_unavailable");
  }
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
      request.id,
      request.serverId,
      request.characterId,
      request.idempotencyKey,
      request.requestDigest,
      request.actionType,
      request.actionVersion,
      request.state,
      request.responseCode,
      request.responsePayload === null ? null : JSON.stringify(request.responsePayload),
      request.amountMinor?.toString() ?? null,
      request.correlationId,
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
  connection = redactedConnection(connection);
  requireVersionedPayload(responsePayload);
  await connection.execute(
    `UPDATE action_requests
     SET state = 'completed', response_code = ?, response_payload = ?, updated_at = ?
     WHERE id = ? AND state IN ('received', 'processing')`,
    [responseCode, JSON.stringify(responsePayload), completedAt, actionRequestId],
  );
}
