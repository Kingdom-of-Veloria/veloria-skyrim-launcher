import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { BridgeRepositoryError, redactedConnection, repositoryOperation, uuidBuffer, uuidString } from "./boundary.js";

const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export type WorldCellRepositoryErrorCode = "request_invalid" | "permission_denied" | "conflict" | "temporarily_unavailable";

export class WorldCellRepositoryError extends Error {
  constructor(
    readonly code: WorldCellRepositoryErrorCode,
    readonly constraint?: "world_cell_idempotency",
  ) {
    super(code);
    this.name = "WorldCellRepositoryError";
  }
}

export interface WorldZoneAuthority {
  id: string;
  key: string;
  definitionVersion: bigint;
}

export interface WorldCellAuthority {
  zone: WorldZoneAuthority;
  id: string;
  key: string;
  definitionVersion: bigint;
}

export interface WorldCellLease {
  cellId: string;
  zoneId: string;
  holderServerId: string;
  /** Intentionally redacted. Services requiring the credential use lockWorldCellLeaseCredential. */
  leaseId: "[redacted]";
  fencingToken: bigint;
  acquiredAt: Date;
  renewedAt: Date;
  expiresAt: Date;
}

export interface WorldCellLeaseCredential extends Omit<WorldCellLease, "leaseId"> {
  leaseId: string;
}

export interface WorldObjectState {
  objectDefinitionId: string;
  cellId: string;
  objectKey?: string;
  definitionVersion?: bigint;
  stateKey: string;
  objectVersion: bigint;
  updatedAt: Date;
}

export type StoredWorldCellCommandType =
  | "world-cell.acquire-lease.v1"
  | "world-cell.renew-lease.v1"
  | "world-cell.mutate-object-state.v1";

export interface StoredWorldCellCommand {
  id: string;
  serverId: string;
  idempotencyKey: string;
  requestDigest: Buffer;
  commandType: StoredWorldCellCommandType;
  commandVersion: 1;
  cellId: string;
  correlationId: string;
  state: "received" | "completed" | "rejected";
  httpStatus: number | null;
  responseCode: string | null;
  responseBody: Buffer | null;
  responseDigest: Buffer | null;
  receivedAt: Date;
  completedAt: Date | null;
}

function unavailable(): never {
  throw new WorldCellRepositoryError("temporarily_unavailable");
}

function permissionDenied(): never {
  throw new WorldCellRepositoryError("permission_denied");
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

function binaryId(value: unknown): string {
  try {
    return uuidString(value);
  } catch {
    return unavailable();
  }
}

function strictDecimal(value: unknown, minimum = 0n): bigint {
  if ((typeof value !== "string" && typeof value !== "bigint" && typeof value !== "number") || !/^(0|[1-9][0-9]*)$/u.test(String(value))) {
    return unavailable();
  }
  const parsed = BigInt(value);
  if (parsed < minimum || parsed > maximumUnsignedBigInt) return unavailable();
  return parsed;
}

function strictBuffer(value: unknown, length: number): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== length) return unavailable();
  return Buffer.from(value);
}

function strictCommandType(value: unknown): StoredWorldCellCommandType {
  if (value === "world-cell.acquire-lease.v1" || value === "world-cell.renew-lease.v1" || value === "world-cell.mutate-object-state.v1") {
    return value;
  }
  return unavailable();
}

function repositoryFailure(error: unknown): never {
  if (error instanceof WorldCellRepositoryError) throw error;
  if (error instanceof BridgeRepositoryError) {
    if (error.code === "bridge_repository_conflict" && error.constraint === "world_cell_idempotency") {
      throw new WorldCellRepositoryError("conflict", "world_cell_idempotency");
    }
    throw new WorldCellRepositoryError("temporarily_unavailable");
  }
  throw new WorldCellRepositoryError("temporarily_unavailable");
}

async function worldCellOperation<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    return repositoryFailure(error);
  }
}

