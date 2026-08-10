import { createHash, createHmac } from "node:crypto";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../../db/transaction.js";
import { bufferToUuid, uuidToBuffer } from "../../db/uuid.js";
import { consumeGameTicketInTransaction } from "../../repositories/tickets.js";
import { approvedGameTicketAudience } from "../../security/game-ticket-policy.js";
import { createGameConnection } from "../repositories/connections.js";
import { createCharacterEventStream } from "../repositories/events.js";
import { createSecurityNonce } from "../repositories/nonces.js";
import type { AuthenticatedSkyMpServer } from "../security/hmac.js";
import type { BridgeClock, BridgeRandom } from "../types.js";
import type { AdmissionChallengeCreatedV1 } from "./account-link-contract.js";
import { createAdmissionChallenge } from "../repositories/admission-challenges.js";

const verificationUri = "https://account.kingdomsofveloria.com/link-game" as const;
const deviceDomain = "veloria:skymp-device-code:v1\0";
const userDomain = "veloria:skymp-user-code:v1\0";
const connectionDomain = "veloria:skymp-connection-guid:v1\0";
const ticketDomain = "veloria:game-ticket:v1\0";
const launcherAccessDomain = "veloria:launcher-access:v1\0";
const userAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const credentialPattern = /^[A-Za-z0-9_-]{43}$/u;
const userCodePattern = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/u;
const connectionGuidPattern = /^[0-9]{1,20}$/u;
const actorReferencePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export class AccountLinkError extends Error {
  constructor(readonly code:
    | "challenge_denied"
    | "challenge_expired"
    | "challenge_redeemed"
    | "connection_changed"
    | "account_not_ready"
    | "temporarily_unavailable"
  ) {
    super(code);
    this.name = "AccountLinkError";
  }
}

export type AdmissionChallengeRedeemResult =
  | { readonly schemaVersion: 1; readonly status: "pending"; readonly retryAfterMs: 1_000 }
  | {
      readonly schemaVersion: 1;
      readonly status: "accepted";
      readonly binding: {
        readonly bindingId: string;
        readonly character: { readonly id: string; readonly displayName: string };
        readonly expiresAt: string;
        readonly eventStreamId: string;
      };
    };

export interface AccountLinkService {
  create(input: { connectionGuid: string; server: AuthenticatedSkyMpServer }): Promise<AdmissionChallengeCreatedV1>;
  approve(input: { userCode: string; accountId: string }): Promise<{ readonly schemaVersion: 1; readonly status: "approved" }>;
  redeem(input: {
    deviceCode: string;
    connectionGuid: string;
    actorReference: string;
    server: AuthenticatedSkyMpServer;
  }): Promise<AdmissionChallengeRedeemResult>;
}

export interface LauncherAccessAuthorizer {
  authorize(accessToken: string): Promise<string>;
}

export class MySqlLauncherAccessAuthorizer implements LauncherAccessAuthorizer {
  readonly #key: Buffer;

  constructor(private readonly options: { pool: Pool; clock: BridgeClock; accessDigestKey: Uint8Array }) {
    if (options.accessDigestKey.byteLength !== 32) throw new Error("launcher_access_authorizer_configuration_invalid");
    this.#key = Buffer.from(options.accessDigestKey);
  }

