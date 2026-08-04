import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import { createSafeAuditEvent } from "../services/audit.js";
import {
  dateValue,
  invalidRepositoryValue,
  repositoryOperation,
  requiredTokenDigest,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export type TicketEnvironment = "development" | "test" | "production";
export type GameTicketIssueResult = "issued" | "invalid_access" | "not_ready";

export interface TicketAuditContext {
  readonly id: string;
  readonly correlationId: string;
  readonly sourceHash: Uint8Array | null;
}

export interface GameTicketIssue {
  readonly id: string;
  readonly accessDigest: Uint8Array;
  readonly ticketDigest: Uint8Array;
  readonly purpose: "admission";
  readonly audience: string;
  readonly environment: TicketEnvironment;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly audit: TicketAuditContext;
}

export interface TicketConsumption {
  readonly ticketDigest: Uint8Array;
  readonly audience: string;
  readonly now: Date;
  readonly audit: TicketAuditContext;
}

export interface TicketClaims {
  ticketId: string;
  accountId: string;
  characterId: string;
  purpose: "admission";
  audience: string;
  environment: TicketEnvironment;
  expiresAt: Date;
}

export interface TicketRepository {
  issue(input: GameTicketIssue): Promise<GameTicketIssueResult>;
  consume(input: TicketConsumption): Promise<TicketClaims | null>;
}

function audienceBytes(value: string): Buffer {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9:._-]{0,127}$/u.test(value)) {
    return invalidRepositoryValue();
  }
  return Buffer.from(value, "utf8");
}

function environmentValue(value: unknown): TicketEnvironment {
  if (value !== "development" && value !== "test" && value !== "production") return invalidRepositoryValue();
  return value;
}

function authVersion(value: unknown): bigint {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
    return invalidRepositoryValue();
  }
  const parsed = BigInt(value);
  if (parsed < 1n) return invalidRepositoryValue();
  return parsed;
}

function validateAuditContext(context: TicketAuditContext, createdAt: Date): TicketAuditContext {
  const event = createSafeAuditEvent(
    context.id,
    "ticket_issued",
    "succeeded",
    null,
    context.correlationId,
    context.sourceHash,
    createdAt,
  );
  return { id: event.id, correlationId: event.correlationId, sourceHash: event.sourceHash };
}

async function insertAudit(
  transaction: PoolConnection,
  category: "ticket_issued" | "ticket_consumed",
  accountId: string,
  context: TicketAuditContext,
  createdAt: Date,
): Promise<void> {
  const event = createSafeAuditEvent(
    context.id,
    category,
    "succeeded",
    accountId,
    context.correlationId,
    context.sourceHash,
    createdAt,
  );
  await transaction.execute(
    `INSERT INTO auth_audit (id, category, result, account_id, correlation_id, source_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidBytes(event.id), event.category, event.result, uuidBytes(event.accountId!),
      uuidBytes(event.correlationId), event.sourceHash, event.createdAt,
    ],
  );
}

export class MySqlTicketRepository implements TicketRepository {
  constructor(private readonly pool: Pool) {}

  async issue(input: GameTicketIssue): Promise<GameTicketIssueResult> {
    const accessDigest = requiredTokenDigest(input.accessDigest);
    const ticketDigest = requiredTokenDigest(input.ticketDigest);
    const audience = audienceBytes(input.audience);
    const createdAt = dateValue(input.createdAt);
    const expiresAt = dateValue(input.expiresAt);
    const id = uuidBytes(input.id);
    const audit = validateAuditContext(input.audit, createdAt);
    const lifetimeMs = expiresAt.getTime() - createdAt.getTime();
    if (input.purpose !== "admission" || lifetimeMs < 1_000 || lifetimeMs > 60_000) {
      return invalidRepositoryValue();
    }
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [rows] = await transaction.execute<RowDataPacket[]>(
        `SELECT rs.account_id, rs.auth_version AS session_auth_version, rs.access_expires_at,
          rs.used_at, rs.revoked_at, a.auth_version AS account_auth_version,
          a.state, a.email_verified_at, a.game_ready, a.whitelist_state
         FROM refresh_sessions rs
         JOIN accounts a ON a.id = rs.account_id
         WHERE rs.access_digest = ? FOR UPDATE`,
        [accessDigest],
      );
      const row = rows[0];
      if (rows.length !== 1 || !row) return "invalid_access";
      const accountVersion = authVersion(row.account_auth_version);
      if (
        row.used_at !== null || row.revoked_at !== null ||
        dateValue(row.access_expires_at).getTime() <= createdAt.getTime() ||
        authVersion(row.session_auth_version) !== accountVersion
      ) return "invalid_access";
      if (
        row.state !== "active" || !(row.email_verified_at instanceof Date) ||
        row.game_ready !== 1 || row.whitelist_state !== "approved"
      ) {
        return "not_ready";
      }
      const accountId = uuidValue(row.account_id);
      await transaction.execute(
        `INSERT INTO game_tickets (
          id, ticket_digest, account_id, auth_version, purpose, audience, environment, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id, ticketDigest, row.account_id, accountVersion.toString(), input.purpose,
          audience, environmentValue(input.environment), expiresAt, createdAt,
        ],
      );
      await insertAudit(transaction, "ticket_issued", accountId, audit, createdAt);
      return "issued";
    }));
  }

  async consume(input: TicketConsumption): Promise<TicketClaims | null> {
    const ticketDigest = requiredTokenDigest(input.ticketDigest);
    const expectedAudience = audienceBytes(input.audience);
    const now = dateValue(input.now);
    const audit = validateAuditContext(input.audit, now);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [rows] = await transaction.execute<RowDataPacket[]>(
        `SELECT gt.id, gt.account_id, gt.auth_version AS ticket_auth_version, gt.purpose,
          gt.audience, gt.environment, gt.expires_at, gt.consumed_at,
          a.auth_version AS account_auth_version, a.state, a.email_verified_at,
          a.game_ready, a.whitelist_state
         FROM game_tickets gt
         JOIN accounts a ON a.id = gt.account_id
         WHERE gt.ticket_digest = ? LIMIT 1 FOR UPDATE`,
        [ticketDigest],
      );
      const row = rows[0];
      if (!row || row.consumed_at !== null || !(row.audience instanceof Uint8Array)) return null;
      const expiresAt = dateValue(row.expires_at);
      const ticketVersion = authVersion(row.ticket_auth_version);
      if (
        expiresAt.getTime() <= now.getTime() ||
        !Buffer.from(row.audience).equals(expectedAudience) ||
        row.state !== "active" || !(row.email_verified_at instanceof Date) ||
        row.game_ready !== 1 || row.whitelist_state !== "approved" ||
        ticketVersion !== authVersion(row.account_auth_version)
      ) return null;
      if (row.purpose !== "admission") return invalidRepositoryValue();
      const environment = environmentValue(row.environment);
      const [result] = await transaction.execute<ResultSetHeader>(
        `UPDATE game_tickets SET consumed_at = ?
         WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND audience = ? AND auth_version = ?`,
        [now, row.id, now, expectedAudience, ticketVersion.toString()],
      );
      if (result.affectedRows !== 1) return null;
      const accountId = uuidValue(row.account_id);
      await insertAudit(transaction, "ticket_consumed", accountId, audit, now);
      return {
        ticketId: uuidValue(row.id),
        accountId,
        characterId: accountId,
        purpose: "admission",
        audience: Buffer.from(row.audience).toString("utf8"),
        environment,
        expiresAt,
      };
    }));
  }
}