export function decodeWorldCellLease(row: Record<string, unknown>): WorldCellLease {
  if (!validDate(row.acquired_at) || !validDate(row.renewed_at) || !validDate(row.expires_at)) return unavailable();
  binaryId(row.lease_id);
  return {
    cellId: binaryId(row.cell_id),
    zoneId: binaryId(row.zone_id),
    holderServerId: binaryId(row.holder_server_id),
    leaseId: "[redacted]",
    fencingToken: strictDecimal(row.fencing_token, 1n),
    acquiredAt: row.acquired_at,
    renewedAt: row.renewed_at,
    expiresAt: row.expires_at,
  };
}

function decodeWorldCellLeaseCredential(row: RowDataPacket): WorldCellLeaseCredential {
  const lease = decodeWorldCellLease(row);
  return { ...lease, leaseId: binaryId(row.lease_id) };
}

export function decodeWorldObjectState(row: Record<string, unknown>): WorldObjectState {
  if (!validDate(row.updated_at) || typeof row.state_key !== "string") return unavailable();
  const decoded: WorldObjectState = {
    objectDefinitionId: binaryId(row.object_definition_id),
    cellId: binaryId(row.cell_id),
    stateKey: row.state_key,
    objectVersion: strictDecimal(row.object_version, 1n),
    updatedAt: row.updated_at,
  };
  if (row.object_key !== undefined) {
    if (typeof row.object_key !== "string") return unavailable();
    decoded.objectKey = row.object_key;
  }
  if (row.definition_version !== undefined) decoded.definitionVersion = strictDecimal(row.definition_version, 1n);
  return decoded;
}

function hasCapability(value: unknown, capability: string): boolean {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
      (parsed as { version?: unknown }).version === 1 && Array.isArray((parsed as { allowed?: unknown }).allowed) &&
      (parsed as { allowed: unknown[] }).allowed.every((item) => typeof item === "string") &&
      (parsed as { allowed: string[] }).allowed.includes(capability);
  } catch {
    return false;
  }
}

