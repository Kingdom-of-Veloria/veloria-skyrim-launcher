import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { DbTransaction } from "../db/transaction.js";
import { withTransaction } from "../db/transaction.js";
import {
  dateValue,
  invalidRepositoryValue,
  normalizedIdentityBytes,
  repositoryOperation,
  requiredUuidBytes,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export type AccountState = "active" | "locked" | "disabled";
export type WhitelistState = "approved" | "pending" | "denied";
export type NormalizedIdentity =
  | { kind: "email"; value: string }
  | { kind: "character_name"; value: string };

export interface NewAccount {
  id: string;
  emailDisplay: string;
  emailNormalized: string;
  characterNameDisplay: string;
  characterNameNormalized: string;
  passwordHash: string;
  state: AccountState;
  gameReady: boolean;
  termsVersion: string;
  termsAcceptedAt: Date;
  createdAt: Date;
}

export interface PublicAccount {
  id: string;
  emailDisplay: string;
  characterNameDisplay: string;
  emailVerifiedAt: Date | null;
  state: AccountState;
  gameReady: boolean;
  whitelistState: WhitelistState;
  version: bigint;
  authVersion: bigint;
  createdAt: Date;
  updatedAt: Date;
}

export interface AccountWithPassword extends PublicAccount {
  passwordHash: string;
}

export interface AccountRepository {
  create(input: NewAccount, tx: DbTransaction): Promise<PublicAccount>;
  findForLogin(identity: NormalizedIdentity): Promise<AccountWithPassword | null>;
  markEmailVerified(accountId: Buffer, now: Date): Promise<boolean>;
  updatePasswordAndRevoke(accountId: Buffer, passwordHash: string, now: Date): Promise<void>;
}

function accountState(value: unknown): AccountState {
  if (value !== "active" && value !== "locked" && value !== "disabled") return invalidRepositoryValue();
  return value;
}

function whitelistState(value: unknown): WhitelistState {
  if (value !== "approved" && value !== "pending" && value !== "denied") {
    return invalidRepositoryValue();
  }
  return value;
}

export function publicAccountFromRow(row: RowDataPacket): PublicAccount {
  if (
    typeof row.email_display !== "string" ||
    typeof row.character_name_display !== "string" ||
    (row.email_verified_at !== null && !(row.email_verified_at instanceof Date)) ||
    (row.game_ready !== 0 && row.game_ready !== 1) ||
    (typeof row.version !== "string" && typeof row.version !== "bigint" && typeof row.version !== "number") ||
    (typeof row.auth_version !== "string" && typeof row.auth_version !== "bigint" && typeof row.auth_version !== "number")
  ) return invalidRepositoryValue();
  return {
    id: uuidValue(row.id),
    emailDisplay: row.email_display,
    characterNameDisplay: row.character_name_display,
    emailVerifiedAt: row.email_verified_at,
    state: accountState(row.state),
    gameReady: row.game_ready === 1,
    whitelistState: whitelistState(row.whitelist_state),
    version: BigInt(row.version),
    authVersion: BigInt(row.auth_version),
    createdAt: dateValue(row.created_at),
    updatedAt: dateValue(row.updated_at),
  };
}

function accountFromRow(row: RowDataPacket): AccountWithPassword {
  if (typeof row.password_hash !== "string") return invalidRepositoryValue();
  return { ...publicAccountFromRow(row), passwordHash: row.password_hash };
}

function validPasswordHash(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255) return invalidRepositoryValue();
  return value;
}

export class MySqlAccountRepository implements AccountRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: NewAccount, tx: DbTransaction): Promise<PublicAccount> {
    return repositoryOperation(async () => {
      await tx.execute(
        `INSERT INTO accounts (
          id, email_display, email_normalized, character_name_display, character_name_normalized,
          password_hash, terms_version, terms_accepted_at, state, game_ready, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.id),
          input.emailDisplay,
          normalizedIdentityBytes(input.emailNormalized),
          input.characterNameDisplay,
          normalizedIdentityBytes(input.characterNameNormalized),
          validPasswordHash(input.passwordHash),
          input.termsVersion,
          input.termsAcceptedAt,
          accountState(input.state),
          input.gameReady ? 1 : 0,
          input.createdAt,
          input.createdAt,
        ],
      );
      return {
        id: input.id,
        emailDisplay: input.emailDisplay,
        characterNameDisplay: input.characterNameDisplay,
        emailVerifiedAt: null,
        state: input.state,
        gameReady: input.gameReady,
        whitelistState: "pending",
        version: 1n,
        authVersion: 1n,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      };
    });
  }

  async findForLogin(identity: NormalizedIdentity): Promise<AccountWithPassword | null> {
    return repositoryOperation(async () => {
      const column = identity.kind === "email" ? "email_normalized" : "character_name_normalized";
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, email_display, character_name_display, password_hash, email_verified_at,
          state, game_ready, whitelist_state, version, auth_version, created_at, updated_at
         FROM accounts WHERE ${column} = ? LIMIT 1`,
        [normalizedIdentityBytes(identity.value)],
      );
      return rows[0] ? accountFromRow(rows[0]) : null;
    });
  }

  async markEmailVerified(accountId: Buffer, now: Date): Promise<boolean> {
    return repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE accounts SET email_verified_at = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND email_verified_at IS NULL`,
        [now, now, requiredUuidBytes(accountId)],
      );
      return result.affectedRows === 1;
    });
  }

  async updatePasswordAndRevoke(accountId: Buffer, passwordHash: string, now: Date): Promise<void> {
    const id = requiredUuidBytes(accountId);
    const hash = validPasswordHash(passwordHash);
    await repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        "SELECT id FROM accounts WHERE id = ? FOR UPDATE",
        [id],
      );
      if (!accounts[0]) return invalidRepositoryValue();
      await transaction.execute(
        `UPDATE accounts SET password_hash = ?, updated_at = ?, version = version + 1,
          auth_version = auth_version + 1 WHERE id = ?`,
        [hash, now, id],
      );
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
