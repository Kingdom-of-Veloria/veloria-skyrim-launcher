import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import type { NormalizedIdentity } from "./accounts.js";
import type { EncryptedPendingEmail } from "../security/pending-email.js";
import type { EncryptedRecoveryIdentity } from "../security/recovery-identity.js";
import type { NewEmailOutbox } from "./email-outbox.js";
import {
  dateValue,
  invalidRepositoryValue,
  normalizedIdentityBytes,
  repositoryOperation,
  tokenDigest,
  uuidBytes,
  uuidValue,
} from "./boundary.js";

export interface PasswordResetIssue {
  readonly id: string;
  readonly tokenDigest: Uint8Array;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly outbox: NewEmailOutbox;
}

export type PasswordRecoveryRequestIssue = PasswordResetIssue;

export interface NewPasswordRecoveryRequest extends EncryptedRecoveryIdentity {
  readonly id: string;
  readonly availableAt: Date;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface ClaimedPasswordRecoveryRequest extends EncryptedRecoveryIdentity {
  readonly id: string;
  readonly leaseOwner: string;
  readonly attemptCount: number;
  readonly expiresAt: Date;
}

export interface EmailChangeIssue {
  readonly id: string;
  readonly accountId: string;
  readonly expectedAuthVersion: bigint;
  readonly sessionToken: string;
  readonly normalizedEmail: string;
  readonly emailDigest: Uint8Array;
  readonly encryptedEmail: EncryptedPendingEmail;
  readonly tokenDigest: Uint8Array;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly outbox: NewEmailOutbox;
}

export interface PendingEmailChange extends EncryptedPendingEmail {
  readonly accountId: string;
}

export interface RecoveryAudit {
  readonly id: string;
  readonly correlationId: string;
  readonly sourceHash: Uint8Array;
}

export interface RecoveryRepository {
  enqueuePasswordRecoveryRequest(
    request: NewPasswordRecoveryRequest,
    capacity: number,
  ): Promise<"queued" | "full">;
  claimPasswordRecoveryRequest(
    leaseOwner: string,
    now: Date,
    leaseExpiresAt: Date,
  ): Promise<ClaimedPasswordRecoveryRequest | null>;
  completePasswordRecoveryRequest(
    id: string,
    leaseOwner: string,
    identity: NormalizedIdentity,
    completedAt: Date,
    createIssue: (accountId: string, emailDisplay: string) => PasswordResetIssue,
  ): Promise<"completed" | "expired" | "stale">;
  retryPasswordRecoveryRequest(
    id: string,
    leaseOwner: string,
    errorCode: "processing_failed",
    retryAt: Date,
  ): Promise<void>;
  terminalizeExpiredPasswordRecoveryRequests(now: Date, limit: number): Promise<number>;
  deleteExpiredPasswordRecoveryRequests(before: Date, limit: number): Promise<number>;
  replacePasswordReset(
    identity: NormalizedIdentity,
    createIssue: (accountId: string, emailDisplay: string) => PasswordResetIssue,
  ): Promise<"queued" | "ineligible">;
  consumePasswordReset(
    digest: Uint8Array,
    passwordHash: string,
    consumedAt: Date,
    audit: RecoveryAudit,
  ): Promise<boolean>;
  issueEmailChange(issue: EmailChangeIssue): Promise<"queued" | "email_unavailable" | "session_invalid">;
  findPendingEmailChange(digest: Uint8Array, now: Date): Promise<PendingEmailChange | null>;
  consumeEmailChange(
    accountId: string,
    sessionToken: string,
    digest: Uint8Array,
    emailDisplay: string,
    emailNormalized: string,
    consumedAt: Date,
    audit: RecoveryAudit,
  ): Promise<"changed" | "email_unavailable" | "invalid">;
}

function digestBytes(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) return invalidRepositoryValue();
  return Buffer.from(value);
}

function encryptedBytes(value: Uint8Array, length?: number): Buffer {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.byteLength !== length)) {
    return invalidRepositoryValue();
  }
  return Buffer.from(value);
}

function validHash(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255) return invalidRepositoryValue();
  return value;
}

export class MySqlRecoveryRepository implements RecoveryRepository {
  constructor(private readonly pool: Pool) {}

