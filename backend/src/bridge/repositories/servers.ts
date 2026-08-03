import type { PoolConnection } from "mysql2/promise";
import { redactedConnection } from "./boundary.js";

export type SkyMpServerStatus = "active" | "disabled" | "draining";
export type SkyMpEnvironment = "development" | "test" | "production";

export interface SkyMpServer {
  id: string;
  environment: SkyMpEnvironment;
  status: SkyMpServerStatus;
  publicName: string;
  currentKeyVersion: string;
  nextKeyVersion: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function createSkyMpServer(
  connection: PoolConnection,
  server: SkyMpServer,
): Promise<SkyMpServer> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO skymp_servers (
      id, environment, status, public_name, current_key_version, next_key_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      server.id,
      server.environment,
      server.status,
      server.publicName,
      server.currentKeyVersion,
      server.nextKeyVersion,
      server.createdAt,
      server.updatedAt,
    ],
  );
  return server;
}

export async function setSkyMpServerStatus(
  connection: PoolConnection,
  serverId: string,
  status: SkyMpServerStatus,
  updatedAt: Date,
): Promise<void> {
  connection = redactedConnection(connection);
  await connection.execute(
    "UPDATE skymp_servers SET status = ?, updated_at = ? WHERE id = ?",
    [status, updatedAt, serverId],
  );
}