  async authorize(accessToken: string): Promise<string> {
    if (!credentialPattern.test(accessToken)) throw new AccountLinkError("challenge_denied");
    const digest = createHmac("sha256", this.#key)
      .update(launcherAccessDomain, "utf8").update(accessToken, "utf8").digest();
    try {
      const [rows] = await this.options.pool.execute<RowDataPacket[]>(
        `SELECT rs.account_id
         FROM refresh_sessions rs
         JOIN accounts a ON a.id = rs.account_id
         WHERE rs.access_digest = ? AND rs.access_expires_at > ? AND rs.used_at IS NULL AND rs.revoked_at IS NULL
           AND rs.auth_version = a.auth_version AND a.state = 'active' AND a.email_verified_at IS NOT NULL
           AND a.game_ready = 1 AND a.whitelist_state = 'approved'
         LIMIT 1`,
        [digest, this.options.clock.now()],
      );
      const accountId = rows[0]?.account_id;
      if (!(accountId instanceof Uint8Array) || accountId.byteLength !== 16) {
        throw new AccountLinkError("challenge_denied");
      }
      return bufferToUuid(accountId);
    } catch (error) {
      if (error instanceof AccountLinkError) throw error;
      throw new AccountLinkError("temporarily_unavailable");
    }
  }
}

interface ChallengeRow extends RowDataPacket {
  challenge_id: Uint8Array;
  server_id: Uint8Array;
  connection_guid_digest: Uint8Array;
  account_id: Uint8Array | null;
  game_ticket_id: Uint8Array | null;
  state: "pending" | "approved" | "redeemed" | "expired";
  expires_at: Date;
}

function sha256(domain: string, value: string): Buffer {
  return createHash("sha256").update(domain, "utf8").update(value, "utf8").digest();
}

function ticketDigest(ticket: string, key: Uint8Array): Buffer {
  return createHmac("sha256", key).update(ticketDomain, "utf8").update(ticket, "utf8").digest();
}

function capabilities(value: unknown): readonly string[] {
  try {
    const decoded = typeof value === "string" ? JSON.parse(value) : value;
    if (
      typeof decoded !== "object" || decoded === null || Array.isArray(decoded) ||
      (decoded as { version?: unknown }).version !== 1 ||
      !Array.isArray((decoded as { allowed?: unknown }).allowed)
    ) throw new Error();
    return (decoded as { allowed: unknown[] }).allowed.filter((item): item is string => typeof item === "string");
  } catch {
    throw new AccountLinkError("temporarily_unavailable");
  }
}

function trustedServer(server: AuthenticatedSkyMpServer, now: Date): void {
  if (
    !server.capabilities.includes("admission") || server.requestDigest.byteLength !== 32 ||
    server.nonceDigest.byteLength !== 32 || server.nonceExpiresAt.getTime() <= now.getTime()
  ) throw new AccountLinkError("challenge_denied");
}

function generatedCredential(random: BridgeRandom): string {
  const bytes = random.bytes(32);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
    throw new AccountLinkError("temporarily_unavailable");
  }
  return Buffer.from(bytes).toString("base64url");
}

function generatedUserCode(random: BridgeRandom): string {
  const bytes = random.bytes(8);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 8) {
    throw new AccountLinkError("temporarily_unavailable");
  }
  const raw = Array.from(bytes, (value) => userAlphabet[value & 31]).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

async function lockServer(
  connection: PoolConnection,
  server: AuthenticatedSkyMpServer,
  environment: "development" | "test" | "production",
): Promise<void> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    "SELECT environment, status, capabilities FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE",
    [uuidToBuffer(server.id)],
  );
  const row = rows[0];
  if (
    rows.length !== 1 || !row || row.environment !== environment || row.status !== "active" ||
    !capabilities(row.capabilities).includes("admission") || server.environment !== environment
  ) throw new AccountLinkError("challenge_denied");
}

