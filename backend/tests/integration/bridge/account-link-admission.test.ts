import type mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../src/db/migrate.js";
import { MySqlAccountLinkService } from "../../../src/bridge/admission/account-link-service.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
let connection: mysql.PoolConnection;

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  connection = await database.pool.getConnection();
}, 180_000);

afterAll(async () => {
  connection?.release();
  await database?.stop();
});

describe("account-link admission persistence", () => {
  it("creates a hash-only challenge table with closed state and ownership constraints", async () => {
    const [columns] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT column_name, column_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = 'skymp_admission_challenges'
      ORDER BY ordinal_position
    `);
    expect(columns.map((row) => row.column_name)).toEqual([
      "challenge_id", "device_code_digest", "user_code_digest", "server_id",
      "connection_guid_digest", "account_id", "game_ticket_id", "state",
      "expires_at", "approved_at", "redeemed_at", "created_at", "updated_at",
    ]);
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ column_name: "challenge_id", column_type: "binary(16)" }),
      expect.objectContaining({ column_name: "device_code_digest", column_type: "binary(32)" }),
      expect.objectContaining({ column_name: "user_code_digest", column_type: "binary(32)" }),
      expect.objectContaining({ column_name: "connection_guid_digest", column_type: "binary(32)" }),
    ]));
    expect(columns.some((row) => /(^|_)(device_code|user_code|connection_guid)$/iu.test(String(row.column_name)))).toBe(false);

    const [indexes] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT index_name, non_unique, column_name
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'skymp_admission_challenges'
      ORDER BY index_name, seq_in_index
    `);
    expect(indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ index_name: "uq_skymp_admission_challenges_device_digest", non_unique: "0", column_name: "device_code_digest" }),
      expect.objectContaining({ index_name: "uq_skymp_admission_challenges_user_digest", non_unique: "0", column_name: "user_code_digest" }),
    ]));

    const [checks] = await connection.query<mysql.RowDataPacket[]>(`
      SELECT constraint_name FROM information_schema.table_constraints
      WHERE constraint_schema = DATABASE() AND table_name = 'skymp_admission_challenges'
        AND constraint_type = 'CHECK'
      ORDER BY constraint_name
    `);
    expect(checks.map((row) => row.constraint_name)).toEqual(expect.arrayContaining([
      "chk_skymp_admission_challenges_approval",
      "chk_skymp_admission_challenges_expiry",
      "chk_skymp_admission_challenges_state",
    ]));
  });

  it("creates, approves, and atomically redeems without exposing any ticket", async () => {
    const now = new Date("2026-08-09T12:00:00.000Z");
    const serverId = "01900000-0000-7000-8000-000000000101";
    const accountId = "01900000-0000-7000-8000-000000000102";
    let uuidCounter = 200;
    let byteCounter = 10;
    const service = new MySqlAccountLinkService({
      pool: database.pool,
      clock: { now: () => new Date(now) },
      random: {
        uuidV7: () => `01900000-0000-7000-8000-${String(uuidCounter++).padStart(12, "0")}`,
        bytes: (length) => Buffer.alloc(length, byteCounter++),
      },
      ticketDigestKey: Buffer.alloc(32, 0x71),
      audience: "skymp:test:veloria-one",
      environment: "test",
      lifetimeSeconds: 60,
    });
    await connection.execute(
      `INSERT INTO skymp_servers (
        id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at
      ) VALUES (?, 'test', 'active', 'Account Link', 'v1', '{"version":1,"allowed":["admission"]}', ?, ?)`,
      [uuidToBuffer(serverId), now, now],
    );
    await connection.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
        whitelist_state, auth_version, created_at, updated_at
      ) VALUES (?, 'link@example.test', ?, 'Link Hero', ?, '$argon2id$synthetic', ?,
        'seven-edicts-v1', ?, 'active', 1, 'approved', 1, ?, ?)`,
      [uuidToBuffer(accountId), Buffer.from("link@example.test"), Buffer.from("link hero"), now, now, now, now],
    );
    const server: AuthenticatedSkyMpServer = {
      id: serverId,
      environment: "test",
      publicName: "Account Link",
      capabilities: ["admission"],
      keyVersion: "v1",
      requestDigest: Buffer.alloc(32, 0x31),
      requestTimestamp: now,
      nonceDigest: Buffer.alloc(32, 0x32),
      nonceExpiresAt: new Date("2026-08-09T12:02:00.000Z"),
    };

    const created = await service.create({ connectionGuid: "76561198000000001", server });
    expect(created).toMatchObject({
      schemaVersion: 1,
      userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u),
      deviceCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2026-08-09T12:01:00.000Z",
    });
    await expect(service.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000999",
      actorReference: "actor:link-hero",
      server: { ...server, nonceDigest: Buffer.alloc(32, 0x35) },
    })).rejects.toMatchObject({ code: "connection_changed" });
    await expect(service.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000001",
      actorReference: "actor:link-hero",
      server: { ...server, id: "01900000-0000-7000-8000-000000000199", nonceDigest: Buffer.alloc(32, 0x36) },
    })).rejects.toMatchObject({ code: "challenge_denied" });
    expect(await service.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000001",
      actorReference: "actor:link-hero",
      server: { ...server, nonceDigest: Buffer.alloc(32, 0x33) },
    })).toEqual({ schemaVersion: 1, status: "pending", retryAfterMs: 1_000 });

    const approved = await service.approve({ userCode: created.userCode, accountId });
    expect(approved).toEqual({ schemaVersion: 1, status: "approved" });
    expect(JSON.stringify(approved).toLowerCase()).not.toContain("ticket");
    await expect(service.approve({ userCode: created.userCode, accountId }))
      .rejects.toMatchObject({ code: "challenge_denied" });

    const accepted = await service.redeem({
      deviceCode: created.deviceCode,
      connectionGuid: "76561198000000001",
      actorReference: "actor:link-hero",
      server: { ...server, nonceDigest: Buffer.alloc(32, 0x34) },
    });
    expect(accepted).toMatchObject({
      schemaVersion: 1,
      status: "accepted",
      binding: {
        character: { id: accountId, displayName: "Link Hero" },
        expiresAt: "2026-08-09T12:01:00.000Z",
      },
    });
    expect(JSON.stringify(accepted).toLowerCase()).not.toContain("ticket");

    const [challenges] = await connection.query<mysql.RowDataPacket[]>(
      `SELECT state, device_code_digest, user_code_digest, connection_guid_digest,
        account_id, game_ticket_id FROM skymp_admission_challenges WHERE challenge_id = ?`,
      [uuidToBuffer(created.challengeId)],
    );
    expect(challenges).toHaveLength(1);
    expect(challenges[0]).toMatchObject({ state: "redeemed", account_id: uuidToBuffer(accountId) });
    expect(JSON.stringify(challenges)).not.toContain(created.deviceCode);
    expect(JSON.stringify(challenges)).not.toContain(created.userCode);
    expect(JSON.stringify(challenges)).not.toContain("76561198000000001");

    const [tickets] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT consumed_at, consumed_by_server_id, consumed_actor_reference FROM game_tickets WHERE id = ?",
      [challenges[0]?.game_ticket_id],
    );
    expect(tickets).toEqual([{
      consumed_at: now,
      consumed_by_server_id: uuidToBuffer(serverId),
      consumed_actor_reference: "actor:link-hero",
    }]);
    const [bindings] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT account_id, character_id, game_ticket_id, state FROM game_connections WHERE game_ticket_id = ?",
      [challenges[0]?.game_ticket_id],
    );
    expect(bindings).toEqual([{
      account_id: uuidToBuffer(accountId),
      character_id: uuidToBuffer(accountId),
      game_ticket_id: challenges[0]?.game_ticket_id,
      state: "active",
    }]);
  });

  it("does not approve a challenge with less than one second of ticket lifetime remaining", async () => {
    const createdAt = new Date("2026-08-09T15:00:00.000Z");
    let current = new Date(createdAt);
    const serverId = "01900000-0000-7000-8000-000000000401";
    const accountId = "01900000-0000-7000-8000-000000000402";
    let counter = 500;
    const service = new MySqlAccountLinkService({
      pool: database.pool,
      clock: { now: () => new Date(current) },
      random: {
        uuidV7: () => `01900000-0000-7000-8000-${String(counter++).padStart(12, "0")}`,
        bytes: (length) => Buffer.alloc(length, counter++ & 0xff),
      },
      ticketDigestKey: Buffer.alloc(32, 0x72), audience: "skymp:test:veloria-one",
      environment: "test", lifetimeSeconds: 60,
    });
    await connection.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', 'Expiry', 'v1', '{"version":1,"allowed":["admission"]}', ?, ?)`,
      [uuidToBuffer(serverId), createdAt, createdAt],
    );
    await connection.execute(
      `INSERT INTO accounts (
        id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
        whitelist_state, auth_version, created_at, updated_at
      ) VALUES (?, 'expiry@example.test', ?, 'Expiry Hero', ?, '$argon2id$synthetic', ?,
        'seven-edicts-v1', ?, 'active', 1, 'approved', 1, ?, ?)`,
      [uuidToBuffer(accountId), Buffer.from("expiry@example.test"), Buffer.from("expiry hero"), createdAt, createdAt, createdAt, createdAt],
    );
    const authenticated: AuthenticatedSkyMpServer = {
      id: serverId, environment: "test", publicName: "Expiry", capabilities: ["admission"], keyVersion: "v1",
      requestDigest: Buffer.alloc(32, 0x41), requestTimestamp: createdAt,
      nonceDigest: Buffer.alloc(32, 0x42), nonceExpiresAt: new Date("2026-08-09T15:02:00.000Z"),
    };
    const created = await service.create({ connectionGuid: "76561198000000003", server: authenticated });
    current = new Date("2026-08-09T15:00:59.500Z");
    await expect(service.approve({ userCode: created.userCode, accountId }))
      .rejects.toMatchObject({ code: "challenge_expired" });
    const [tickets] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT id FROM game_tickets WHERE account_id = ?",
      [uuidToBuffer(accountId)],
    );
    expect(tickets).toEqual([]);
  });
});
