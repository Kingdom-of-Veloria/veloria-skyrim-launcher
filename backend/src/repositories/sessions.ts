import type { Pool, RowDataPacket } from "mysql2/promise";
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

export interface SessionRepository {
  createWebSession(input: NewWebSession): Promise<string>;
  rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid">;
  revokeAllForAccount(accountId: Buffer, now: Date): Promise<void>;
}

export class MySqlSessionRepository implements SessionRepository {
  constructor(private readonly pool: Pool) {}

  async createWebSession(input: NewWebSession): Promise<string> {
    return repositoryOperation(async () => {
      await this.pool.execute(
        `INSERT INTO web_sessions (
          id, session_digest, account_id, csrf_digest, expires_at, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.id), tokenDigest(input.sessionToken), uuidBytes(input.accountId),
          tokenDigest(input.csrfToken), input.expiresAt, input.createdAt, input.createdAt,
        ],
      );
      return input.sessionToken;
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
    }));
  }
}
