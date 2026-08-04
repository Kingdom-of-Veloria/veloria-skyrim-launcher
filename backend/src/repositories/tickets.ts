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
  readonly environment: TicketEnvironment;
  readonly now: Date;
  readonly audit: TicketAuditContext;
}

export type TransactionalTicketConsumption = Omit<TicketConsumption, "audit"> & {
  readonly audit: TicketAuditContext | (() => TicketAuditContext);
  readonly consumedByServerId?: string;
  readonly actorReference?: string;
  readonly prepare?: () => Promise<Date>;
  readonly beforeConsume?: (now: Date) => Promise<void>;
};

export interface TicketClaims {
  ticketId: string;
  accountId: string;
  characterId: string;
  purpose: "admission";
  audience: string;
  environment: TicketEnvironment;
  expiresAt: Date;
}

export interface AuthoritativeTicketClaims extends TicketClaims {
  displayName: string;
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

function validateAuditContext(
  context: TicketAuditContext,
  category: "ticket_issued" | "ticket_consumed",
  createdAt: Date,
): TicketAuditContext {
  const event = createSafeAuditEvent(
    context.id,
    category,
    "succeeded",
    null,
    context.correlationId,
    context.sourceHash,
    createdAt,
  );
  return { id: event.id, correlationId: event.correlationId, sourceHash: event.sourceHash };
}

function actorReferenceValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) return invalidRepositoryValue();
  return value;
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
    const audit = validateAuditContext(input.audit, "ticket_issued", createdAt);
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
    return repositoryOperation(() => withTransaction(
      this.pool,
      async (transaction) => {
        const consumed = await consumeGameTicketInTransaction(transaction, input);
        if (!consumed) return null;
        const { displayName: _displayName, ...claims } = consumed;
        return claims;
      },
    ));
  }
}

export async function consumeGameTicketInTransaction(
  transaction: PoolConnection,
  input: TransactionalTicketConsumption,
): Promise<AuthoritativeTicketClaims | null> {
  const ticketDigest = requiredTokenDigest(input.ticketDigest);
  const expectedAudience = audienceBytes(input.audience);
  const expectedEnvironment = environmentValue(input.environment);
  const consumedByServerId = input.consumedByServerId === undefined
    ? null
    : uuidBytes(input.consumedByServerId);
  const actorReference = actorReferenceValue(input.actorReference);
  if ((consumedByServerId === null) !== (actorReference === null)) return invalidRepositoryValue();

  const [candidateRows] = await transaction.execute<RowDataPacket[]>(
    "SELECT account_id FROM game_tickets WHERE ticket_digest = ? LIMIT 2",
    [ticketDigest],
  );
  if (
    candidateRows.length !== 1 || !candidateRows[0] ||
    !(candidateRows[0].account_id instanceof Uint8Array)
  ) return null;
  const accountIdBytes = Buffer.from(candidateRows[0].account_id);

  const [accountRows] = await transaction.execute<RowDataPacket[]>(
    `SELECT id, character_name_display, auth_version, state, email_verified_at,
            game_ready, whitelist_state
     FROM accounts WHERE id = ? LIMIT 1 FOR UPDATE`,
    [accountIdBytes],
  );
  const account = accountRows[0];
  if (accountRows.length !== 1 || !account) return null;

  const [ticketRows] = await transaction.execute<RowDataPacket[]>(
    `SELECT id, account_id, auth_version, purpose, audience, environment,
            expires_at, consumed_at, created_at
     FROM game_tickets
     WHERE ticket_digest = ? AND account_id = ? LIMIT 1 FOR UPDATE`,
    [ticketDigest, accountIdBytes],
  );
  const ticket = ticketRows[0];
  if (ticketRows.length !== 1 || !ticket) return null;

  const expiresAt = dateValue(ticket.expires_at);
  const createdAt = dateValue(ticket.created_at);
  const ticketVersion = authVersion(ticket.auth_version);
  if (
    ticket.consumed_at !== null || ticket.purpose !== "admission" ||
    !(ticket.audience instanceof Uint8Array) ||
    !Buffer.from(ticket.audience).equals(expectedAudience) ||
    environmentValue(ticket.environment) !== expectedEnvironment ||
    expiresAt.getTime() - createdAt.getTime() < 1_000 ||
    expiresAt.getTime() - createdAt.getTime() > 60_000 ||
    account.state !== "active" || !(account.email_verified_at instanceof Date) ||
    account.game_ready !== 1 || account.whitelist_state !== "approved" ||
    ticketVersion !== authVersion(account.auth_version)
  ) return null;

  const now = dateValue(input.prepare ? await input.prepare() : input.now);
  if (expiresAt.getTime() <= now.getTime()) return null;
  await input.beforeConsume?.(now);
  const auditContext = typeof input.audit === "function" ? input.audit() : input.audit;
  const audit = validateAuditContext(auditContext, "ticket_consumed", now);

  const [result] = await transaction.execute<ResultSetHeader>(
    `UPDATE game_tickets
     SET consumed_at = ?, consumed_by_server_id = ?, consumed_actor_reference = ?
     WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND audience = ?
       AND environment = ? AND auth_version = ?`,
    [
      now, consumedByServerId, actorReference, ticket.id, now, expectedAudience,
      expectedEnvironment, ticketVersion.toString(),
    ],
  );
  if (result.affectedRows !== 1) return null;
  const accountId = uuidValue(account.id);
  await insertAudit(transaction, "ticket_consumed", accountId, audit, now);
  if (typeof account.character_name_display !== "string") return invalidRepositoryValue();
  return {
    ticketId: uuidValue(ticket.id),
    accountId,
    characterId: accountId,
    displayName: account.character_name_display,
    purpose: "admission",
    audience: Buffer.from(ticket.audience).toString("utf8"),
    environment: expectedEnvironment,
    expiresAt,
  };
}
