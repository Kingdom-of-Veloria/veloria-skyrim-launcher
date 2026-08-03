import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { invalidRecord, redactedConnection, repositoryOperation } from "./boundary.js";

export type SkyMpServerStatus = "active" | "disabled" | "draining";
export type SkyMpEnvironment = "development" | "test" | "production";

export interface SkyMpServer {
  id: string;
  environment: SkyMpEnvironment;
  status: SkyMpServerStatus;
  publicName: string;
  currentKeyVersion: string;
  nextKeyVersion: string | null;
  capabilities: readonly string[];
  createdAt: Date;
  updatedAt: Date;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const capabilityPattern = /^[a-z][a-z0-9._-]{0,63}$/;

function parseCapabilities(value: unknown): readonly string[] {
  let parsed: unknown;
  try {
    parsed = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    return invalidRecord();
  }
  if (
    typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
    Object.keys(parsed).sort().join(",") !== "allowed,version" ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { allowed?: unknown }).allowed)
  ) {
    return invalidRecord();
  }
  const allowed = (parsed as { allowed: unknown[] }).allowed;
  if (
    allowed.length > 64 ||
    allowed.some((capability) => typeof capability !== "string" || !capabilityPattern.test(capability)) ||
    new Set(allowed).size !== allowed.length
  ) {
    return invalidRecord();
  }
  return Object.freeze([...(allowed as string[])]);
}

function decodeServer(row: RowDataPacket): SkyMpServer {
  const environment = row.environment;
  const status = row.status;
  const nextKeyVersion = row.next_key_version;
  if (
    typeof row.id !== "string" || !uuidPattern.test(row.id) ||
    !["development", "test", "production"].includes(environment) ||
    !["active", "disabled", "draining"].includes(status) ||
    typeof row.public_name !== "string" || row.public_name.length < 1 || row.public_name.length > 128 ||
    typeof row.current_key_version !== "string" || !versionPattern.test(row.current_key_version) ||
    (nextKeyVersion !== null && (typeof nextKeyVersion !== "string" || !versionPattern.test(nextKeyVersion))) ||
    nextKeyVersion === row.current_key_version ||
    !(row.created_at instanceof Date) || !(row.updated_at instanceof Date)
  ) {
    return invalidRecord();
  }
  return {
    id: row.id,
    environment: environment as SkyMpEnvironment,
    status: status as SkyMpServerStatus,
    publicName: row.public_name,
    currentKeyVersion: row.current_key_version,
    nextKeyVersion,
    capabilities: parseCapabilities(row.capabilities),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createSkyMpServer(
  connection: PoolConnection,
  server: SkyMpServer,
): Promise<SkyMpServer> {
  connection = redactedConnection(connection);
  await connection.execute(
    `INSERT INTO skymp_servers (
      id, environment, status, public_name, current_key_version, next_key_version, capabilities,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      server.id,
      server.environment,
      server.status,
      server.publicName,
      server.currentKeyVersion,
      server.nextKeyVersion,
      JSON.stringify({ version: 1, allowed: parseCapabilities({ version: 1, allowed: server.capabilities }) }),
      server.createdAt,
      server.updatedAt,
    ],
  );
  return server;
}

export async function findSkyMpServer(
  connection: PoolConnection,
  serverId: string,
): Promise<SkyMpServer | null> {
  connection = redactedConnection(connection);
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, environment, status, public_name, current_key_version, next_key_version,
            capabilities, created_at, updated_at
     FROM skymp_servers WHERE id = ? LIMIT 1`,
    [serverId],
  );
  const row = rows[0];
  return row ? decodeServer(row) : null;
}

export class MySqlSkyMpServerMetadataProvider {
  constructor(private readonly pool: Pick<Pool, "getConnection">) {}

  async findServerById(serverId: string): Promise<SkyMpServer | null> {
    const connection = await repositoryOperation(() => this.pool.getConnection());
    try {
      return await findSkyMpServer(connection, serverId);
    } finally {
      connection.release();
    }
  }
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
