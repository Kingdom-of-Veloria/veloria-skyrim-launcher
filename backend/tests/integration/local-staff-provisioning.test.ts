import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import {
  provisionLocalStaff,
  validateLocalStaffDatabaseUrl,
} from "../../src/operations/local-staff-provisioning.js";
import { MySqlAccountRepository } from "../../src/repositories/accounts.js";
import { createPasswordService, verifyPassword } from "../../src/security/passwords.js";
import { createAuthenticate } from "../../src/services/authenticate.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const alicePassword = "Local Alice staff test 2026!";
const bobPassword = "Local Bob staff test 2026!";
const sentinel = "local-rehearsal-no-login";

describe("local staff credential provisioning", () => {
  let database: TestMariaDb;
  let pool: Pool;
  let admin: Awaited<ReturnType<typeof mysql.createConnection>>;

  beforeAll(async () => {
    database = await startMariaDb();
    const source = new URL(database.databaseUrl);
    admin = await mysql.createConnection({
      host: source.hostname,
      port: Number(source.port),
      user: decodeURIComponent(source.username),
      password: decodeURIComponent(source.password),
      multipleStatements: true,
    });
    await admin.query("DROP DATABASE IF EXISTS veloria_staff_alpha");
    await admin.query(
      "CREATE DATABASE veloria_staff_alpha CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    );
    pool = mysql.createPool({
      host: source.hostname,
      port: Number(source.port),
      user: decodeURIComponent(source.username),
      password: decodeURIComponent(source.password),
      database: "veloria_staff_alpha",
      supportBigNumbers: true,
      bigNumberStrings: true,
      connectionLimit: 4,
    });
    await runMigrations(pool);
    const seed = await readFile(
      fileURLToPath(new URL("../../../ops/staff-alpha/sql/local-canary.sql", import.meta.url)),
      "utf8",
    );
    await admin.changeUser({ database: "veloria_staff_alpha" });
    await admin.query(seed);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.end();
    await database?.stop();
  });

  async function resetSentinels() {
    await pool.execute(
      `UPDATE accounts SET password_hash = ?, auth_version = 1
       WHERE character_name_display IN ('StaffAlice', 'StaffBob')`,
      [sentinel],
    );
  }

  it("atomically replaces only the two sentinel hashes with valid Argon2id hashes", async () => {
    await resetSentinels();

    const result = await provisionLocalStaff(pool, [
      { characterName: "StaffAlice", password: alicePassword },
      { characterName: "StaffBob", password: bobPassword },
    ]);

    expect(result).toEqual([
      { characterName: "StaffAlice", updated: true },
      { characterName: "StaffBob", updated: true },
    ]);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT character_name_display, password_hash, auth_version
       FROM accounts ORDER BY character_name_display`,
    );
    expect(rows).toHaveLength(2);
    expect(await verifyPassword(String(rows[0]?.password_hash), alicePassword)).toBe(true);
    expect(await verifyPassword(String(rows[1]?.password_hash), bobPassword)).toBe(true);
    expect(rows.map((row) => row.auth_version)).toEqual(["2", "2"]);

    const authenticate = await createAuthenticate({
      accounts: new MySqlAccountRepository(pool),
      passwordService: createPasswordService(),
      random: { bytes: (length) => randomBytes(length) },
    });
    await expect(authenticate("StaffAlice", alicePassword)).resolves.toMatchObject({
      account: { characterName: "StaffAlice" },
      authVersion: 2n,
    });
    await expect(authenticate("StaffBob", bobPassword)).resolves.toMatchObject({
      account: { characterName: "StaffBob" },
      authVersion: 2n,
    });
    await expect(authenticate("Staff Alice", alicePassword)).rejects.toMatchObject({
      code: "authentication_failed",
    });
    await expect(authenticate("Staff Bob", bobPassword)).rejects.toMatchObject({
      code: "authentication_failed",
    });
  });

  it("rejects a missing sentinel without changing either account", async () => {
    await resetSentinels();
    await pool.execute(
      "UPDATE accounts SET password_hash = 'already-active' WHERE character_name_display = 'StaffBob'",
    );

    await expect(provisionLocalStaff(pool, [
      { characterName: "StaffAlice", password: alicePassword },
      { characterName: "StaffBob", password: bobPassword },
    ])).rejects.toThrow("local_staff_sentinel_required");

    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT password_hash FROM accounts ORDER BY character_name_display",
    );
    expect(rows.map((row) => row.password_hash)).toEqual([sentinel, "already-active"]);
  });

  it("validates the exact bounded input before acquiring a connection", async () => {
    const noDatabase = { getConnection: () => { throw new Error("database_was_touched"); } } as unknown as Pool;
    await expect(provisionLocalStaff(noDatabase, [
      { characterName: "StaffAlice", password: "weak" },
      { characterName: "StaffBob", password: bobPassword },
    ])).rejects.toThrow("password_invalid");
    await expect(provisionLocalStaff(noDatabase, [
      { characterName: "StaffAlice", password: alicePassword },
      { characterName: "StaffBob", password: alicePassword },
    ])).rejects.toThrow("local_staff_passwords_must_differ");
    await expect(provisionLocalStaff(noDatabase, [
      { characterName: "StaffAlice", password: alicePassword },
      { characterName: "StaffBob", password: bobPassword },
      { characterName: "StaffAlice", password: "Third valid synthetic password!" },
    ])).rejects.toThrow("local_staff_input_invalid");
  });

  it("rejects non-loopback or wrong-database URLs and a pool connected to another database", async () => {
    expect(() => validateLocalStaffDatabaseUrl(
      "mysql://staff:secret@localhost:33306/veloria_staff_alpha",
    )).toThrow("local_staff_database_invalid");
    expect(() => validateLocalStaffDatabaseUrl(
      "mysql://staff:secret@127.0.0.1:33306/not_veloria",
    )).toThrow("local_staff_database_invalid");

    await expect(provisionLocalStaff(database.pool, [
      { characterName: "StaffAlice", password: alicePassword },
      { characterName: "StaffBob", password: bobPassword },
    ])).rejects.toThrow("local_staff_database_invalid");
  });

  it("rolls back Alice when an injected failure occurs before Bob is updated", async () => {
    await resetSentinels();
    await pool.query("DROP TRIGGER IF EXISTS fail_staff_bob_update");
    await pool.query(`
      CREATE TRIGGER fail_staff_bob_update BEFORE UPDATE ON accounts
      FOR EACH ROW
      BEGIN
        IF OLD.character_name_display = 'StaffBob' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected_staff_bob_failure';
        END IF;
      END
    `);
    try {
      await expect(provisionLocalStaff(pool, [
        { characterName: "StaffAlice", password: alicePassword },
        { characterName: "StaffBob", password: bobPassword },
      ])).rejects.toThrow();
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT password_hash, auth_version FROM accounts ORDER BY character_name_display",
      );
      expect(rows.map((row) => [row.password_hash, row.auth_version])).toEqual([
        [sentinel, "1"],
        [sentinel, "1"],
      ]);
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS fail_staff_bob_update");
    }
  });
});
