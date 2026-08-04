import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { AuthenticatedSkyMpServer, SkyMpServerMetadataProvider } from "./hmac.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";

export type BridgeEnvironment = "development" | "test" | "production";
export type ChannelScope = "events:read" | "events:ack";

const channelScopes = Object.freeze(["events:read", "events:ack"] as const);
const credentialPattern = /^[A-Za-z0-9_-]{43}$/u;
const digestDomain = "veloria:bridge-channel:v1\0";

export interface ChannelCredentialRecord {
  id: string;
  serverId: string;
  environment: BridgeEnvironment;
  scopes: readonly ChannelScope[];
  credentialDigest: Uint8Array;
  keyVersion: "sha256-v1";
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface ChannelCredentialRepository {
  insert(record: ChannelCredentialRecord): Promise<void>;
  reserve(input: {
    credentialDigest: Uint8Array;
    serverId: string;
    environment: BridgeEnvironment;
    reservationToken: string;
    reservedAt: Date;
    reservationExpiresAt: Date;
  }): Promise<ChannelCredentialRecord | null>;
  commitReservation(input: { credentialId: string; reservationToken: string; consumedAt: Date }): Promise<boolean>;
  releaseReservation(input: { credentialId: string; reservationToken: string }): Promise<void>;
}

export interface ChannelCredentialReservation {
  readonly serverId: string;
  readonly environment: BridgeEnvironment;
  readonly scopes: readonly ChannelScope[];
  commit(): Promise<{ serverId: string; environment: BridgeEnvironment; scopes: readonly ChannelScope[] }>;
  release(): Promise<void>;
}

export class ChannelCredentialError extends Error {
  readonly code = "channel_denied";

  constructor() {
    super("channel_denied");
    this.name = "ChannelCredentialError";
  }
}

function deny(): never {
  throw new ChannelCredentialError();
}

function digestCredential(credential: string): Buffer {
  return createHash("sha256").update(digestDomain, "utf8").update(credential, "ascii").digest();
}

function exactScopes(value: readonly string[]): value is readonly ["events:read", "events:ack"] {
  return value.length === 2 && value[0] === "events:read" && value[1] === "events:ack";
}

function exactServer(
  server: Awaited<ReturnType<SkyMpServerMetadataProvider["findServerById"]>>,
  serverId: string,
  environment: BridgeEnvironment,
): boolean {
  return server !== null && server.id === serverId && server.environment === environment &&
    server.status === "active" && server.capabilities.includes("events");
}

export class BridgeChannelCredentialService {
  constructor(private readonly dependencies: {
    repository: ChannelCredentialRepository;
    servers: SkyMpServerMetadataProvider;
    clock: BridgeClock;
    random: BridgeRandom;
  }) {}

  async issue(input: { server: AuthenticatedSkyMpServer }): Promise<{
    credential: string;
    expiresAt: string;
    scopes: readonly ChannelScope[];
  }> {
    const metadata = await this.dependencies.servers.findServerById(input.server.id).catch(() => null);
    if (!exactServer(metadata, input.server.id, input.server.environment) || !input.server.capabilities.includes("events")) {
      return deny();
    }
    const bytes = Buffer.from(this.dependencies.random.bytes(32));
    if (bytes.byteLength !== 32) return deny();
    const credential = bytes.toString("base64url");
    if (!credentialPattern.test(credential)) return deny();
    const createdAt = this.dependencies.clock.now();
    const expiresAt = new Date(createdAt.getTime() + 30_000);
    await this.dependencies.repository.insert({
      id: this.dependencies.random.uuidV7(),
      serverId: input.server.id,
      environment: input.server.environment,
      scopes: channelScopes,
      credentialDigest: digestCredential(credential),
      keyVersion: "sha256-v1",
      createdAt,
      expiresAt,
      revokedAt: null,
    });
    return { credential, expiresAt: expiresAt.toISOString(), scopes: channelScopes };
  }

