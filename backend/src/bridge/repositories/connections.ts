import type { PoolConnection } from "mysql2/promise";
import { nullableUuidBuffer, redactedConnection, uuidBuffer } from "./boundary.js";

export type GameConnectionState = "active" | "closed" | "expired";

export interface GameConnection {
  id: string;
  serverId: string;
  accountId: string;
  characterId: string;
  gameTicketId: string | null;
  actorReference: string;
  state: GameConnectionState;
  version: bigint;
  createdAt: Date;
  expiresAt: Date;
  closedAt: Date | null;
}

export async function createGameConnection(
  connection: PoolConnection,
  gameConnection: GameConnection,
): Promise<GameConnection> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO game_connections (
      id, server_id, account_id, character_id, game_ticket_id, actor_reference, state, version,
      created_at, expires_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidBuffer(gameConnection.id),
      uuidBuffer(gameConnection.serverId),
      uuidBuffer(gameConnection.accountId),
      uuidBuffer(gameConnection.characterId),
      nullableUuidBuffer(gameConnection.gameTicketId),
      gameConnection.actorReference,
      gameConnection.state,
      gameConnection.version.toString(),
      gameConnection.createdAt,
      gameConnection.expiresAt,
      gameConnection.closedAt,
    ],
  );
  return gameConnection;
}

export async function closeGameConnection(
  connection: PoolConnection,
  connectionId: string,
  closedAt: Date,
): Promise<void> {
  connection = redactedConnection(connection);
  await connection.execute(
    "UPDATE game_connections SET state = 'closed', closed_at = ?, version = version + 1 WHERE id = ? AND state = 'active'",
    [closedAt, uuidBuffer(connectionId)],
  );
}
