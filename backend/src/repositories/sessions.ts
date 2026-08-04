import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { publicAccountFromRow, type PublicAccount } from "./accounts.js";
import { withTransaction } from "../db/transaction.js";
import {
  dateValue,
  invalidRepositoryValue,
  repositoryOperation,
  requiredUuidBytes,
  tokenDigest,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export interface NewWebSession {
  id: string;
  accountId: string;
  expectedAuthVersion: bigint;
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface RefreshRotation {
  refreshToken: string;
  replacement: {
    id: string;
    refreshToken: string;
    accessToken: string;
    expiresAt: Date;
    accessExpiresAt: Date;
  };
  now: Date;
}

export interface RotatedSession {
  accountId: string;
  refreshToken: string;
  accessToken: string;
  expiresAt: Date;
  accessExpiresAt: Date;
}

export interface ActiveWebSession {
  accountId: string;
  account: PublicAccount;
  csrfDigest: Uint8Array;
  expiresAt: Date;
}

export interface SessionRepository {
  createWebSession(input: NewWebSession): Promise<string | null>;
  findWebSession(sessionToken: string, now: Date): Promise<ActiveWebSession | null>;
  revokeWebSession(sessionToken: string, now: Date): Promise<void>;
  rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid">;
  revokeAllForAccount(accountId: Buffer, now: Date): Promise<void>;
}

export class MySqlSessionRepository implements SessionRepository {
  constructor(private readonly pool: Pool) {}

  async createWebSession(input: NewWebSession): Promise<string | null> {
    if (typeof input.expectedAuthVersion !== "bigint" || input.expectedAuthVersion < 1n) {
      return invalidRepositoryValue();
    }
    const accountId = uuidBytes(input.accountId);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        `SELECT auth_version, state, email_verified_at
         FROM accounts WHERE id = ? FOR UPDATE`,
        [accountId],
      );
      const account = accounts[0];
      if (
        !account ||
        BigInt(account.auth_version) !== input.expectedAuthVersion ||
        account.state !== "active" ||
        !(account.email_verified_at instanceof Date)
      ) return null;
      await transaction.execute(
        `INSERT INTO web_sessions (
          id, session_digest, account_id, csrf_digest, expires_at, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.id), tokenDigest(input.sessionToken), accountId,
          tokenDigest(input.csrfToken), input.expiresAt, input.createdAt, input.createdAt,
        ],
      );
      return input.sessionToken;
    }));
  }

  async findWebSession(sessionToken: string, now: Date): Promise<ActiveWebSession | null> {
    return repositoryOperation(async () => {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT ws.account_id, ws.csrf_digest, ws.expires_at,
          a.id, a.email_display, a.character_name_display, a.email_verified_at,
          a.state, a.game_ready, a.version, a.auth_version, a.created_at, a.updated_at
         FROM web_sessions ws
         JOIN accounts a ON a.id = ws.account_id
         WHERE ws.session_digest = ? AND ws.revoked_at IS NULL AND ws.expires_at > ?
           AND a.state = 'active' AND a.email_verified_at IS NOT NULL
         LIMIT 1`,
        [tokenDigest(sessionToken), now],
      );
      const row = rows[0];
      if (!row) return null;
      if (row.email_verified_at === null) return null;
      if (!(row.csrf_digest instanceof Uint8Array) || row.csrf_digest.byteLength !== 32) {
        return invalidRepositoryValue();
      }
      const account = publicAccountFromRow(row);
      return {
        accountId: account.id,
        account,
        csrfDigest: Buffer.from(row.csrf_digest),
        expiresAt: dateValue(row.expires_at),
      };
    });
  }

  async revokeWebSession(sessionToken: string, now: Date): Promise<void> {
    await repositoryOperation(async () => {
      await this.pool.execute<ResultSetHeader>(
        `UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?)
         WHERE session_digest = ?`,
        [now, tokenDigest(sessionToken)],
      );
    });
  }

  async rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid"> {
    const digest = tokenDigest(input.refreshToken);
    const replacementId = uuidBytes(input.replacement.id);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [matches] = await transaction.execute<RowDataPacket[]>(
        "SELECT id FROM refresh_sessions WHERE refresh_digest = ? LIMIT 1",
        [digest],
      );
      if (!matches[0]) return "invalid";
      const [rows] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, account_id, family_id, expires_at, used_at, revoked_at, replaced_by_id
         FROM refresh_sessions WHERE id = ? FOR UPDATE`,
        [matches[0].id],
      );
      const row = rows[0];
      if (!row) return "invalid";
      const expiresAt = dateValue(row.expires_at);
      if (row.used_at !== null || row.revoked_at !== null || row.replaced_by_id !== null) {
        await transaction.execute(
          "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE family_id = ?",
          [input.now, input.now, row.family_id],
        );
        await transaction.execute(
          "UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?",
          [input.now, row.account_id],
        );
        return "replay";
      }
      if (expiresAt.getTime() <= input.now.getTime()) return "invalid";
      const accountId = uuidValue(row.account_id);
      await transaction.execute(
        `INSERT INTO refresh_sessions (
          id, refresh_digest, account_id, family_id, access_digest, access_expires_at,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          replacementId, tokenDigest(input.replacement.refreshToken), row.account_id, row.family_id,
          tokenDigest(input.replacement.accessToken), input.replacement.accessExpiresAt,
          input.replacement.expiresAt, input.now, input.now,
        ],
      );
      await transaction.execute(
        "UPDATE refresh_sessions SET used_at = ?, replaced_by_id = ?, updated_at = ? WHERE id = ?",
        [input.now, replacementId, input.now, row.id],
      );
      return {
        accountId,
        refreshToken: input.replacement.refreshToken,
        accessToken: input.replacement.accessToken,
        expiresAt: input.replacement.expiresAt,
        accessExpiresAt: input.replacement.accessExpiresAt,
      };
    }));
  }

  async revokeAllForAccount(accountId: Buffer, now: Date): Promise<void> {
    const id = requiredUuidBytes(accountId);
    await repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        "SELECT id FROM accounts WHERE id = ? FOR UPDATE",
        [id],
      );
      if (!accounts[0]) return invalidRepositoryValue();
      await transaction.execute(
        "UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?",
        [now, id],
      );
      await transaction.execute(
        "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE account_id = ?",
        [now, now, id],
      );
      await transaction.execute(
        "UPDATE accounts SET auth_version = auth_version + 1, version = version + 1, updated_at = ? WHERE id = ?",
        [now, id],
      );
    }));
  }
}