async function lockReadyAccount(connection: PoolConnection, accountId: string): Promise<RowDataPacket> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id, character_name_display, auth_version, state, email_verified_at, game_ready, whitelist_state
     FROM accounts WHERE id = ? LIMIT 1 FOR UPDATE`,
    [uuidToBuffer(accountId)],
  );
  const row = rows[0];
  if (
    rows.length !== 1 || !row || row.state !== "active" || !(row.email_verified_at instanceof Date) ||
    row.game_ready !== 1 || row.whitelist_state !== "approved" || typeof row.character_name_display !== "string"
  ) throw new AccountLinkError("account_not_ready");
  return row;
}

export class MySqlAccountLinkService implements AccountLinkService {
  readonly #ticketDigestKey: Buffer;

  constructor(private readonly options: {
    pool: Pool;
    clock: BridgeClock;
    random: BridgeRandom;
    ticketDigestKey: Uint8Array;
    audience: string;
    environment: "development" | "test" | "production";
    lifetimeSeconds: number;
  }) {
    if (
      options.ticketDigestKey.byteLength !== 32 || options.audience !== approvedGameTicketAudience(options.environment) ||
      !Number.isSafeInteger(options.lifetimeSeconds) || options.lifetimeSeconds < 1 || options.lifetimeSeconds > 60
    ) throw new Error("account_link_configuration_invalid");
    this.#ticketDigestKey = Buffer.from(options.ticketDigestKey);
  }

  async create(input: {
    connectionGuid: string;
    server: AuthenticatedSkyMpServer;
  }): Promise<AdmissionChallengeCreatedV1> {
    if (!connectionGuidPattern.test(input.connectionGuid)) throw new AccountLinkError("challenge_denied");
    const now = this.options.clock.now();
    trustedServer(input.server, now);
    const deviceCode = generatedCredential(this.options.random);
    const userCode = generatedUserCode(this.options.random);
    const challengeId = this.options.random.uuidV7();
    const expiresAt = new Date(now.getTime() + this.options.lifetimeSeconds * 1_000);
    try {
      await withTransaction(this.options.pool, async (connection) => {
        await lockServer(connection, input.server, this.options.environment);
        await createSecurityNonce(connection, {
          id: this.options.random.uuidV7(), serverId: input.server.id,
          nonceDigest: input.server.nonceDigest, expiresAt: input.server.nonceExpiresAt, createdAt: now,
        });
        await createAdmissionChallenge(connection, {
          id: challengeId,
          serverId: input.server.id,
          deviceCodeDigest: sha256(deviceDomain, deviceCode),
          userCodeDigest: sha256(userDomain, userCode),
          connectionGuidDigest: sha256(connectionDomain, input.connectionGuid),
          expiresAt,
          createdAt: now,
        });
      });
      return Object.freeze({
        schemaVersion: 1, challengeId, deviceCode, userCode, verificationUri,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (error) {
      if (error instanceof AccountLinkError) throw error;
      throw new AccountLinkError("temporarily_unavailable");
    }
  }

  async approve(input: { userCode: string; accountId: string }): Promise<{ readonly schemaVersion: 1; readonly status: "approved" }> {
    if (!userCodePattern.test(input.userCode)) throw new AccountLinkError("challenge_denied");
    const now = this.options.clock.now();
    const digest = sha256(userDomain, input.userCode);
    const opaqueTicket = generatedCredential(this.options.random);
    const gameTicketId = this.options.random.uuidV7();
    const auditId = this.options.random.uuidV7();
    const correlationId = this.options.random.uuidV7();
    try {
      await withTransaction(this.options.pool, async (connection) => {
        const [discovered] = await connection.execute<ChallengeRow[]>(
          "SELECT challenge_id, server_id FROM skymp_admission_challenges WHERE user_code_digest = ? LIMIT 1",
          [digest],
        );
        const hint = discovered[0];
        if (!hint) throw new AccountLinkError("challenge_denied");
        await connection.execute("SELECT id FROM skymp_servers WHERE id = ? LIMIT 1 FOR UPDATE", [hint.server_id]);
        const account = await lockReadyAccount(connection, input.accountId);
        const [rows] = await connection.execute<ChallengeRow[]>(
          "SELECT * FROM skymp_admission_challenges WHERE challenge_id = ? LIMIT 1 FOR UPDATE",
          [hint.challenge_id],
        );
        const challenge = rows[0];
        if (!challenge || challenge.state !== "pending") throw new AccountLinkError("challenge_denied");
        if (challenge.expires_at.getTime() - now.getTime() < 1_000) throw new AccountLinkError("challenge_expired");
        await connection.execute(
          `INSERT INTO game_tickets (
            id, ticket_digest, account_id, auth_version, purpose, audience, environment, expires_at, created_at
          ) VALUES (?, ?, ?, ?, 'admission', ?, ?, ?, ?)`,
          [
            uuidToBuffer(gameTicketId), ticketDigest(opaqueTicket, this.#ticketDigestKey), uuidToBuffer(input.accountId),
            BigInt(account.auth_version).toString(), Buffer.from(this.options.audience), this.options.environment,
            challenge.expires_at, now,
          ],
        );
        await connection.execute(
          `INSERT INTO auth_audit (id, category, result, account_id, correlation_id, source_hash, created_at)
           VALUES (?, 'ticket_issued', 'succeeded', ?, ?, NULL, ?)`,
          [uuidToBuffer(auditId), uuidToBuffer(input.accountId), uuidToBuffer(correlationId), now],
        );
        const [updated] = await connection.execute<ResultSetHeader>(
          `UPDATE skymp_admission_challenges
           SET account_id = ?, game_ticket_id = ?, state = 'approved', approved_at = ?, updated_at = ?
           WHERE challenge_id = ? AND state = 'pending' AND expires_at > ?`,
          [uuidToBuffer(input.accountId), uuidToBuffer(gameTicketId), now, now, hint.challenge_id, now],
        );
        if (updated.affectedRows !== 1) throw new AccountLinkError("challenge_denied");
      });
      return Object.freeze({ schemaVersion: 1, status: "approved" });
    } catch (error) {
      if (error instanceof AccountLinkError) throw error;
      throw new AccountLinkError("temporarily_unavailable");
    }
  }

  async redeem(input: {
    deviceCode: string;
    connectionGuid: string;
    actorReference: string;
    server: AuthenticatedSkyMpServer;
  }): Promise<AdmissionChallengeRedeemResult> {
    if (
      !credentialPattern.test(input.deviceCode) || !connectionGuidPattern.test(input.connectionGuid) ||
      !actorReferencePattern.test(input.actorReference)
    ) throw new AccountLinkError("challenge_denied");
    const now = this.options.clock.now();
    trustedServer(input.server, now);
    const deviceDigest = sha256(deviceDomain, input.deviceCode);
    const connectionDigest = sha256(connectionDomain, input.connectionGuid);
    try {
      return await withTransaction(this.options.pool, async (connection) => {
        const [discovered] = await connection.execute<ChallengeRow[]>(
          `SELECT challenge_id, server_id, account_id, state FROM skymp_admission_challenges
           WHERE device_code_digest = ? LIMIT 1`,
          [deviceDigest],
        );
        const hint = discovered[0];
        if (!hint || bufferToUuid(hint.server_id) !== input.server.id) throw new AccountLinkError("challenge_denied");
        await lockServer(connection, input.server, this.options.environment);
        if (hint.account_id) await lockReadyAccount(connection, bufferToUuid(hint.account_id));
        const [rows] = await connection.execute<ChallengeRow[]>(
          "SELECT * FROM skymp_admission_challenges WHERE challenge_id = ? LIMIT 1 FOR UPDATE",
          [hint.challenge_id],
        );
        const challenge = rows[0];
        if (!challenge || !Buffer.from(challenge.connection_guid_digest).equals(connectionDigest)) {
          throw new AccountLinkError("connection_changed");
        }
        if (challenge.expires_at.getTime() <= now.getTime()) throw new AccountLinkError("challenge_expired");
        await createSecurityNonce(connection, {
          id: this.options.random.uuidV7(), serverId: input.server.id,
          nonceDigest: input.server.nonceDigest, expiresAt: input.server.nonceExpiresAt, createdAt: now,
        });
        if (challenge.state === "pending" || (challenge.state === "approved" && !hint.account_id)) {
          return Object.freeze({ schemaVersion: 1 as const, status: "pending" as const, retryAfterMs: 1_000 as const });
        }
        if (!challenge.account_id || !challenge.game_ticket_id) throw new AccountLinkError("challenge_denied");
        const accountId = bufferToUuid(challenge.account_id);
        if (challenge.state === "redeemed") {
          return this.existingBinding(connection, challenge.game_ticket_id, input, accountId);
        }
        if (challenge.state !== "approved") throw new AccountLinkError("challenge_denied");
        const [ticketRows] = await connection.execute<RowDataPacket[]>(
          "SELECT ticket_digest FROM game_tickets WHERE id = ? LIMIT 1",
          [challenge.game_ticket_id],
        );
        const ticketDigestValue = ticketRows[0]?.ticket_digest;
        if (!(ticketDigestValue instanceof Uint8Array) || ticketDigestValue.byteLength !== 32) {
          throw new AccountLinkError("temporarily_unavailable");
        }
        const consumed = await consumeGameTicketInTransaction(connection, {
          ticketDigest: ticketDigestValue,
          audience: this.options.audience,
          environment: this.options.environment,
          now,
          consumedByServerId: input.server.id,
          actorReference: input.actorReference,
          audit: { id: this.options.random.uuidV7(), correlationId: this.options.random.uuidV7(), sourceHash: null },
        });
        if (!consumed || consumed.accountId !== accountId) throw new AccountLinkError("challenge_denied");
        const eventStreamId = await this.eventStream(connection, accountId, now);
        const bindingId = this.options.random.uuidV7();
        await createGameConnection(connection, {
          id: bindingId, serverId: input.server.id, accountId, characterId: accountId,
          gameTicketId: consumed.ticketId, actorReference: input.actorReference, state: "active", version: 1n,
          createdAt: now, expiresAt: consumed.expiresAt, closedAt: null,
        });
        const [updated] = await connection.execute<ResultSetHeader>(
          `UPDATE skymp_admission_challenges SET state = 'redeemed', redeemed_at = ?, updated_at = ?
           WHERE challenge_id = ? AND state = 'approved'`,
          [now, now, challenge.challenge_id],
        );
        if (updated.affectedRows !== 1) throw new AccountLinkError("temporarily_unavailable");
        return Object.freeze({
          schemaVersion: 1 as const,
          status: "accepted" as const,
          binding: Object.freeze({
            bindingId,
            character: Object.freeze({ id: accountId, displayName: consumed.displayName }),
            expiresAt: consumed.expiresAt.toISOString(),
            eventStreamId,
          }),
        });
      });
    } catch (error) {
      if (error instanceof AccountLinkError) throw error;
      throw new AccountLinkError("temporarily_unavailable");
    }
  }

  private async eventStream(connection: PoolConnection, accountId: string, now: Date): Promise<string> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM character_event_streams
       WHERE character_id = ? AND stream_kind = 'character' LIMIT 1 FOR UPDATE`,
      [uuidToBuffer(accountId)],
    );
    if (rows.length === 1 && rows[0]?.id instanceof Uint8Array) return bufferToUuid(rows[0].id);
    if (rows.length !== 0) throw new AccountLinkError("temporarily_unavailable");
    const id = this.options.random.uuidV7();
    await createCharacterEventStream(connection, {
      id, characterId: accountId, streamKind: "character", nextSequence: 1n, createdAt: now, updatedAt: now,
    });
    return id;
  }

  private async existingBinding(
    connection: PoolConnection,
    gameTicketId: Uint8Array,
    input: { actorReference: string; server: AuthenticatedSkyMpServer },
    accountId: string,
  ): Promise<AdmissionChallengeRedeemResult> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT gc.id, gc.actor_reference, gc.expires_at, a.character_name_display, ces.id AS event_stream_id
       FROM game_connections gc
       JOIN accounts a ON a.id = gc.account_id
       JOIN character_event_streams ces ON ces.character_id = gc.character_id AND ces.stream_kind = 'character'
       WHERE gc.game_ticket_id = ? AND gc.server_id = ? AND gc.state = 'active' LIMIT 1 FOR UPDATE`,
      [gameTicketId, uuidToBuffer(input.server.id)],
    );
    const row = rows[0];
    if (
      !row || row.actor_reference !== input.actorReference || !(row.id instanceof Uint8Array) ||
      !(row.event_stream_id instanceof Uint8Array) || !(row.expires_at instanceof Date) ||
      typeof row.character_name_display !== "string"
    ) throw new AccountLinkError("connection_changed");
    return Object.freeze({
      schemaVersion: 1,
      status: "accepted",
      binding: Object.freeze({
        bindingId: bufferToUuid(row.id),
        character: Object.freeze({ id: accountId, displayName: row.character_name_display }),
        expiresAt: row.expires_at.toISOString(),
        eventStreamId: bufferToUuid(row.event_stream_id),
      }),
    });
  }
}
