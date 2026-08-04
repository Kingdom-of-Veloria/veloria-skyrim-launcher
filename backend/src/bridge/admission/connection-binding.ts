import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { uuidToBuffer } from "../../db/uuid.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import { createSecurityNonce } from "../repositories/nonces.js";

export class ConnectionBindingError extends Error {
  constructor(readonly code: "connection_not_found" | "connection_unavailable") {
    super(code);
    this.name = "ConnectionBindingError";
  }
}

export interface CloseSkyMpConnectionInput {
  bindingId: string;
  server: AuthenticatedSkyMpServer;
}

function databaseCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function requireSecurityContext(server: AuthenticatedSkyMpServer, now: Date): void {
  if (
    !(server.nonceDigest instanceof Uint8Array) || server.nonceDigest.byteLength !== 32 ||
    !(server.nonceExpiresAt instanceof Date) || Number.isNaN(server.nonceExpiresAt.getTime()) ||
    server.nonceExpiresAt.getTime() <= now.getTime()
  ) {
    throw new ConnectionBindingError("connection_unavailable");
  }
}

async function closeInTransaction(
  connection: PoolConnection,
  input: CloseSkyMpConnectionInput,
  clock: BridgeClock,
  random: BridgeRandom,
): Promise<void> {
  const [serverRows] = await connection.execute<RowDataPacket[]>(
    `SELECT environment, status FROM skymp_servers
     WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidToBuffer(input.server.id)],
  );
  const server = serverRows[0];
  if (
    serverRows.length !== 1 || !server || server.status !== "active" ||
    server.environment !== input.server.environment
  ) {
    throw new ConnectionBindingError("connection_unavailable");
  }

  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT state FROM game_connections FORCE INDEX (ix_game_connections_server_id)
     WHERE server_id = ? AND id = ? LIMIT 1 FOR UPDATE`,
    [uuidToBuffer(input.server.id), uuidToBuffer(input.bindingId)],
  );
  if (rows.length !== 1 || !rows[0]) throw new ConnectionBindingError("connection_not_found");
  const state = rows[0].state;
  if (state !== "active" && state !== "closed" && state !== "expired") {
    throw new ConnectionBindingError("connection_unavailable");
  }

  const transactionNow = clock.now();
  if (!(transactionNow instanceof Date) || Number.isNaN(transactionNow.getTime())) {
    throw new ConnectionBindingError("connection_unavailable");
  }
  requireSecurityContext(input.server, transactionNow);

  await createSecurityNonce(connection, {
    id: random.uuidV7(),
    serverId: input.server.id,
    nonceDigest: input.server.nonceDigest,
    expiresAt: input.server.nonceExpiresAt,
    createdAt: transactionNow,
  });
  if (state !== "active") return;
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE game_connections
     SET state = 'closed', closed_at = ?, version = version + 1
     WHERE id = ? AND server_id = ? AND state = 'active'`,
    [transactionNow, uuidToBuffer(input.bindingId), uuidToBuffer(input.server.id)],
  );
  if (result.affectedRows !== 1) throw new ConnectionBindingError("connection_unavailable");
}

export async function closeOwnedSkyMpConnection(options: {
  pool: Pool;
  clock: BridgeClock;
  random: BridgeRandom;
}, input: CloseSkyMpConnectionInput): Promise<void> {
  const startedAt = options.clock.now();
  if (!(startedAt instanceof Date) || Number.isNaN(startedAt.getTime())) {
    throw new ConnectionBindingError("connection_unavailable");
  }
  requireSecurityContext(input.server, startedAt);
  try {
    await withTransaction(
      options.pool,
      (connection) => closeInTransaction(connection, input, options.clock, options.random),
    );
  } catch (error) {
    if (error instanceof ConnectionBindingError) throw error;
    if (databaseCode(error) === "ER_DUP_ENTRY") {
      throw new ConnectionBindingError("connection_unavailable");
    }
    throw new ConnectionBindingError("connection_unavailable");
  }
}
