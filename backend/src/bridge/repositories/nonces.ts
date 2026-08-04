import type { PoolConnection } from "mysql2/promise";
import { redactedConnection, uuidBuffer } from "./boundary.js";

export interface SecurityNonce {
  id: string;
  serverId: string;
  nonceDigest: Uint8Array;
  expiresAt: Date;
  createdAt: Date;
}

export type StoredSecurityNonce = Omit<SecurityNonce, "nonceDigest">;

export async function createSecurityNonce(
  connection: PoolConnection,
  nonce: SecurityNonce,
): Promise<StoredSecurityNonce> {
  connection = redactedConnection(connection);
  try {
    await connection.execute(
      `INSERT INTO security_nonces (id, server_id, nonce_digest, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        uuidBuffer(nonce.id),
        uuidBuffer(nonce.serverId),
        Buffer.from(nonce.nonceDigest),
        nonce.expiresAt,
        nonce.createdAt,
      ],
    );
    return {
      id: nonce.id,
      serverId: nonce.serverId,
      expiresAt: nonce.expiresAt,
      createdAt: nonce.createdAt,
    };
  } catch (error) { throw error; }
}

export async function pruneExpiredSecurityNonces(
  connection: PoolConnection,
  expiredBefore: Date,
): Promise<void> {
  connection = redactedConnection(connection);
  await connection.execute("DELETE FROM security_nonces WHERE expires_at < ?", [expiredBefore]);
}
