import { createHash, randomUUID } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { uuidToBuffer } from "../db/uuid.js";
import { LOCAL_STAFF_SERVER_ID } from "./config.js";

const digestDomain = "veloria:bridge-channel:v1\0";
const capabilities = Object.freeze([
  "admission", "actions", "economy.transfer", "events",
  "inventory.mutate", "world-drop.claim", "world-cells.lease", "world-cells.mutate",
]);

export interface LocalBridgeKeyMaterial {
  readonly serverKeyVersion: string;
  readonly channelCredential: string;
}

export interface LocalBridgeProvisionResult {
  readonly server: "provisioned" | "updated" | "unchanged";
  readonly credential: "created" | "rotated" | "unchanged";
}

interface ProvisionHooks {
  afterServerWrite?(): void | Promise<void>;
  beforeCommit?(): void | Promise<void>;
}

function validKeys(keys: LocalBridgeKeyMaterial): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/u.test(keys.serverKeyVersion)
    && /^[A-Za-z0-9_-]{43}$/u.test(keys.channelCredential);
}

function credentialDigest(credential: string): Buffer {
  return createHash("sha256").update(digestDomain, "utf8").update(credential, "ascii").digest();
}

export async function provisionLocalBridge(
  pool: Pool,
  keys: LocalBridgeKeyMaterial,
  hooks: ProvisionHooks = {},
): Promise<LocalBridgeProvisionResult> {
  if (!validKeys(keys)) throw new Error("local_bridge_provision_failed");
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const serverId = uuidToBuffer(LOCAL_STAFF_SERVER_ID);
    const [servers] = await connection.query<RowDataPacket[]>(
      "SELECT environment, status, current_key_version FROM skymp_servers WHERE id = ? FOR UPDATE",
      [serverId],
    );
    if (servers[0]?.environment === "production") throw new Error("local_bridge_provision_failed");
    const serverState: LocalBridgeProvisionResult["server"] = servers.length === 0
      ? "provisioned"
      : (servers[0]?.environment === "development" && servers[0]?.status === "active"
          && servers[0]?.current_key_version === keys.serverKeyVersion ? "unchanged" : "updated");
    const capabilityJson = JSON.stringify({ version: 1, allowed: capabilities });
    if (servers.length === 0) {
      await connection.query(
        `INSERT INTO skymp_servers
         (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
         VALUES (?, 'development', 'active', 'Veloria Local Staff Test', ?, NULL, ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
        [serverId, keys.serverKeyVersion, capabilityJson],
      );
    } else if (serverState === "updated") {
      await connection.query(
        `UPDATE skymp_servers SET environment = 'development', status = 'active', public_name = 'Veloria Local Staff Test',
         current_key_version = ?, next_key_version = NULL, capabilities = ?, updated_at = UTC_TIMESTAMP(6) WHERE id = ?`,
        [keys.serverKeyVersion, capabilityJson, serverId],
      );
    }
    await hooks.afterServerWrite?.();

    const digest = credentialDigest(keys.channelCredential);
    const [existing] = await connection.query<RowDataPacket[]>(
      `SELECT id, revoked_at, expires_at > UTC_TIMESTAMP(6) AS unexpired
       FROM bridge_channel_credentials
       WHERE server_id = ? AND credential_digest = ?
       FOR UPDATE`,
      [serverId, digest],
    );
    if (existing.length > 0
      && (existing[0]?.revoked_at !== null || Number(existing[0]?.unexpired) !== 1)) {
      throw new Error("local_bridge_credential_rotation_required");
    }
    let credentialState: LocalBridgeProvisionResult["credential"] = "unchanged";
    if (existing.length === 0) {
      const [active] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM bridge_channel_credentials WHERE server_id = ? AND revoked_at IS NULL FOR UPDATE",
        [serverId],
      );
      credentialState = active.length === 0 ? "created" : "rotated";
      await connection.query(
        "UPDATE bridge_channel_credentials SET revoked_at = UTC_TIMESTAMP(6), reservation_token = NULL, reservation_expires_at = NULL WHERE server_id = ? AND revoked_at IS NULL",
        [serverId],
      );
      await connection.query(
        `INSERT INTO bridge_channel_credentials
         (id, server_id, environment, scopes, credential_digest, key_version, created_at, expires_at, revoked_at, reservation_token, reservation_expires_at)
         VALUES (?, ?, 'development', '{"version":1,"allowed":["events:read","events:ack"]}', ?, 'sha256-v1',
         UTC_TIMESTAMP(6), TIMESTAMPADD(DAY, 7, UTC_TIMESTAMP(6)), NULL, NULL, NULL)`,
        [uuidToBuffer(randomUUID()), serverId, digest],
      );
    }
    await hooks.beforeCommit?.();
    await connection.commit();
    return Object.freeze({ server: serverState, credential: credentialState });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    if (error instanceof Error && error.message === "local_bridge_credential_rotation_required") {
      throw error;
    }
    throw new Error("local_bridge_provision_failed");
  } finally {
    connection.release();
  }
}
