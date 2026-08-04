export interface EncryptedEmailOutboxPayload {
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

export interface NewEmailOutbox extends EncryptedEmailOutboxPayload {
  readonly id: string;
  readonly dedupeKey: Buffer;
  readonly availableAt: Date;
  readonly createdAt: Date;
}

export interface ClaimedEmailOutbox extends EncryptedEmailOutboxPayload {
  readonly id: string;
  readonly leaseOwner: string;
  readonly attemptCount: number;
}

export interface EmailOutboxRepository {
  claim(leaseOwner: string, now: Date, leaseExpiresAt: Date): Promise<ClaimedEmailOutbox | null>;
  markSent(id: string, leaseOwner: string, sentAt: Date): Promise<void>;
  markFailed(id: string, leaseOwner: string, errorCode: string, retryAt: Date): Promise<void>;
}

interface OutboxRow extends RowDataPacket {
  id: Uint8Array;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  auth_tag: Uint8Array;
  attempt_count: number;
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
    return repositoryOperation(() => withTransaction(this.pool, async (transaction) => {
      const [rows] = await transaction.execute<OutboxRow[]>(
        `SELECT id, nonce, ciphertext, auth_tag, attempt_count
         FROM email_outbox
         WHERE status = 'pending' AND available_at <= ?
           AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
         ORDER BY available_at, created_at
         LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [now, now],
      );
      const row = rows[0];
      if (!row) return null;
      const [result] = await transaction.execute<ResultSetHeader>(
        `UPDATE email_outbox
         SET lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1
         WHERE id = ? AND status = 'pending'`,
        [owner, leaseExpiresAt, row.id],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
      return {
        id: uuidValue(row.id),
        leaseOwner,
        attemptCount: row.attempt_count + 1,
        nonce: exactBuffer(row.nonce, 12),
        ciphertext: exactBuffer(row.ciphertext),
        tag: exactBuffer(row.auth_tag, 16),
      };
    }));
  }

  async markSent(id: string, leaseOwner: string, sentAt: Date): Promise<void> {
    await repositoryOperation(async () => {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE email_outbox SET status = 'sent', sent_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND status = 'pending' AND lease_owner = ?`,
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
         WHERE id = ? AND status = 'pending' AND lease_owner = ?`,
        [dateValue(retryAt), errorCode, uuidBytes(id), uuidBytes(leaseOwner)],
      );
      if (result.affectedRows !== 1) return invalidRepositoryValue();
    });
  }
}
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { withTransaction } from "../db/transaction.js";
import { dateValue, invalidRepositoryValue, repositoryOperation, uuidBytes, uuidValue } from "./boundary.js";
