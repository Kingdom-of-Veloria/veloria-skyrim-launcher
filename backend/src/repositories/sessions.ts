import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { publicAccountFromRow, type PublicAccount } from "./accounts.js";
import { withTransaction } from "../db/transaction.js";
import {
  dateValue,
  invalidRepositoryValue,
  repositoryOperation,
  requiredTokenDigest,
  requiredUuidBytes,
  tokenDigest,
  uuidBytes,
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
  refreshDigest: Uint8Array;
  replacement: {
    id: string;
    refreshDigest: Uint8Array;
    accessDigest: Uint8Array;
    expiresAt: Date;
    accessExpiresAt: Date;
  };
  now: Date;
}

export interface RotatedSession {
  account: PublicAccount;
}

export interface NewLauncherSession {
  id: string;
  familyId: string;
  accountId: string;
  expectedAuthVersion: bigint;
  refreshDigest: Uint8Array;
  accessDigest: Uint8Array;
  expiresAt: Date;
  accessExpiresAt: Date;
  createdAt: Date;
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
  createLauncherSession(input: NewLauncherSession): Promise<boolean>;
  rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid">;
  revokeRefreshFamily(refreshDigest: Uint8Array, now: Date): Promise<void>;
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
          a.state, a.game_ready, a.whitelist_state, a.version, a.auth_version, a.created_at, a.updated_at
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

  async createLauncherSession(input: NewLauncherSession): Promise<boolean> {
    if (typeof input.expectedAuthVersion !== "bigint" || input.expectedAuthVersion < 1n) {
      return invalidRepositoryValue();
    }
    const accountId = uuidBytes(input.accountId);
    const refreshDigest = requiredTokenDigest(input.refreshDigest);
    const accessDigest = requiredTokenDigest(input.accessDigest);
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
      ) return false;
      await transaction.execute(
        `INSERT INTO refresh_sessions (
          id, refresh_digest, account_id, family_id, auth_version, access_digest,
          access_expires_at, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.id), refreshDigest, accountId, uuidBytes(input.familyId),
          input.expectedAuthVersion.toString(), accessDigest, input.accessExpiresAt,
          input.expiresAt, input.createdAt, input.createdAt,
        ],
      );
      return true;
    }));
  }

  async rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid"> {
    const digest = requiredTokenDigest(input.refreshDigest);
    const replacementId = uuidBytes(input.replacement.id);
    const replacementRefreshDigest = requiredTokenDigest(input.replacement.refreshDigest);
    const replacementAccessDigest = requiredTokenDigest(input.replacement.accessDigest);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [matches] = await transaction.execute<RowDataPacket[]>(
        "SELECT id, account_id FROM refresh_sessions WHERE refresh_digest = ? LIMIT 1",
        [digest],
      );
      if (!matches[0]) return "invalid";
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, email_display, character_name_display, email_verified_at,
          state, game_ready, whitelist_state, version, auth_version, created_at, updated_at
         FROM accounts WHERE id = ? FOR UPDATE`,
        [matches[0].account_id],
      );
      const [rows] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, account_id, family_id, auth_version, expires_at, used_at, revoked_at, replaced_by_id
         FROM refresh_sessions WHERE id = ? FOR UPDATE`,
        [matches[0].id],
      );
      const row = rows[0];
      const accountRow = accounts[0];
      if (!row || !accountRow) return "invalid";
      const expiresAt = dateValue(row.expires_at);
      if (row.used_at !== null || row.replaced_by_id !== null) {
        await transaction.execute(
          "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE family_id = ?",
          [input.now, input.now, row.family_id],
        );
        return "replay";
      }
      if (
        row.revoked_at !== null ||
        expiresAt.getTime() <= input.now.getTime() ||
        accountRow.state !== "active" ||
        !(accountRow.email_verified_at instanceof Date) ||
        BigInt(row.auth_version) !== BigInt(accountRow.auth_version)
      ) return "invalid";
      const account = publicAccountFromRow(accountRow);
      await transaction.execute(
        `INSERT INTO refresh_sessions (
          id, refresh_digest, account_id, family_id, auth_version, access_digest,
          access_expires_at, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          replacementId, replacementRefreshDigest, row.account_id, row.family_id,
          row.auth_version, replacementAccessDigest, input.replacement.accessExpiresAt,
          input.replacement.expiresAt, input.now, input.now,
        ],
      );
      await transaction.execute(
        "UPDATE refresh_sessions SET used_at = ?, replaced_by_id = ?, updated_at = ? WHERE id = ?",
        [input.now, replacementId, input.now, row.id],
      );
      return { account };
    }));
  }

  async revokeRefreshFamily(refreshDigest: Uint8Array, now: Date): Promise<void> {
    const digest = requiredTokenDigest(refreshDigest);
    await repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [matches] = await transaction.execute<RowDataPacket[]>(
        "SELECT id, account_id FROM refresh_sessions WHERE refresh_digest = ? LIMIT 1",
        [digest],
      );
      if (!matches[0]) return;
      await transaction.execute(
        "SELECT id FROM accounts WHERE id = ? FOR UPDATE",
        [matches[0].account_id],
      );
      const [rows] = await transaction.execute<RowDataPacket[]>(
        "SELECT family_id FROM refresh_sessions WHERE id = ? FOR UPDATE",
        [matches[0].id],
      );
      if (!rows[0]) return;
      await transaction.execute(
        "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE family_id = ?",
        [now, now, rows[0].family_id],
      );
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