  async consume(input: {
    credential: string;
    serverId: string;
    environment: BridgeEnvironment;
  }): Promise<{ serverId: string; environment: BridgeEnvironment; scopes: readonly ChannelScope[] }> {
    const reservation = await this.reserve(input);
    try {
      return await reservation.commit();
    } catch (error) {
      await reservation.release().catch(() => {});
      throw error;
    }
  }

  async reserve(input: {
    credential: string;
    serverId: string;
    environment: BridgeEnvironment;
  }): Promise<ChannelCredentialReservation> {
    if (!credentialPattern.test(input.credential)) return deny();
    const metadata = await this.dependencies.servers.findServerById(input.serverId).catch(() => null);
    if (!exactServer(metadata, input.serverId, input.environment)) return deny();
    const reservedAt = this.dependencies.clock.now();
    const reservationToken = this.dependencies.random.uuidV7();
    const reserved = await this.dependencies.repository.reserve({
      credentialDigest: digestCredential(input.credential),
      serverId: input.serverId,
      environment: input.environment,
      reservationToken,
      reservedAt,
      reservationExpiresAt: new Date(reservedAt.getTime() + 10_000),
    }).catch(() => null);
    if (
      !reserved || reserved.serverId !== input.serverId || reserved.environment !== input.environment ||
      !exactScopes(reserved.scopes)
    ) return deny();
    const authenticated = Object.freeze({
      serverId: reserved.serverId,
      environment: reserved.environment,
      scopes: reserved.scopes,
    });
    let active = true;
    return Object.freeze({
      ...authenticated,
      commit: async () => {
        if (!active) return deny();
        active = false;
        try {
          const committed = await this.dependencies.repository.commitReservation({
            credentialId: reserved.id,
            reservationToken,
            consumedAt: this.dependencies.clock.now(),
          });
          if (!committed) {
            await this.dependencies.repository.releaseReservation({ credentialId: reserved.id, reservationToken })
              .catch(() => {});
            return deny();
          }
          return authenticated;
        } catch {
          await this.dependencies.repository.releaseReservation({ credentialId: reserved.id, reservationToken })
            .catch(() => {});
          return deny();
        }
      },
      release: async () => {
        if (!active) return;
        active = false;
        await this.dependencies.repository.releaseReservation({ credentialId: reserved.id, reservationToken });
      },
    });
  }
}

export class MySqlChannelCredentialRepository implements ChannelCredentialRepository {
  constructor(private readonly pool: Pick<Pool, "getConnection">) {}

