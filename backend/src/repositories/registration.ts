import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import { MySqlAccountRepository } from "./accounts.js";
import type { NewEmailOutbox } from "./email-outbox.js";
import {
  dateValue,
  invalidRepositoryValue,
  normalizedIdentityBytes,
  repositoryOperation,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export interface VerificationIssue {
  readonly id: string;
  readonly tokenDigest: Uint8Array;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly outbox: NewEmailOutbox;
}

export interface PendingRegistration {
  readonly accountId: string;
  readonly emailDisplay: string;
  readonly emailNormalized: string;
  readonly characterNameDisplay: string;
  readonly characterNameNormalized: string;
  readonly passwordHash: string;
  readonly termsVersion: string;
  readonly termsAcceptedAt: Date;
  readonly verificationId: string;
  readonly tokenDigest: Uint8Array;
  readonly verificationExpiresAt: Date;
  readonly createdAt: Date;
  readonly outbox: NewEmailOutbox;
}

export interface RegistrationRepository {
  createPending(input: PendingRegistration): Promise<void>;
  replaceForUnverifiedEmail(
    emailNormalized: string,
    createIssue: (emailDisplay: string) => VerificationIssue,
  ): Promise<"sent" | "ineligible">;
  consume(tokenDigest: Uint8Array, consumedAt: Date): Promise<boolean>;
}

function verificationDigest(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) return invalidRepositoryValue();
  return Buffer.from(value);
}

function termsVersion(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return invalidRepositoryValue();
  return value;
}

export class MySqlRegistrationRepository implements RegistrationRepository {
  readonly #accounts: MySqlAccountRepository;

  constructor(private readonly pool: Pool) {
    this.#accounts = new MySqlAccountRepository(pool);
  }

  async createPending(input: PendingRegistration): Promise<void> {
    await repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      await this.#accounts.create({
        id: input.accountId,
        emailDisplay: input.emailDisplay,
        emailNormalized: input.emailNormalized,
        characterNameDisplay: input.characterNameDisplay,
        characterNameNormalized: input.characterNameNormalized,
        passwordHash: input.passwordHash,
        state: "active",
        gameReady: false,
        termsVersion: termsVersion(input.termsVersion),
        termsAcceptedAt: input.termsAcceptedAt,
        createdAt: input.createdAt,
      }, transaction);
      await transaction.execute(
        `INSERT INTO character_wallets
           (character_id, balance_minor, version, created_at, updated_at)
         VALUES (?, 0, 1, ?, ?)`,
        [uuidBytes(input.accountId), input.createdAt, input.createdAt],
      );
      await transaction.execute(
        `INSERT INTO email_verifications (
          id, token_digest, account_id, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
        [
          uuidBytes(input.verificationId),
          verificationDigest(input.tokenDigest),
          uuidBytes(input.accountId),
          input.verificationExpiresAt,
          input.createdAt,
        ],
      );
      await insertOutbox(transaction, input.outbox);
    }));
  }

  async replaceForUnverifiedEmail(
    emailNormalized: string,
    createIssue: (emailDisplay: string) => VerificationIssue,
  ): Promise<"sent" | "ineligible"> {
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, email_display, email_verified_at
         FROM accounts WHERE email_normalized = ? LIMIT 1 FOR UPDATE`,
        [normalizedIdentityBytes(emailNormalized)],
      );
      const account = accounts[0];
      if (!account || account.email_verified_at !== null || typeof account.email_display !== "string") {
        return "ineligible";
      }
      const issue = createIssue(account.email_display);
      const [sending] = await transaction.execute<RowDataPacket[]>(
        `SELECT o.id FROM email_outbox o
         JOIN email_verifications v ON v.id = o.id
         WHERE v.account_id = ? AND v.consumed_at IS NULL
           AND o.status IN ('sending', 'uncertain') AND v.expires_at > ?
         LIMIT 1 FOR UPDATE`,
        [account.id, issue.createdAt],
      );
      if (sending.length > 0) return "ineligible";
      await transaction.execute(
        `UPDATE email_outbox o
         JOIN email_verifications v ON v.id = o.id
         SET o.status = 'canceled', o.canceled_at = ?,
             o.last_error_code = 'verification_superseded',
             o.lease_owner = NULL, o.lease_expires_at = NULL
         WHERE v.account_id = ? AND v.consumed_at IS NULL AND (
           o.status IN ('pending', 'leased', 'sending', 'uncertain')
         )`,
        [issue.createdAt, account.id],
      );
      await transaction.execute(
        `UPDATE email_verifications SET consumed_at = ?
         WHERE account_id = ? AND consumed_at IS NULL`,
        [issue.createdAt, account.id],
      );
      await transaction.execute(
        `INSERT INTO email_verifications (
          id, token_digest, account_id, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
        [
          uuidBytes(issue.id),
          verificationDigest(issue.tokenDigest),
          account.id,
          issue.expiresAt,
          issue.createdAt,
        ],
      );
      await insertOutbox(transaction, issue.outbox);
      return "sent";
    }));
  }

  async consume(tokenDigest: Uint8Array, consumedAt: Date): Promise<boolean> {
    const digest = verificationDigest(tokenDigest);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [matches] = await transaction.execute<RowDataPacket[]>(
        "SELECT account_id FROM email_verifications WHERE token_digest = ? LIMIT 1",
        [digest],
      );
      const match = matches[0];
      if (!match || !(match.account_id instanceof Uint8Array)) return false;

      // Account-first locking matches resend and prevents a token/account deadlock.
      const [accounts] = await transaction.execute<RowDataPacket[]>(
        "SELECT id, email_verified_at FROM accounts WHERE id = ? FOR UPDATE",
        [match.account_id],
      );
      const account = accounts[0];
      if (!account || account.email_verified_at !== null) return false;

      const [verifications] = await transaction.execute<RowDataPacket[]>(
        `SELECT id, expires_at, consumed_at FROM email_verifications
         WHERE token_digest = ? AND account_id = ? FOR UPDATE`,
        [digest, match.account_id],
      );
      const verification = verifications[0];
      if (!verification || verification.consumed_at !== null) return false;
      const expiresAt = dateValue(verification.expires_at);
      if (expiresAt.getTime() <= consumedAt.getTime()) return false;

      const [tokenResult] = await transaction.execute<ResultSetHeader>(
        "UPDATE email_verifications SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        [consumedAt, verification.id],
      );
      if (tokenResult.affectedRows !== 1) return false;
      const [accountResult] = await transaction.execute<ResultSetHeader>(
        `UPDATE accounts SET email_verified_at = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND email_verified_at IS NULL`,
        [consumedAt, consumedAt, match.account_id],
      );
      if (accountResult.affectedRows !== 1) return invalidRepositoryValue();
      return true;
    }));
  }
}

async function insertOutbox(
  transaction: import("mysql2/promise").PoolConnection,
  outbox: NewEmailOutbox,
): Promise<void> {
  if (outbox.dedupeKey.byteLength !== 32 || outbox.nonce.byteLength !== 12
    || outbox.tag.byteLength !== 16 || outbox.ciphertext.byteLength < 1 || outbox.ciphertext.byteLength > 2_048) {
    return invalidRepositoryValue();
  }
  await transaction.execute(
    `INSERT INTO email_outbox (
      id, dedupe_key, nonce, ciphertext, auth_tag, available_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [uuidBytes(outbox.id), outbox.dedupeKey, outbox.nonce, outbox.ciphertext,
      outbox.tag, outbox.availableAt, outbox.createdAt],
  );
}
