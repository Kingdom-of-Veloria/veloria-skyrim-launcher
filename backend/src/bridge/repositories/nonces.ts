import type { PoolConnection } from "mysql2/promise";

export interface SecurityNonce {
  id: string;
  serverId: string;
  nonceDigest: Uint8Array;
  expiresAt: Date;
  createdAt: Date;
}

export async function createSecurityNonce(
  connection: PoolConnection,
  nonce: SecurityNonce,
): Promise<SecurityNonce> {
  try {
    await connection.execute(
      `INSERT INTO security_nonces (id, server_id, nonce_digest, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [
        nonce.id,
        nonce.serverId,
        Buffer.from(nonce.nonceDigest),
        nonce.expiresAt,
        nonce.createdAt,
      ],
    );
    return nonce;
  } catch {
    throw new Error("bridge_repository_conflict");
  }
}

export async function pruneExpiredSecurityNonces(
  connection: PoolConnection,
  expiredBefore: Date,
): Promise<void> {
  await connection.execute("DELETE FROM security_nonces WHERE expires_at < ?", [expiredBefore]);
}