export async function lockWorldCellAuthority(
  suppliedConnection: PoolConnection,
  input: { serverId: string; environment: string; requiredCapability: "world-cells.lease" | "world-cells.mutate"; zoneKey?: string; cellKey?: string; cellId?: string },
): Promise<WorldCellAuthority> {
  const connection = redactedConnection(suppliedConnection);
  try {
    const [serverRows] = await connection.execute<RowDataPacket[]>(
      "SELECT id, environment, status, capabilities FROM skymp_servers WHERE id = ? LIMIT 1 LOCK IN SHARE MODE",
      [uuidBuffer(input.serverId)],
    );
    const server = serverRows[0];
    if (!server || binaryId(server.id) !== input.serverId || server.status !== "active" || server.environment !== input.environment ||
      !hasCapability(server.capabilities, input.requiredCapability)) return permissionDenied();

    const byKey = input.zoneKey !== undefined && input.cellKey !== undefined && input.cellId === undefined;
    const byId = input.cellId !== undefined && input.zoneKey === undefined && input.cellKey === undefined;
    if (!byKey && !byId) throw new WorldCellRepositoryError("request_invalid");
    let zoneRows: RowDataPacket[];
    if (byKey) {
      [zoneRows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, zone_key, definition_version, status FROM world_zones WHERE zone_key = ? LIMIT 1 LOCK IN SHARE MODE",
        [input.zoneKey as string],
      );
    } else {
      const [cellHintRows] = await connection.execute<RowDataPacket[]>(
        "SELECT zone_id FROM world_cells WHERE id = ? LIMIT 1",
        [uuidBuffer(input.cellId as string)],
      );
      if (!cellHintRows[0]) return permissionDenied();
      [zoneRows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, zone_key, definition_version, status FROM world_zones WHERE id = ? LIMIT 1 LOCK IN SHARE MODE",
        [uuidBuffer(binaryId(cellHintRows[0].zone_id))],
      );
    }
    const zone = zoneRows[0];
    if (!zone || zone.status !== "active") return permissionDenied();
    const zoneId = binaryId(zone.id);
    const [membershipRows] = await connection.execute<RowDataPacket[]>(
      "SELECT zone_id, server_id, status FROM world_zone_server_memberships WHERE zone_id = ? AND server_id = ? LIMIT 1 LOCK IN SHARE MODE",
      [uuidBuffer(zoneId), uuidBuffer(input.serverId)],
    );
    const membership = membershipRows[0];
    if (!membership || membership.status !== "active" || binaryId(membership.zone_id) !== zoneId || binaryId(membership.server_id) !== input.serverId) {
      return permissionDenied();
    }
    let cellRows: RowDataPacket[];
    if (byKey) {
      [cellRows] = await connection.execute<RowDataPacket[]>(
        `SELECT id, zone_id, cell_key, definition_version, status FROM world_cells
         WHERE zone_id = ? AND cell_key = ? LIMIT 1 FOR UPDATE`,
        [uuidBuffer(zoneId), input.cellKey as string],
      );
    } else {
      [cellRows] = await connection.execute<RowDataPacket[]>(
        "SELECT id, zone_id, cell_key, definition_version, status FROM world_cells WHERE id = ? LIMIT 1 FOR UPDATE",
        [uuidBuffer(input.cellId as string)],
      );
    }
    const cell = cellRows[0];
    if (!cell || cell.status !== "active" || binaryId(cell.zone_id) !== zoneId) return permissionDenied();
    return {
      zone: { id: zoneId, key: String(zone.zone_key), definitionVersion: strictDecimal(zone.definition_version, 1n) },
      id: binaryId(cell.id),
      key: String(cell.cell_key),
      definitionVersion: strictDecimal(cell.definition_version, 1n),
    };
  } catch (error) {
    return repositoryFailure(error);
  }
}

export async function lockOrCreateWorldCellLease(
  suppliedConnection: PoolConnection,
  input: { cellId: string; zoneId: string; serverId: string; leaseId: string },
): Promise<{ lease: WorldCellLeaseCredential; created: boolean }> {
  const connection = redactedConnection(suppliedConnection);
  return worldCellOperation(async () => {
    let [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT cell_id, zone_id, holder_server_id, lease_id, fencing_token, acquired_at, renewed_at, expires_at
       FROM world_cell_leases WHERE cell_id = ? LIMIT 1 FOR UPDATE`,
      [uuidBuffer(input.cellId)],
    );
    if (rows.length === 0) {
      await connection.execute(
        `INSERT INTO world_cell_leases (cell_id, zone_id, holder_server_id, lease_id, fencing_token, acquired_at, renewed_at, expires_at)
         VALUES (?, ?, ?, ?, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND))`,
        [uuidBuffer(input.cellId), uuidBuffer(input.zoneId), uuidBuffer(input.serverId), uuidBuffer(input.leaseId)],
      );
      [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT cell_id, zone_id, holder_server_id, lease_id, fencing_token, acquired_at, renewed_at, expires_at
         FROM world_cell_leases WHERE cell_id = ? LIMIT 1 FOR UPDATE`,
        [uuidBuffer(input.cellId)],
      );
      if (!rows[0]) return unavailable();
      return { lease: decodeWorldCellLeaseCredential(rows[0]), created: true };
    }
    if (!rows[0]) return unavailable();
    return { lease: decodeWorldCellLeaseCredential(rows[0]), created: false };
  });
}

export async function lockWorldCellState(suppliedConnection: PoolConnection, cellId: string): Promise<bigint> {
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    "SELECT cell_id, revision FROM world_cell_states WHERE cell_id = ? LIMIT 1 FOR UPDATE",
    [uuidBuffer(cellId)],
  );
  if (!rows[0] || binaryId(rows[0].cell_id) !== cellId) return unavailable();
  return strictDecimal(rows[0].revision);
}

