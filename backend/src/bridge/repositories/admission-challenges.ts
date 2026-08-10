import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import { dateValue, invalidRepositoryValue, requiredTokenDigest, uuidBytes } from "../../repositories/boundary.js";

export interface NewAdmissionChallenge {
  readonly id: string;
  readonly serverId: string;
  readonly deviceCodeDigest: Uint8Array;
  readonly userCodeDigest: Uint8Array;
  readonly connectionGuidDigest: Uint8Array;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export async function createAdmissionChallenge(
  connection: Pick<PoolConnection, "execute">,
  input: NewAdmissionChallenge,
): Promise<void> {
  const id = uuidBytes(input.id);
  const serverId = uuidBytes(input.serverId);
  const deviceCodeDigest = requiredTokenDigest(input.deviceCodeDigest);
  const userCodeDigest = requiredTokenDigest(input.userCodeDigest);
  const connectionGuidDigest = requiredTokenDigest(input.connectionGuidDigest);
  const createdAt = dateValue(input.createdAt);
  const expiresAt = dateValue(input.expiresAt);
  const lifetimeMs = expiresAt.getTime() - createdAt.getTime();
  if (lifetimeMs < 1_000 || lifetimeMs > 60_000) return invalidRepositoryValue();
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO skymp_admission_challenges (
      challenge_id, device_code_digest, user_code_digest, server_id, connection_guid_digest,
      state, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [id, deviceCodeDigest, userCodeDigest, serverId, connectionGuidDigest, expiresAt, createdAt, createdAt],
  );
  if (result.affectedRows !== 1) return invalidRepositoryValue();
}
