import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import {
  dateValue,
  invalidRepositoryValue,
  repositoryOperation,
  tokenDigest,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export type TicketEnvironment = "development" | "test" | "production";

export interface NewGameTicket {
  id: string;
  accountId: string;
  ticket: string;
  purpose: "admission";
  audience: string;
  environment: TicketEnvironment;
  expiresAt: Date;
  createdAt: Date;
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
  issue(input: NewGameTicket): Promise<string>;
  consume(ticket: string, audience: string, now: Date): Promise<TicketClaims | null>;
}

function audienceBytes(value: string): Buffer {
  if (typeof value !== "string") return invalidRepositoryValue();
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > 128) return invalidRepositoryValue();
  return bytes;
}

function environmentValue(value: unknown): TicketEnvironment {
  if (value !== "development" && value !== "test" && value !== "production") return invalidRepositoryValue();
  return value;
}

export class MySqlTicketRepository implements TicketRepository {
  constructor(private readonly pool: Pool) {}

  async issue(input: NewGameTicket): Promise<string> {
    return repositoryOperation(async () => {
      await this.pool.execute(
        `INSERT INTO game_tickets (
          id, ticket_digest, account_id, purpose, audience, environment, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.id), tokenDigest(input.ticket), uuidBytes(input.accountId), input.purpose,
          audienceBytes(input.audience), environmentValue(input.environment), input.expiresAt, input.createdAt,
        ],
      );
      return input.ticket;
    });
  }

  async consume(ticket: string, audience: string, now: Date): Promise<TicketClaims | null> {
    const expectedAudience = audienceBytes(audience);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [rows] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, account_id, purpose, audience, environment, expires_at, consumed_at
         FROM game_tickets WHERE ticket_digest = ? FOR UPDATE`,
        [tokenDigest(ticket)],
      );
      const row = rows[0];
      if (!row || row.consumed_at !== null || !(row.audience instanceof Uint8Array)) return null;
      const expiresAt = dateValue(row.expires_at);
      if (expiresAt.getTime() <= now.getTime() || !Buffer.from(row.audience).equals(expectedAudience)) return null;
      if (row.purpose !== "admission") return invalidRepositoryValue();
      const environment = environmentValue(row.environment);
      const [result] = await transaction.execute<ResultSetHeader>(
        "UPDATE game_tickets SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        [now, row.id],
      );
      if (result.affectedRows !== 1) return null;
      const accountId = uuidValue(row.account_id);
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
