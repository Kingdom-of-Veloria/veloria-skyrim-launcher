import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import { dateValue, invalidRepositoryValue, repositoryOperation, uuidBytes, uuidValue } from "./boundary.js";
import type { TransactionalMailKind } from "../mail/mailer.js";

export interface EncryptedEmailOutboxPayload {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

export interface NewEmailOutbox extends EncryptedEmailOutboxPayload {
  readonly id: string;
  readonly kind?: TransactionalMailKind;
  readonly accountId?: string;
  readonly dedupeKey: Buffer;
  readonly availableAt: Date;
  readonly createdAt: Date;
}

export interface ClaimedEmailOutbox extends EncryptedEmailOutboxPayload {
  readonly id: string;
  readonly kind?: TransactionalMailKind;
  readonly leaseOwner: string;
  readonly attemptCount: number;
}

export interface EmailOutboxRepository {
  claim(leaseOwner: string, now: Date, leaseExpiresAt: Date): Promise<ClaimedEmailOutbox | null>;
  beginDelivery(id: string, leaseOwner: string, now: Date): Promise<boolean>;
  markSent(id: string, leaseOwner: string, sentAt: Date): Promise<void>;
  markFailed(id: string, leaseOwner: string, errorCode: string, retryAt: Date): Promise<void>;
  markUncertain(id: string, leaseOwner: string, uncertainAt: Date): Promise<void>;
}

interface OutboxRow extends RowDataPacket {
  id: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  auth_tag: Uint8Array;
  attempt_count: number;
  mail_kind: TransactionalMailKind;
  status: string;
  lease_owner: Uint8Array | null;
  lease_expires_at: Date | null;
}

interface CandidateRow extends RowDataPacket {
  id: Uint8Array;
  account_id: Uint8Array;
  mail_kind: TransactionalMailKind;
}

interface AccountRow extends RowDataPacket {
  email_verified_at: Date | null;
  state: string;
}

interface CredentialRow extends RowDataPacket {
  id: Uint8Array;
  consumed_at: Date | null;
  expires_at: Date;
}

function exactBuffer(value: unknown, length?: number): Buffer {
  if (!(value instanceof Uint8Array) || (length !== undefined && value.byteLength !== length)) {
    return invalidRepositoryValue();
  }
  return Buffer.from(value);
}

export class MySqlEmailOutboxRepository implements EmailOutboxRepository {
  constructor(private readonly pool: Pool) {}

