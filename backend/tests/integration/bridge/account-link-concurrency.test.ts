import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MySqlAccountLinkService } from "../../../src/bridge/admission/account-link-service.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-09T13:00:00.000Z");
const serverId = "01900000-0000-7000-8000-000000001001";
const accountId = "01900000-0000-7000-8000-000000001002";
let database: TestMariaDb;
let uuidCounter = 2_000;
let byteCounter = 40;

function uuid(): string {
  return `01900000-0000-7000-8000-${String(uuidCounter++).padStart(12, "0")}`;
}

function server(nonce: number): AuthenticatedSkyMpServer {
  return {
    id: serverId, environment: "test", publicName: "Concurrency", capabilities: ["admission"], keyVersion: "v1",
    requestDigest: Buffer.alloc(32, nonce), requestTimestamp: now,
    nonceDigest: Buffer.alloc(32, nonce), nonceExpiresAt: new Date("2026-08-09T13:02:00.000Z"),
  };
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  await database.pool.execute(
    `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
     VALUES (?, 'test', 'active', 'Concurrency', 'v1', '{"version":1,"allowed":["admission"]}', ?, ?)`,
    [uuidToBuffer(serverId), now, now],
  );
  await database.pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, auth_version, created_at, updated_at
    ) VALUES (?, 'concurrency@example.test', ?, 'Concurrency Hero', ?, '$argon2id$synthetic', ?,
      'seven-edicts-v1', ?, 'active', 1, 'approved', 1, ?, ?)`,
    [uuidToBuffer(accountId), Buffer.from("concurrency@example.test"), Buffer.from("concurrency hero"), now, now, now, now],
  );
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("account-link redemption concurrency", () => {
  it("returns one durable binding across twenty-five concurrent retries", async () => {
    const service = new MySqlAccountLinkService({
      pool: database.pool, clock: { now: () => new Date(now) },
      random: { uuidV7: uuid, bytes: (length) => Buffer.alloc(length, byteCounter++) },
      ticketDigestKey: Buffer.alloc(32, 0x61), audience: "skymp:test:veloria-one",
      environment: "test", lifetimeSeconds: 60,
    });
    const created = await service.create({ connectionGuid: "76561198000000002", server: server(1) });
    await service.approve({ userCode: created.userCode, accountId });
    const results = await Promise.all(Array.from({ length: 25 }, (_unused, index) => service.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000002",
      actorReference: "actor:concurrency",
      server: server(index + 2),
    })));
    expect(results.every((result) => result.status === "accepted")).toBe(true);
    const bindingIds = new Set(results.map((result) => result.status === "accepted" ? result.binding.bindingId : "pending"));
    expect(bindingIds.size).toBe(1);
    const [bindings] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM game_connections WHERE account_id = ?",
      [uuidToBuffer(accountId)],
    );
    expect(bindings).toHaveLength(1);
    const [tickets] = await database.pool.query<RowDataPacket[]>(
      "SELECT consumed_at FROM game_tickets WHERE account_id = ?",
      [uuidToBuffer(accountId)],
    );
    expect(tickets).toEqual([{ consumed_at: now }]);
  });
});