  async insert(record: ChannelCredentialRecord): Promise<void> {
    const connection = await this.pool.getConnection();
    try {
      await connection.execute(
        `INSERT INTO bridge_channel_credentials
          (id, server_id, environment, scopes, credential_digest, key_version, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [uuidToBuffer(record.id), uuidToBuffer(record.serverId), record.environment,
          JSON.stringify({ version: 1, allowed: record.scopes }), Buffer.from(record.credentialDigest),
          record.keyVersion, record.createdAt, record.expiresAt],
      );
    } finally {
      connection.release();
    }
  }

  async reserve(input: {
    credentialDigest: Uint8Array;
    serverId: string;
    environment: BridgeEnvironment;
    reservationToken: string;
    reservedAt: Date;
    reservationExpiresAt: Date;
  }): Promise<ChannelCredentialRecord | null> {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT c.id, c.server_id, c.environment, c.scopes, c.credential_digest, c.key_version,
            c.created_at, c.expires_at, c.revoked_at
         FROM bridge_channel_credentials c
         JOIN skymp_servers s ON s.id = c.server_id
         WHERE c.credential_digest = ? AND c.server_id = ? AND c.revoked_at IS NULL
           AND c.expires_at > ? AND c.environment = ? AND s.environment = ? AND s.status = 'active'
           AND (c.reservation_token IS NULL OR c.reservation_expires_at <= ?)
           AND c.key_version = 'sha256-v1'
           AND JSON_TYPE(c.scopes) = 'OBJECT' AND JSON_LENGTH(c.scopes) = 2
           AND JSON_EXTRACT(c.scopes, '$.version') = 1
           AND JSON_TYPE(JSON_EXTRACT(c.scopes, '$.allowed')) = 'ARRAY'
           AND JSON_LENGTH(JSON_EXTRACT(c.scopes, '$.allowed')) = 2
           AND JSON_UNQUOTE(JSON_EXTRACT(c.scopes, '$.allowed[0]')) = 'events:read'
           AND JSON_UNQUOTE(JSON_EXTRACT(c.scopes, '$.allowed[1]')) = 'events:ack'
           AND JSON_CONTAINS(s.capabilities, JSON_QUOTE('events'), '$.allowed')
         LIMIT 1 FOR UPDATE`,
        [Buffer.from(input.credentialDigest), uuidToBuffer(input.serverId), input.reservedAt,
          input.environment, input.environment, input.reservedAt],
      );
      const row = rows[0];
      if (!row) {
        await connection.rollback();
        return null;
      }
      const [result] = await connection.execute<import("mysql2/promise").ResultSetHeader>(
        `UPDATE bridge_channel_credentials
         SET reservation_token = ?, reservation_expires_at = ?
         WHERE id = ? AND revoked_at IS NULL
           AND (reservation_token IS NULL OR reservation_expires_at <= ?)`,
        [uuidToBuffer(input.reservationToken), input.reservationExpiresAt, row.id, input.reservedAt],
      );
      if (result.affectedRows !== 1) {
        await connection.rollback();
        return null;
      }
      const storedScopes = typeof row.scopes === "string" ? JSON.parse(row.scopes) as unknown : row.scopes;
      const allowed = typeof storedScopes === "object" && storedScopes !== null &&
        !Array.isArray(storedScopes) && Array.isArray((storedScopes as { allowed?: unknown }).allowed)
        ? (storedScopes as { allowed: string[] }).allowed : [];
      if (!exactScopes(allowed) || row.environment !== input.environment || row.key_version !== "sha256-v1") {
        throw new ChannelCredentialError();
      }
      await connection.commit();
      return {
        id: bufferToUuid(row.id as Uint8Array),
        serverId: bufferToUuid(row.server_id as Uint8Array),
        environment: row.environment as BridgeEnvironment,
        scopes: allowed,
        credentialDigest: Buffer.from(row.credential_digest as Uint8Array),
        keyVersion: "sha256-v1",
        createdAt: row.created_at as Date,
        expiresAt: row.expires_at as Date,
        revokedAt: null,
      };
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  async commitReservation(input: {
    credentialId: string;
    reservationToken: string;
    consumedAt: Date;
  }): Promise<boolean> {
    const connection = await this.pool.getConnection();
    try {
      const [result] = await connection.execute<import("mysql2/promise").ResultSetHeader>(
        `UPDATE bridge_channel_credentials
         SET revoked_at = ?, reservation_token = NULL, reservation_expires_at = NULL
         WHERE id = ? AND reservation_token = ? AND revoked_at IS NULL`,
        [input.consumedAt, uuidToBuffer(input.credentialId), uuidToBuffer(input.reservationToken)],
      );
      return result.affectedRows === 1;
    } finally {
      connection.release();
    }
  }

  async releaseReservation(input: { credentialId: string; reservationToken: string }): Promise<void> {
    const connection = await this.pool.getConnection();
    try {
      await connection.execute(
        `UPDATE bridge_channel_credentials
         SET reservation_token = NULL, reservation_expires_at = NULL
         WHERE id = ? AND reservation_token = ? AND revoked_at IS NULL`,
        [uuidToBuffer(input.credentialId), uuidToBuffer(input.reservationToken)],
      );
    } finally {
      connection.release();
    }
  }
}
