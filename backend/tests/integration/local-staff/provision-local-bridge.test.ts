import { randomBytes } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { LOCAL_STAFF_SERVER_ID } from "../../../src/local-staff/config.js";
import { provisionLocalBridge } from "../../../src/local-staff/provision-local-bridge.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
const credential = () => randomBytes(32).toString("base64url");

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 120_000);

afterAll(async () => database?.stop(), 120_000);

describe("local SkyMP bridge provisioning", () => {
  it("atomically provisions and exactly replays the fixed development identity", async () => {
    const channelCredential = credential();
    const first = await provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v1",
      channelCredential,
    });
    const replay = await provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v1",
      channelCredential,
    });
    expect(first).toEqual({ server: "provisioned", credential: "created" });
    expect(replay).toEqual({ server: "unchanged", credential: "unchanged" });
    expect(JSON.stringify(first)).not.toContain(channelCredential);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT environment, status, current_key_version, capabilities FROM skymp_servers WHERE id = ?",
      [uuidToBuffer(LOCAL_STAFF_SERVER_ID)],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ environment: "development", status: "active", current_key_version: "local-v1" });
  });

  it("rotates only the fixed local credential and preserves foreign rows", async () => {
    const foreign = "018f0000-0000-7000-8000-000000000099";
    await database.pool.query(
      `INSERT INTO skymp_servers
       (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'disabled', 'Foreign', 'foreign-v1', NULL,
       '{"version":1,"allowed":[]}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
      [uuidToBuffer(foreign)],
    );
    const result = await provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v2",
      channelCredential: credential(),
    });
    expect(result).toEqual({ server: "updated", credential: "rotated" });
    const [foreignRows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, current_key_version FROM skymp_servers WHERE id = ?",
      [uuidToBuffer(foreign)],
    );
    expect(foreignRows[0]).toEqual(expect.objectContaining({ status: "disabled", current_key_version: "foreign-v1" }));
  });

  it("fails closed when a revoked local credential is presented again", async () => {
    const revokedCredential = credential();
    await provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v3",
      channelCredential: revokedCredential,
    });
    await database.pool.query(
      "UPDATE bridge_channel_credentials SET revoked_at = UTC_TIMESTAMP(6) WHERE server_id = ? AND revoked_at IS NULL",
      [uuidToBuffer(LOCAL_STAFF_SERVER_ID)],
    );

    await expect(provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v3",
      channelCredential: revokedCredential,
    })).rejects.toThrow("local_bridge_credential_rotation_required");

    await expect(provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v3",
      channelCredential: credential(),
    })).resolves.toEqual({ server: "unchanged", credential: "created" });
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS active FROM bridge_channel_credentials WHERE server_id = ? AND revoked_at IS NULL",
      [uuidToBuffer(LOCAL_STAFF_SERVER_ID)],
    );
    expect(Number(rows[0]?.active)).toBe(1);
  });

  it("rolls back every mutation if credential insertion fails", async () => {
    await expect(provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-failed",
      channelCredential: credential(),
    }, { afterServerWrite: () => { throw new Error("synthetic_failure"); } })).rejects.toThrow("local_bridge_provision_failed");
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT current_key_version FROM skymp_servers WHERE id = ?",
      [uuidToBuffer(LOCAL_STAFF_SERVER_ID)],
    );
    expect(rows[0]?.current_key_version).not.toBe("local-failed");
  });
});
