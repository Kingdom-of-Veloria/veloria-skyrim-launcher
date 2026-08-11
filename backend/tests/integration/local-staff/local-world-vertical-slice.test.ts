import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLocalStaffApp } from "../../../src/app.js";
import { ReferenceHttpSigner } from "../../../src/reference-skymp-adapter/index.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { createDatabasePool } from "../../../src/db/pool.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { LOCAL_STAFF_SERVER_ID } from "../../../src/local-staff/config.js";
import { provisionLocalBridge } from "../../../src/local-staff/provision-local-bridge.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
const stateRoot = path.join(path.parse(process.cwd()).root, "VeloriaLocalWorldTestState", String(process.pid));
const requestSecret = Buffer.alloc(32, 0x41);
const provisionedCredential = Buffer.alloc(32, 0x42).toString("base64url");
const now = new Date("2026-08-11T18:00:00.000Z");

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => {
  await rm(stateRoot, { recursive: true, force: true });
  await database?.stop();
}, 120_000);

describe("supervised local world backend boundary", () => {
  it("provisions the fixed server and accepts its HMAC-authenticated channel handshake", async () => {
    expect(await provisionLocalBridge(database.pool, {
      serverKeyVersion: "local-v1",
      channelCredential: provisionedCredential,
    })).toEqual({ server: "provisioned", credential: "created" });

    await rm(stateRoot, { recursive: true, force: true });
    await mkdir(path.join(stateRoot, "secrets"), { recursive: true });
    const serverKeysFile = path.join(stateRoot, "secrets", "server-keys.json");
    const channelKeysFile = path.join(stateRoot, "secrets", "channel-keys.json");
    const operatorKeysFile = path.join(stateRoot, "secrets", "operator-keys.json");
    await writeFile(serverKeysFile, `${JSON.stringify({ schemaVersion: 1, servers: [{
      serverId: LOCAL_STAFF_SERVER_ID, current: { version: "local-v1", secret: requestSecret.toString("base64url") },
    }] })}\n`);
    await writeFile(channelKeysFile, `${JSON.stringify({ schemaVersion: 1, current: {
      version: "local-v1", secret: Buffer.alloc(32, 0x44).toString("base64url"),
    } })}\n`);
    await writeFile(operatorKeysFile, `${JSON.stringify({ schemaVersion: 1, operators: [{
      operatorId: "operator:local-staff-supervisor", status: "active",
      capabilitySha256: createHash("sha256").update(Buffer.alloc(32, 0x45)).digest("hex"),
    }] })}\n`);
    const appPool = createDatabasePool({ url: database.databaseUrl, environment: "development" });
    const app = await buildLocalStaffApp({
      dependencies: { clock: { now: () => new Date(now) } },
      authoritativeSkyMpAuthentication: {
        databasePool: appPool,
        serverKeysFile,
        channelKeysFile,
        redisUrl: "redis://127.0.0.1:36379",
        redisClientFactory: () => ({
          set: async () => "OK" as const,
          get: async () => null,
          del: async () => 0,
          ping: async () => "PONG" as const,
          quit: async () => "OK" as const,
        }),
      },
      authoritativeSkyMpAdmission: {
        databasePool: appPool,
        ticketDigestKey: Buffer.alloc(32, 0x46),
        audience: "skymp:development:veloria-one",
      },
      authoritativeBridgeOperations: { databasePool: appPool, operatorKeysFile },
    });
    try {
      const signer = new ReferenceHttpSigner({
        serverId: LOCAL_STAFF_SERVER_ID,
        keyVersion: "local-v1",
        secret: requestSecret,
        clock: { now: () => new Date(now) },
        random: { nonce: () => randomBytes(24).toString("base64url") },
      });
      const request = signer.sign("POST", "/internal/skymp/v1/channels", Buffer.from("{}", "utf8"));
      const response = await app.inject({
        method: request.method,
        url: request.target,
        headers: request.headers,
        payload: request.body,
      });
      expect(response.statusCode, response.body).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({ scopes: ["events:read", "events:ack"] });
      expect(response.body).not.toContain(requestSecret.toString("base64url"));

      const [state] = await database.pool.execute<RowDataPacket[]>(
        `SELECT
          (SELECT COUNT(*) FROM skymp_servers WHERE id = ? AND environment = 'development' AND status = 'active') AS servers,
          (SELECT COUNT(*) FROM bridge_channel_credentials WHERE server_id = ? AND revoked_at IS NULL) AS active_credentials`,
        [uuidToBuffer(LOCAL_STAFF_SERVER_ID), uuidToBuffer(LOCAL_STAFF_SERVER_ID)],
      );
      expect(state[0]).toEqual({ servers: "1", active_credentials: "2" });
    } finally {
      await app.close();
    }
  }, 180_000);
});