export async function lockWorldObjectState(
  suppliedConnection: PoolConnection,
  input: { cellId: string; objectDefinitionId: string; targetStateKey: string },
): Promise<{ object: WorldObjectState | null; targetAllowed: boolean; active: boolean }> {
  const connection = redactedConnection(suppliedConnection);
  const [definitionRows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, cell_id, object_key, definition_version, status FROM world_object_definitions
     WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.objectDefinitionId)],
  );
  const definition = definitionRows[0];
  if (!definition || binaryId(definition.cell_id) !== input.cellId) {
    return { object: null, targetAllowed: false, active: false };
  }
  const [allowedRows] = await connection.execute<RowDataPacket[]>(
    `SELECT object_definition_id, state_key FROM world_object_allowed_states
     WHERE object_definition_id = ? AND state_key = ? LIMIT 1 LOCK IN SHARE MODE`,
    [uuidBuffer(input.objectDefinitionId), input.targetStateKey],
  );
  const [stateRows] = await connection.execute<RowDataPacket[]>(
    `SELECT object_definition_id, cell_id, state_key, object_version, updated_at FROM world_object_states
     WHERE object_definition_id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(input.objectDefinitionId)],
  );
  if (!stateRows[0]) return unavailable();
  return {
    object: { ...decodeWorldObjectState(stateRows[0]), objectKey: String(definition.object_key), definitionVersion: strictDecimal(definition.definition_version, 1n) },
    targetAllowed: allowedRows.length === 1,
    active: definition.status === "active",
  };
}

export async function listWorldCellSnapshotObjects(
  suppliedConnection: PoolConnection,
  cellId: string,
  limit = 2_049,
): Promise<WorldObjectState[]> {
  const [rows] = await redactedConnection(suppliedConnection).execute<RowDataPacket[]>(
    `SELECT definition.id AS object_definition_id, definition.cell_id, definition.object_key,
       definition.definition_version, state.state_key, state.object_version, state.updated_at
     FROM world_object_definitions definition
     LEFT JOIN world_object_states state ON state.object_definition_id = definition.id AND state.cell_id = definition.cell_id
     WHERE definition.cell_id = ? AND definition.status = 'active'
     ORDER BY definition.id LIMIT ? FOR UPDATE`,
    [uuidBuffer(cellId), limit],
  );
  return rows.map(decodeWorldObjectState);
}

export interface CreateWorldCellCommandInput {
  id: string; serverId: string; idempotencyKey: string; requestDigest: Uint8Array;
  commandType: StoredWorldCellCommandType; commandVersion: 1; cellId: string; correlationId: string; receivedAt: Date;
}

export async function createWorldCellCommand(connection: PoolConnection, input: CreateWorldCellCommandInput): Promise<void> {
  try {
    await redactedConnection(connection).execute(
      `INSERT INTO world_cell_commands (
        id, server_id, idempotency_key, request_digest, command_type, command_version, cell_id, correlation_id,
        state, http_status, response_code, response_body, response_digest, received_at, completed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', NULL, NULL, NULL, NULL, ?, NULL, ?)`,
      [uuidBuffer(input.id), uuidBuffer(input.serverId), uuidBuffer(input.idempotencyKey), strictBuffer(input.requestDigest, 32),
        input.commandType, input.commandVersion, uuidBuffer(input.cellId), uuidBuffer(input.correlationId), input.receivedAt, input.receivedAt],
    );
  } catch (error) {
    return repositoryFailure(error);
  }
}