  async enqueuePasswordRecoveryRequest(
    request: NewPasswordRecoveryRequest,
    capacity: number,
  ): Promise<"queued" | "full"> {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100_000) {
      return invalidRepositoryValue();
    }
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const [guardRows] = await tx.execute<RowDataPacket[]>(
        "SELECT id FROM password_recovery_queue_guard ORDER BY id FOR UPDATE",
      );
      if (guardRows.length !== 1 || Number(guardRows[0]?.id) !== 1) {
        throw new Error("recovery_queue_guard_unavailable");
      }
      const [rows] = await tx.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS queue_depth FROM password_recovery_requests
         WHERE status IN ('pending', 'leased') AND expires_at > ?`,
        [dateValue(request.createdAt)],
      );
      if (Number(rows[0]?.queue_depth) >= capacity) return "full";
      await tx.execute(
        `INSERT INTO password_recovery_requests (
          id, identity_nonce, identity_ciphertext, identity_auth_tag, available_at, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [uuidBytes(request.id), encryptedBytes(request.nonce, 12), encryptedBytes(request.ciphertext),
          encryptedBytes(request.tag, 16), dateValue(request.availableAt), dateValue(request.expiresAt),
          dateValue(request.createdAt)],
      );
      return "queued";
    }));
  }

  async claimPasswordRecoveryRequest(
    leaseOwner: string,
    now: Date,
    leaseExpiresAt: Date,
  ): Promise<ClaimedPasswordRecoveryRequest | null> {
    if (leaseExpiresAt.getTime() <= now.getTime()) return invalidRepositoryValue();
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const [rows] = await tx.execute<RowDataPacket[]>(
        `SELECT id, identity_nonce, identity_ciphertext, identity_auth_tag, attempt_count, expires_at
         FROM password_recovery_requests
         WHERE available_at <= ? AND expires_at > ? AND (
           status = 'pending' OR (status = 'leased' AND lease_expires_at <= ?)
         ) ORDER BY available_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [dateValue(now), dateValue(now), dateValue(now)],
      );
      const row = rows[0];
      if (!row) return null;
      const [result] = await tx.execute<ResultSetHeader>(
        `UPDATE password_recovery_requests
         SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1
         WHERE id = ?`,
        [uuidBytes(leaseOwner), dateValue(leaseExpiresAt), row.id],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
      return {
        id: uuidValue(row.id), leaseOwner, attemptCount: Number(row.attempt_count) + 1,
        expiresAt: dateValue(row.expires_at),
        nonce: encryptedBytes(row.identity_nonce, 12),
        ciphertext: encryptedBytes(row.identity_ciphertext),
        tag: encryptedBytes(row.identity_auth_tag, 16),
      };
    }));
  }

  async completePasswordRecoveryRequest(
    id: string,
    leaseOwner: string,
    identity: NormalizedIdentity,
    completedAt: Date,
    createIssue: (accountId: string, emailDisplay: string) => PasswordResetIssue,
  ): Promise<"completed" | "expired" | "stale"> {
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const [requests] = await tx.execute<RowDataPacket[]>(
        `SELECT status, lease_owner, lease_expires_at, expires_at FROM password_recovery_requests
         WHERE id = ? FOR UPDATE`, [uuidBytes(id)],
      );
      const request = requests[0];
      if (!request || request.status !== "leased" || !(request.lease_owner instanceof Uint8Array)
        || !Buffer.from(request.lease_owner).equals(uuidBytes(leaseOwner))
        || !(request.lease_expires_at instanceof Date)
        || request.lease_expires_at.getTime() <= completedAt.getTime()) return "stale";
      if (!(request.expires_at instanceof Date)) return invalidRepositoryValue();
      if (request.expires_at.getTime() <= completedAt.getTime()) {
        await tx.execute(
          `UPDATE password_recovery_requests
           SET status = 'dead', completed_at = ?, last_error_code = 'request_expired',
               lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
          [dateValue(completedAt), uuidBytes(id)],
        );
        return "expired";
      }

      const column = identity.kind === "email" ? "email_normalized" : "character_name_normalized";
      const [matches] = await tx.execute<RowDataPacket[]>(
        `SELECT id FROM accounts WHERE ${column} = ? LIMIT 1`,
        [normalizedIdentityBytes(identity.value)],
      );
      const match = matches[0];
      if (match) {
        const [accounts] = await tx.execute<RowDataPacket[]>(
          `SELECT id, email_display, email_verified_at, state, ${column} AS requested_identity
           FROM accounts WHERE id = ? FOR UPDATE`, [match.id],
        );
        const account = accounts[0];
        if (account && account.state === "active" && account.email_verified_at instanceof Date
          && typeof account.email_display === "string"
          && account.requested_identity instanceof Uint8Array
          && Buffer.from(account.requested_identity).equals(normalizedIdentityBytes(identity.value))) {
          await issuePasswordReset(tx, account, createIssue);
        }
      }
      await tx.execute(
        `UPDATE password_recovery_requests
         SET status = 'completed', completed_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ?`, [completedAt, uuidBytes(id)],
      );
      return "completed";
    }));
  }

  async retryPasswordRecoveryRequest(
    id: string,
    leaseOwner: string,
    errorCode: "processing_failed",
    retryAt: Date,
  ): Promise<void> {
    if (errorCode !== "processing_failed") return invalidRepositoryValue();
    await repositoryOperation(async () => {
      await this.pool.execute(
        `UPDATE password_recovery_requests
         SET status = IF(attempt_count >= 10 OR expires_at <= ?, 'dead', 'pending'), available_at = ?,
             completed_at = IF(attempt_count >= 10 OR expires_at <= ?, ?, completed_at),
             last_error_code = IF(expires_at <= ?, 'request_expired', ?),
             lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'leased' AND lease_owner = ?`,
        [dateValue(retryAt), dateValue(retryAt), dateValue(retryAt), dateValue(retryAt),
          dateValue(retryAt), errorCode, uuidBytes(id), uuidBytes(leaseOwner)],
      );
    });
  }

  async terminalizeExpiredPasswordRecoveryRequests(now: Date, limit: number): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalidRepositoryValue();
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const [rows] = await tx.execute<RowDataPacket[]>(
        `SELECT id FROM password_recovery_requests
         WHERE status IN ('pending', 'leased') AND expires_at <= ?
         ORDER BY expires_at, created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        [dateValue(now)],
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => "?").join(", ");
      const [result] = await tx.execute<ResultSetHeader>(
        `UPDATE password_recovery_requests
         SET status = 'dead', completed_at = ?, last_error_code = 'request_expired',
             lease_owner = NULL, lease_expires_at = NULL
         WHERE id IN (${placeholders})`,
        [dateValue(now), ...ids],
      );
      if (result.affectedRows !== ids.length) return invalidRepositoryValue();
      return result.affectedRows;
    }));
  }

  async deleteExpiredPasswordRecoveryRequests(before: Date, limit: number): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalidRepositoryValue();
    return repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `DELETE FROM password_recovery_requests
         WHERE status IN ('completed', 'dead') AND completed_at < ?
         ORDER BY completed_at LIMIT ${limit}`,
        [dateValue(before)],
      );
      return result.affectedRows;
    });
  }

  async replacePasswordReset(
    identity: NormalizedIdentity,
    createIssue: (accountId: string, emailDisplay: string) => PasswordResetIssue,
  ): Promise<"queued" | "ineligible"> {
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const column = identity.kind === "email" ? "email_normalized" : "character_name_normalized";
      const [accounts] = await tx.execute<RowDataPacket[]>(
        `SELECT id, email_display, email_verified_at, state FROM accounts
         WHERE ${column} = ? LIMIT 1 FOR UPDATE`,
        [normalizedIdentityBytes(identity.value)],
      );
      const account = accounts[0];
      if (!account || account.state !== "active" || !(account.email_verified_at instanceof Date)
        || typeof account.email_display !== "string") return "ineligible";
      return await issuePasswordReset(tx, account, createIssue) ? "queued" : "ineligible";
    }));
  }

  async consumePasswordReset(
    digest: Uint8Array,
    passwordHash: string,
    consumedAt: Date,
    audit: RecoveryAudit,
  ): Promise<boolean> {
    const checkedDigest = digestBytes(digest);
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const [matches] = await tx.execute<RowDataPacket[]>(
        "SELECT account_id FROM password_resets WHERE token_digest = ? LIMIT 1",
        [checkedDigest],
      );
      const match = matches[0];
      if (!match) return false;
      const [accounts] = await tx.execute<RowDataPacket[]>(
        `SELECT id, state, email_verified_at FROM accounts WHERE id = ? FOR UPDATE`,
        [match.account_id],
      );
      const account = accounts[0];
      if (!account || account.state !== "active" || !(account.email_verified_at instanceof Date)) return false;
      const [resets] = await tx.execute<RowDataPacket[]>(
        `SELECT id, token_digest, expires_at, consumed_at FROM password_resets
         WHERE account_id = ? ORDER BY created_at, id FOR UPDATE`,
        [match.account_id],
      );
      const current = resets.filter((row) => row.consumed_at === null);
      const selected = current.find((row) => Buffer.from(row.token_digest).equals(checkedDigest));
      if (!selected || current.length !== 1 || dateValue(selected.expires_at).getTime() <= consumedAt.getTime()) {
        return false;
      }
      await tx.execute(
        "UPDATE password_resets SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL",
        [consumedAt, match.account_id],
      );
      await tx.execute(
        `UPDATE email_outbox o JOIN password_resets r ON r.id = o.id
         SET o.status = 'canceled', o.canceled_at = ?, o.last_error_code = 'reset_consumed',
             o.lease_owner = NULL, o.lease_expires_at = NULL
         WHERE r.account_id = ? AND o.status IN ('pending', 'leased')`,
        [consumedAt, match.account_id],
      );
      await tx.execute(
        `UPDATE accounts SET password_hash = ?, password_changed_at = ?, updated_at = ?,
           version = version + 1, auth_version = auth_version + 1 WHERE id = ?`,
        [validHash(passwordHash), consumedAt, consumedAt, match.account_id],
      );
      await revokeAll(tx, match.account_id, consumedAt);
      await invalidateEmailChanges(tx, match.account_id, consumedAt);
      await insertAudit(tx, "password_changed", match.account_id, consumedAt, audit);
      return true;
    }));
  }

  async issueEmailChange(issue: EmailChangeIssue): Promise<"queued" | "email_unavailable" | "session_invalid"> {
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const accountId = uuidBytes(issue.accountId);
      const [accounts] = await tx.execute<RowDataPacket[]>(
        `SELECT auth_version, state, email_verified_at FROM accounts WHERE id = ? FOR UPDATE`,
        [accountId],
      );
      const account = accounts[0];
      if (!account || BigInt(account.auth_version) !== issue.expectedAuthVersion
        || account.state !== "active" || !(account.email_verified_at instanceof Date)) return "session_invalid";
      const [sessions] = await tx.execute<RowDataPacket[]>(
        `SELECT id FROM web_sessions WHERE account_id = ? AND session_digest = ?
         AND revoked_at IS NULL AND expires_at > ? LIMIT 1 FOR UPDATE`,
        [accountId, tokenDigest(issue.sessionToken), issue.createdAt],
      );
      const session = sessions[0];
      if (!session) return "session_invalid";
      const [collision] = await tx.execute<RowDataPacket[]>(
        "SELECT id FROM accounts WHERE email_normalized = ? AND id <> ? LIMIT 1",
        [normalizedIdentityBytes(issue.normalizedEmail), accountId],
      );
      if (collision.length > 0) return "email_unavailable";
      const [irreversible] = await tx.execute<RowDataPacket[]>(
        `SELECT o.id FROM email_outbox o JOIN email_changes c ON c.id = o.id
         WHERE c.account_id = ? AND c.consumed_at IS NULL AND c.expires_at > ?
           AND o.mail_kind = 'email_change' AND o.status IN ('sending', 'uncertain')
         LIMIT 1 FOR UPDATE`,
        [accountId, issue.createdAt],
      );
      if (irreversible.length > 0) return "session_invalid";
      await invalidateEmailChanges(tx, accountId, issue.createdAt);
      await tx.execute(
        `UPDATE web_sessions SET password_confirmed_at = ? WHERE id = ?`,
        [issue.createdAt, session.id],
      );
      await tx.execute(
        `INSERT INTO email_changes (
          id, token_digest, account_id, email_digest, email_nonce, email_ciphertext,
          email_auth_tag, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuidBytes(issue.id), digestBytes(issue.tokenDigest), accountId, digestBytes(issue.emailDigest),
          encryptedBytes(issue.encryptedEmail.nonce, 12), encryptedBytes(issue.encryptedEmail.ciphertext),
          encryptedBytes(issue.encryptedEmail.tag, 16), issue.expiresAt, issue.createdAt],
      );
      await insertOutbox(tx, { ...issue.outbox, kind: "email_change", accountId: issue.accountId });
      return "queued";
    }));
  }

  async findPendingEmailChange(digest: Uint8Array, now: Date): Promise<PendingEmailChange | null> {
    return repositoryOperation(async () => {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT account_id, email_nonce, email_ciphertext, email_auth_tag FROM email_changes
         WHERE token_digest = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1`,
        [digestBytes(digest), dateValue(now)],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        accountId: uuidValue(row.account_id),
        nonce: encryptedBytes(row.email_nonce, 12),
        ciphertext: encryptedBytes(row.email_ciphertext),
        tag: encryptedBytes(row.email_auth_tag, 16),
      };
    });
  }

  async consumeEmailChange(
    accountIdInput: string,
    sessionToken: string,
    digest: Uint8Array,
    emailDisplay: string,
    emailNormalized: string,
    consumedAt: Date,
    audit: RecoveryAudit,
  ): Promise<"changed" | "email_unavailable" | "invalid"> {
    return repositoryOperation(() => withTransaction(this.pool, async (tx) => {
      const accountId = uuidBytes(accountIdInput);
      const [accounts] = await tx.execute<RowDataPacket[]>(
        "SELECT state, email_verified_at FROM accounts WHERE id = ? FOR UPDATE",
        [accountId],
      );
      const account = accounts[0];
      if (!account || account.state !== "active" || !(account.email_verified_at instanceof Date)) return "invalid";
      const [sessions] = await tx.execute<RowDataPacket[]>(
        `SELECT password_confirmed_at FROM web_sessions
         WHERE account_id = ? AND session_digest = ? AND revoked_at IS NULL AND expires_at > ?
         LIMIT 1 FOR UPDATE`,
        [accountId, tokenDigest(sessionToken), consumedAt],
      );
      const confirmation = sessions[0]?.password_confirmed_at;
      if (!(confirmation instanceof Date)
        || confirmation.getTime() < consumedAt.getTime() - 30 * 60_000) return "invalid";
      const [changes] = await tx.execute<RowDataPacket[]>(
        `SELECT id, token_digest, expires_at, consumed_at FROM email_changes
         WHERE account_id = ? ORDER BY created_at, id FOR UPDATE`,
        [accountId],
      );
      const current = changes.filter((row) => row.consumed_at === null);
      const selected = current.find((row) => Buffer.from(row.token_digest).equals(digestBytes(digest)));
      if (!selected || current.length !== 1 || dateValue(selected.expires_at).getTime() <= consumedAt.getTime()) {
        return "invalid";
      }
      const [collision] = await tx.execute<RowDataPacket[]>(
        "SELECT id FROM accounts WHERE email_normalized = ? AND id <> ? LIMIT 1",
        [normalizedIdentityBytes(emailNormalized), accountId],
      );
      if (collision.length > 0) {
        await invalidateEmailChanges(tx, accountId, consumedAt, "email_change_unavailable");
        return "email_unavailable";
      }
      await invalidatePasswordResets(tx, accountId, consumedAt);
      let result: ResultSetHeader;
      try {
        [result] = await tx.execute<ResultSetHeader>(
          `UPDATE accounts SET email_display = ?, email_normalized = ?, updated_at = ?,
             version = version + 1, auth_version = auth_version + 1 WHERE id = ?`,
          [emailDisplay, normalizedIdentityBytes(emailNormalized), consumedAt, accountId],
        );
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ER_DUP_ENTRY") {
          await invalidateEmailChanges(tx, accountId, consumedAt, "email_change_unavailable");
          return "email_unavailable";
        }
        throw error;
      }
      if (result.affectedRows !== 1) return invalidRepositoryValue();
      await tx.execute(
        "UPDATE email_changes SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL",
        [consumedAt, accountId],
      );
      await tx.execute(
        `UPDATE email_outbox o JOIN email_changes c ON c.id = o.id
         SET o.status = 'canceled', o.canceled_at = ?, o.last_error_code = 'email_change_consumed',
             o.lease_owner = NULL, o.lease_expires_at = NULL
         WHERE c.account_id = ? AND o.status IN ('pending', 'leased')`,
        [consumedAt, accountId],
      );
      await revokeAll(tx, accountId, consumedAt);
      await insertAudit(tx, "email_changed", accountId, consumedAt, audit);
      return "changed";
    }));
  }
}

async function issuePasswordReset(
  tx: import("mysql2/promise").PoolConnection,
  account: RowDataPacket,
  createIssue: (accountId: string, emailDisplay: string) => PasswordResetIssue,
): Promise<boolean> {
  const issue = createIssue(uuidValue(account.id), account.email_display);
  const [irreversible] = await tx.execute<RowDataPacket[]>(
    `SELECT o.id FROM email_outbox o JOIN password_resets r ON r.id = o.id
     WHERE r.account_id = ? AND r.consumed_at IS NULL AND r.expires_at > ?
       AND o.mail_kind = 'password_reset' AND o.status IN ('sending', 'uncertain')
     LIMIT 1 FOR UPDATE`,
    [account.id, issue.createdAt],
  );
  if (irreversible.length > 0) return false;
  await tx.execute(
    `UPDATE email_outbox o JOIN password_resets r ON r.id = o.id
     SET o.status = 'canceled', o.canceled_at = ?, o.last_error_code = 'reset_superseded',
         o.lease_owner = NULL, o.lease_expires_at = NULL
     WHERE r.account_id = ? AND r.consumed_at IS NULL
       AND o.status IN ('pending', 'leased')`,
    [issue.createdAt, account.id],
  );
  await tx.execute(
    "UPDATE password_resets SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL",
    [issue.createdAt, account.id],
  );
  await tx.execute(
    `INSERT INTO password_resets (id, token_digest, account_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [uuidBytes(issue.id), digestBytes(issue.tokenDigest), account.id, issue.expiresAt, issue.createdAt],
  );
  await insertOutbox(tx, { ...issue.outbox, kind: "password_reset", accountId: uuidValue(account.id) });
  return true;
}

async function revokeAll(tx: import("mysql2/promise").PoolConnection, accountId: Uint8Array, now: Date) {
  await tx.execute<ResultSetHeader>(
    "UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?",
    [now, accountId],
  );
  await tx.execute(
    "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE account_id = ?",
    [now, now, accountId],
  );
}

async function invalidatePasswordResets(
  tx: import("mysql2/promise").PoolConnection,
  accountId: Uint8Array,
  now: Date,
) {
  await tx.execute(
    `UPDATE email_outbox o JOIN password_resets r ON r.id = o.id
     SET o.status = 'canceled', o.canceled_at = ?, o.last_error_code = 'email_changed',
         o.lease_owner = NULL, o.lease_expires_at = NULL
     WHERE r.account_id = ? AND o.status IN ('pending', 'leased')`,
    [now, accountId],
  );
  await tx.execute(
    "UPDATE password_resets SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL",
    [now, accountId],
  );
}

async function invalidateEmailChanges(
  tx: import("mysql2/promise").PoolConnection,
  accountId: Uint8Array,
  now: Date,
  reason = "email_change_superseded",
) {
  if (reason !== "email_change_superseded" && reason !== "email_change_unavailable") {
    return invalidRepositoryValue();
  }
  await tx.execute(
    `UPDATE email_outbox o JOIN email_changes c ON c.id = o.id
     SET o.status = 'canceled', o.canceled_at = ?, o.last_error_code = ?,
         o.lease_owner = NULL, o.lease_expires_at = NULL
     WHERE c.account_id = ? AND c.consumed_at IS NULL AND o.status IN ('pending', 'leased')`,
    [now, reason, accountId],
  );
  await tx.execute(
    "UPDATE email_changes SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL",
    [now, accountId],
  );
}

async function insertAudit(
  tx: import("mysql2/promise").PoolConnection,
  category: "password_changed" | "email_changed",
  accountId: Uint8Array,
  now: Date,
  audit: RecoveryAudit,
) {
  await tx.execute(
    `INSERT INTO auth_audit (id, category, result, account_id, correlation_id, source_hash, created_at)
     VALUES (?, ?, 'succeeded', ?, ?, ?, ?)`,
    [uuidBytes(audit.id), category, accountId, uuidBytes(audit.correlationId), digestBytes(audit.sourceHash), now],
  );
}

async function insertOutbox(
  tx: import("mysql2/promise").PoolConnection,
  outbox: NewEmailOutbox,
) {
  if (!outbox.kind || !outbox.accountId) return invalidRepositoryValue();
  await tx.execute({ sql: `INSERT INTO email_outbox (
      id, mail_kind, account_id, dedupe_key, nonce, ciphertext, auth_tag, available_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)` },
    [uuidBytes(outbox.id), outbox.kind, uuidBytes(outbox.accountId), digestBytes(outbox.dedupeKey),
      encryptedBytes(outbox.nonce, 12), encryptedBytes(outbox.ciphertext), encryptedBytes(outbox.tag, 16),
      outbox.availableAt, outbox.createdAt],
  );
}