  async claim(leaseOwner: string, now: Date, leaseExpiresAt: Date): Promise<ClaimedEmailOutbox | null> {
    const owner = uuidBytes(leaseOwner);
    dateValue(now);
    dateValue(leaseExpiresAt);
    if (leaseExpiresAt.getTime() <= now.getTime()) return invalidRepositoryValue();
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [candidates] = await transaction.execute<CandidateRow[]>(
        `SELECT o.id, COALESCE(o.account_id, v.account_id) AS account_id, o.mail_kind
         FROM email_outbox o LEFT JOIN email_verifications v ON v.id = o.id
         WHERE o.available_at <= ? AND (
           (o.status = 'pending' AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= ?)) OR
           (o.status IN ('leased', 'sending') AND o.lease_expires_at <= ?)
         )
         ORDER BY o.available_at, o.created_at LIMIT 1`,
        [now, now, now],
      );
      const candidate = candidates[0];
      if (!candidate || !(candidate.account_id instanceof Uint8Array)) return null;
      const state = await lockDeliveryState(
        transaction, candidate.account_id, candidate.id, candidate.mail_kind,
      );
      if (!state) return null;
      const { account, verification, outbox, current } = state;
      const dispatchable = (outbox.status === "pending"
          && (!(outbox.lease_expires_at instanceof Date)
            || outbox.lease_expires_at.getTime() <= now.getTime()))
        || ((outbox.status === "leased" || outbox.status === "sending")
          && outbox.lease_expires_at instanceof Date
          && outbox.lease_expires_at.getTime() <= now.getTime());
      if (!dispatchable) return null;
      if (!isCurrentEligible(candidate.mail_kind, account, verification, current, now)) {
        await cancelOutbox(transaction, candidate.id, now);
        return null;
      }
      if (outbox.status === "sending") {
        await markOutboxUncertain(transaction, candidate.id, now);
        return null;
      }
      const [result] = await transaction.execute<ResultSetHeader>(
        `UPDATE email_outbox
         SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1
         WHERE id = ?`,
        [owner, leaseExpiresAt, candidate.id],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
      return {
        id: uuidValue(candidate.id),
        kind: candidate.mail_kind,
        leaseOwner,
        attemptCount: outbox.attempt_count + 1,
        nonce: exactBuffer(outbox.nonce, 12),
        ciphertext: exactBuffer(outbox.ciphertext),
        tag: exactBuffer(outbox.auth_tag, 16),
      };
    }));
  }

  async beginDelivery(id: string, leaseOwner: string, now: Date): Promise<boolean> {
    const outboxId = uuidBytes(id);
    const owner = uuidBytes(leaseOwner);
    dateValue(now);
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [matches] = await transaction.execute<CandidateRow[]>(
        `SELECT COALESCE(o.account_id, v.account_id) AS account_id, o.id, o.mail_kind
         FROM email_outbox o LEFT JOIN email_verifications v ON v.id = o.id
         WHERE o.id = ? LIMIT 1`,
        [outboxId],
      );
      const match = matches[0];
      if (!match || !(match.account_id instanceof Uint8Array)) return false;
      const state = await lockDeliveryState(transaction, match.account_id, outboxId, match.mail_kind);
      if (!state) return false;
      const { account, verification, outbox, current } = state;
      const ownsLiveLease = outbox.status === "leased"
        && outbox.lease_owner instanceof Uint8Array
        && Buffer.from(outbox.lease_owner).equals(owner)
        && outbox.lease_expires_at instanceof Date
        && outbox.lease_expires_at.getTime() > now.getTime();
      if (!ownsLiveLease) return false;
      if (!isCurrentEligible(match.mail_kind, account, verification, current, now)) {
        await cancelOutbox(transaction, outboxId, now);
        return false;
      }
      const [result] = await transaction.execute<ResultSetHeader>(
        `UPDATE email_outbox SET status = 'sending'
         WHERE id = ? AND status = 'leased' AND lease_owner = ?`,
        [outboxId, owner],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
      return true;
    }));
  }

  async markSent(id: string, leaseOwner: string, sentAt: Date): Promise<void> {
    await repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE email_outbox SET status = 'sent', sent_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'sending' AND lease_owner = ?`,
        [dateValue(sentAt), uuidBytes(id), uuidBytes(leaseOwner)],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
    });
  }

  async markFailed(id: string, leaseOwner: string, errorCode: string, retryAt: Date): Promise<void> {
    if (errorCode !== "delivery_failed") return invalidRepositoryValue();
    await repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE email_outbox
         SET status = IF(attempt_count >= 10, 'dead', 'pending'), available_at = ?,
             last_error_code = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'sending' AND lease_owner = ?`,
        [dateValue(retryAt), errorCode, uuidBytes(id), uuidBytes(leaseOwner)],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
    });
  }

  async markUncertain(id: string, leaseOwner: string, uncertainAt: Date): Promise<void> {
    await repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE email_outbox
         SET status = 'uncertain', last_error_code = 'delivery_uncertain',
             lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'sending' AND lease_owner = ?`,
        [uuidBytes(id), uuidBytes(leaseOwner)],
      );
      dateValue(uncertainAt);
      if (result.affectedRows !== 1) return invalidRepositoryValue();
    });
  }
}

async function lockDeliveryState(
  transaction: import("mysql2/promise").PoolConnection,
  accountId: Uint8Array,
  outboxId: Uint8Array,
  kind: TransactionalMailKind,
): Promise<{
  account: AccountRow;
  verification: CredentialRow;
  outbox: OutboxRow;
  current: CredentialRow[];
} | null> {
  const [accounts] = await transaction.execute<AccountRow[]>(
    "SELECT email_verified_at, state FROM accounts WHERE id = ? FOR UPDATE",
    [accountId],
  );
  const account = accounts[0];
  if (!account) return null;
  const table = kind === "verification" ? "email_verifications"
    : kind === "password_reset" ? "password_resets" : "email_changes";
  const [verifications] = await transaction.execute<CredentialRow[]>(
    `SELECT id, consumed_at, expires_at FROM ${table}
     WHERE account_id = ? ORDER BY created_at, id FOR UPDATE`,
    [accountId],
  );
  const verification = verifications.find((row) =>
    row.id instanceof Uint8Array && Buffer.from(row.id).equals(Buffer.from(outboxId)));
  if (!verification) return null;
  const [outboxes] = await transaction.execute<OutboxRow[]>(
    `SELECT id, mail_kind, nonce, ciphertext, auth_tag, attempt_count, status, lease_owner, lease_expires_at
     FROM email_outbox WHERE id = ? FOR UPDATE`,
    [outboxId],
  );
  const outbox = outboxes[0];
  if (!outbox) return null;
  return {
    account,
    verification,
    outbox,
    current: verifications.filter((row) => row.consumed_at === null),
  };
}

function isCurrentEligible(
  kind: TransactionalMailKind,
  account: AccountRow,
  verification: CredentialRow,
  current: CredentialRow[],
  now: Date,
): boolean {
  const accountEligible = account.state === "active" && (
    kind === "verification"
      ? account.email_verified_at === null
      : account.email_verified_at instanceof Date
  );
  return accountEligible
    && verification.consumed_at === null
    && dateValue(verification.expires_at).getTime() > now.getTime()
    && current.length === 1
    && current[0]?.id instanceof Uint8Array
    && Buffer.from(current[0].id).equals(Buffer.from(verification.id));
}

async function cancelOutbox(
  transaction: import("mysql2/promise").PoolConnection,
  id: Uint8Array,
  canceledAt: Date,
): Promise<void> {
  await transaction.execute(
    `UPDATE email_outbox
     SET status = 'canceled', canceled_at = ?, last_error_code = 'verification_ineligible',
         lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ? AND status IN ('pending', 'leased', 'sending')`,
    [canceledAt, id],
  );
}

async function markOutboxUncertain(
  transaction: import("mysql2/promise").PoolConnection,
  id: Uint8Array,
  uncertainAt: Date,
): Promise<void> {
  dateValue(uncertainAt);
  await transaction.execute(
    `UPDATE email_outbox
     SET status = 'uncertain', last_error_code = 'delivery_uncertain',
         lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ? AND status = 'sending'`,
    [id],
  );
}