function decodeStoredCommand(row: RowDataPacket): StoredWorldCellCommand {
  const state = row.state;
  if (state !== "received" && state !== "completed" && state !== "rejected") return unavailable();
  if (!validDate(row.received_at) || (row.completed_at !== null && !validDate(row.completed_at))) return unavailable();
  const commandVersion = Number(row.command_version);
  if (commandVersion !== 1) return unavailable();
  const finalized = state !== "received";
  if (finalized !== (row.http_status !== null && typeof row.response_code === "string" && row.response_body instanceof Uint8Array && row.response_digest instanceof Uint8Array && row.completed_at instanceof Date)) return unavailable();
  return {
    id: binaryId(row.id), serverId: binaryId(row.server_id), idempotencyKey: binaryId(row.idempotency_key),
    requestDigest: strictBuffer(row.request_digest, 32), commandType: strictCommandType(row.command_type), commandVersion: 1,
    cellId: binaryId(row.cell_id), correlationId: binaryId(row.correlation_id), state,
    httpStatus: row.http_status === null ? null : Number(row.http_status), responseCode: row.response_code === null ? null : String(row.response_code),
    responseBody: row.response_body === null ? null : Buffer.from(row.response_body as Uint8Array),
    responseDigest: row.response_digest === null ? null : strictBuffer(row.response_digest, 32),
    receivedAt: row.received_at, completedAt: row.completed_at as Date | null,
  };
}

export async function findWorldCellCommand(
  source: PoolConnection | Pick<Pool, "execute">,
  input: { serverId: string; idempotencyKey: string; lock?: boolean },
): Promise<StoredWorldCellCommand | null> {
  const [rows] = await repositoryOperation(() => source.execute<RowDataPacket[]>(
    `SELECT id, server_id, idempotency_key, request_digest, command_type, command_version, cell_id, correlation_id,
       state, http_status, response_code, response_body, response_digest, received_at, completed_at
     FROM world_cell_commands WHERE server_id = ? AND idempotency_key = ? LIMIT 1${input.lock ? " FOR UPDATE" : ""}`,
    [uuidBuffer(input.serverId), uuidBuffer(input.idempotencyKey)],
  ));
  try {
    return rows[0] ? decodeStoredCommand(rows[0]) : null;
  } catch (error) {
    return repositoryFailure(error);
  }
}

export async function finalizeWorldCellCommand(
  connection: PoolConnection,
  input: { id: string; state: "completed" | "rejected"; httpStatus: number; responseCode: string; responseBody: Uint8Array; responseDigest: Uint8Array; completedAt: Date },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `UPDATE world_cell_commands SET state = ?, http_status = ?, response_code = ?, response_body = ?, response_digest = ?,
       completed_at = ?, updated_at = ? WHERE id = ? AND state = 'received'`,
    [input.state, input.httpStatus, input.responseCode, Buffer.from(input.responseBody), strictBuffer(input.responseDigest, 32),
      input.completedAt, input.completedAt, uuidBuffer(input.id)],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function updateWorldCellLease(
  connection: PoolConnection,
  input: { cellId: string; previousLeaseId: string; previousFencingToken: bigint; serverId: string; leaseId: string; fencingToken: bigint; acquiredAt: Date; renewedAt: Date },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `UPDATE world_cell_leases SET holder_server_id = ?, lease_id = ?, fencing_token = ?, acquired_at = ?, renewed_at = ?,
       expires_at = DATE_ADD(?, INTERVAL 30 SECOND)
     WHERE cell_id = ? AND lease_id = ? AND fencing_token = ?`,
    [uuidBuffer(input.serverId), uuidBuffer(input.leaseId), input.fencingToken.toString(), input.acquiredAt, input.renewedAt,
      input.renewedAt, uuidBuffer(input.cellId), uuidBuffer(input.previousLeaseId), input.previousFencingToken.toString()],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function renewWorldCellLease(
  connection: PoolConnection,
  input: { cellId: string; leaseId: string; fencingToken: bigint; serverId: string; renewedAt: Date },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `UPDATE world_cell_leases SET renewed_at = ?, expires_at = DATE_ADD(?, INTERVAL 30 SECOND)
     WHERE cell_id = ? AND holder_server_id = ? AND lease_id = ? AND fencing_token = ? AND expires_at > ?`,
    [input.renewedAt, input.renewedAt, uuidBuffer(input.cellId), uuidBuffer(input.serverId), uuidBuffer(input.leaseId),
      input.fencingToken.toString(), input.renewedAt],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function deleteInitialWorldCellLease(
  connection: PoolConnection,
  input: { cellId: string; leaseId: string; serverId: string },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `DELETE FROM world_cell_leases
     WHERE cell_id = ? AND lease_id = ? AND holder_server_id = ? AND fencing_token = 1`,
    [uuidBuffer(input.cellId), uuidBuffer(input.leaseId), uuidBuffer(input.serverId)],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function updateWorldObjectState(
  connection: PoolConnection,
  input: { objectDefinitionId: string; cellId: string; fromStateKey: string; toStateKey: string; beforeObjectVersion: bigint; afterObjectVersion: bigint; at: Date },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    `UPDATE world_object_states SET state_key = ?, object_version = ?, updated_at = ?
     WHERE object_definition_id = ? AND cell_id = ? AND state_key = ? AND object_version = ?`,
    [input.toStateKey, input.afterObjectVersion.toString(), input.at, uuidBuffer(input.objectDefinitionId), uuidBuffer(input.cellId),
      input.fromStateKey, input.beforeObjectVersion.toString()],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function updateWorldCellRevision(
  connection: PoolConnection,
  input: { cellId: string; beforeCellRevision: bigint; afterCellRevision: bigint; at: Date },
): Promise<void> {
  const [result] = await redactedConnection(connection).execute<ResultSetHeader>(
    "UPDATE world_cell_states SET revision = ?, updated_at = ? WHERE cell_id = ? AND revision = ?",
    [input.afterCellRevision.toString(), input.at, uuidBuffer(input.cellId), input.beforeCellRevision.toString()],
  );
  if (result.affectedRows !== 1) return unavailable();
}

export async function appendWorldObjectStateChange(
  connection: PoolConnection,
  input: { id: string; commandId: string; cellId: string; objectDefinitionId: string; serverId: string; fencingToken: bigint;
    fromStateKey: string; toStateKey: string; objectVersionBefore: bigint; objectVersionAfter: bigint; cellRevision: bigint;
    correlationId: string; createdAt: Date },
): Promise<void> {
  await redactedConnection(connection).execute(
    `INSERT INTO world_object_state_changes (
      id, command_id, cell_id, object_definition_id, server_id, fencing_token, from_state_key, to_state_key,
      object_version_before, object_version_after, cell_revision, correlation_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [uuidBuffer(input.id), uuidBuffer(input.commandId), uuidBuffer(input.cellId), uuidBuffer(input.objectDefinitionId),
      uuidBuffer(input.serverId), input.fencingToken.toString(), input.fromStateKey, input.toStateKey,
      input.objectVersionBefore.toString(), input.objectVersionAfter.toString(), input.cellRevision.toString(),
      uuidBuffer(input.correlationId), input.createdAt],
  );
}

export async function databaseTime(connection: PoolConnection): Promise<Date> {
  const [rows] = await redactedConnection(connection).execute<RowDataPacket[]>("SELECT UTC_TIMESTAMP(6) AS now");
  const now = rows[0]?.now;
  if (!validDate(now)) return unavailable();
  return now;
}

export async function lockWorldCellLeaseCredential(connection: PoolConnection, cellId: string): Promise<WorldCellLeaseCredential | null> {
  const [rows] = await redactedConnection(connection).execute<RowDataPacket[]>(
    `SELECT cell_id, zone_id, holder_server_id, lease_id, fencing_token, acquired_at, renewed_at, expires_at
     FROM world_cell_leases WHERE cell_id = ? LIMIT 1 FOR UPDATE`,
    [uuidBuffer(cellId)],
  );
  return rows[0] ? decodeWorldCellLeaseCredential(rows[0]) : null;
}
