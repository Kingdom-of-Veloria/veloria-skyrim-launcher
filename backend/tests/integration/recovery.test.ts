import { createHash } from "node:crypto";
import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import { withTransaction } from "../../src/db/transaction.js";
import { encryptTransactionalMail, EmailOutboxDispatcher } from "../../src/mail/outbox.js";
import { MySqlAccountRepository } from "../../src/repositories/accounts.js";
import { MySqlEmailOutboxRepository } from "../../src/repositories/email-outbox.js";
import { MySqlRecoveryRepository } from "../../src/repositories/recovery.js";
import { MySqlSessionRepository } from "../../src/repositories/sessions.js";
import { encryptPendingEmail } from "../../src/security/pending-email.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const at = new Date("2026-08-03T12:00:00.000Z");
const accountId = "01987056-0000-7000-8000-000000000801";
const outboxKey = Buffer.alloc(32, 0x52);
function bytes(id: string) { return Buffer.from(id.replaceAll("-", ""), "hex"); }
function digest(value: string) { return createHash("sha256").update(value).digest(); }
function uuid(counter: number) { return `01987056-0000-7000-8000-${String(counter).padStart(12, "0")}`; }
function audit(counter: number) { return { id: uuid(counter), correlationId: uuid(counter + 1), sourceHash: digest(`source-${counter}`) }; }

let database: TestMariaDb;
let accounts: MySqlAccountRepository;
let sessions: MySqlSessionRepository;
let recovery: MySqlRecoveryRepository;

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  accounts = new MySqlAccountRepository(database.pool);
  sessions = new MySqlSessionRepository(database.pool);
  recovery = new MySqlRecoveryRepository(database.pool);
  await withTransaction(database.pool, (tx) => accounts.create({
    id: accountId, emailDisplay: "Player@example.com", emailNormalized: "player@example.com",
    characterNameDisplay: "Recovery Hero", characterNameNormalized: "recovery hero",
    passwordHash: "$argon2id$synthetic-old", state: "active", gameReady: true,
    termsVersion: "seven-edicts-v1", termsAcceptedAt: at, createdAt: at,
  }, tx));
  await accounts.markEmailVerified(bytes(accountId), at);
}, 180_000);

afterAll(async () => { await database?.stop(); });

function mailOutbox(id: string, kind: "password_reset" | "email_change", to: string, token: string) {
  const link = kind === "password_reset"
    ? `https://kingdomsofveloria.com/account/password/reset?token=${token}`
    : `https://kingdomsofveloria.com/account/email/verify?token=${token}`;
  return {
    id, kind, accountId, dedupeKey: digest(`dedupe-${id}`),
    ...encryptTransactionalMail(kind, { to, link, idempotencyKey: id }, outboxKey, Buffer.alloc(12, Number(id.at(-1)) || 1)),
    availableAt: at, createdAt: at,
  };
}

describe("recovery repository concurrency", () => {
  it("allows exactly one reset consume and atomically revokes every session family", async () => {
    await sessions.createWebSession({
      id: uuid(802), accountId, expectedAuthVersion: 1n, sessionToken: "W".repeat(43), csrfToken: "C".repeat(43),
      expiresAt: new Date(at.getTime() + 3_600_000), createdAt: at,
    });
    await database.pool.execute(
      `INSERT INTO refresh_sessions (
        id, refresh_digest, account_id, family_id, auth_version, access_digest,
        access_expires_at, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      [bytes(uuid(803)), digest("refresh"), bytes(accountId), bytes(uuid(804)), digest("access"),
        new Date(at.getTime() + 900_000), new Date(at.getTime() + 86_400_000), at, at],
    );
    const token = "R".repeat(43);
    await recovery.replacePasswordReset({ kind: "email", value: "player@example.com" }, (id, email) => ({
      id: uuid(805), tokenDigest: digest(token), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: at,
      outbox: mailOutbox(uuid(805), "password_reset", email, token),
    }));
    const results = await Promise.all([
      recovery.consumePasswordReset(digest(token), "$argon2id$synthetic-new-a", new Date(at.getTime() + 1_000), audit(806)),
      recovery.consumePasswordReset(digest(token), "$argon2id$synthetic-new-b", new Date(at.getTime() + 1_000), audit(808)),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT password_hash, password_changed_at, auth_version,
        (SELECT COUNT(*) FROM web_sessions WHERE account_id = a.id AND revoked_at IS NOT NULL) AS web_revoked,
        (SELECT COUNT(*) FROM refresh_sessions WHERE account_id = a.id AND revoked_at IS NOT NULL) AS refresh_revoked,
        (SELECT COUNT(*) FROM password_resets WHERE account_id = a.id AND consumed_at IS NOT NULL) AS resets_consumed,
        (SELECT COUNT(*) FROM auth_audit WHERE account_id = a.id AND category = 'password_changed') AS audits
       FROM accounts a WHERE id = ?`, [bytes(accountId)],
    );
    expect(["$argon2id$synthetic-new-a", "$argon2id$synthetic-new-b"]).toContain(rows[0]?.password_hash);
    expect(rows[0]).toMatchObject({
      auth_version: "2", web_revoked: "1", refresh_revoked: "1", resets_consumed: "1", audits: "1",
    });
    expect(rows[0]?.password_changed_at).toEqual(new Date(at.getTime() + 1_000));
  });

  it("keeps the old email until one consume wins, then revokes all sessions", async () => {
    const current = await accounts.findForLogin({ kind: "email", value: "player@example.com" });
    const sessionToken = "S".repeat(43);
    await sessions.createWebSession({
      id: uuid(811), accountId, expectedAuthVersion: current!.authVersion, sessionToken, csrfToken: "D".repeat(43),
      expiresAt: new Date(at.getTime() + 3_600_000), createdAt: new Date(at.getTime() + 2_000),
    });
    const token = "E".repeat(43);
    const encrypted = encryptPendingEmail({ display: "New@example.com", normalized: "new@example.com" },
      Buffer.alloc(32, 0x61), Buffer.alloc(12, 0x62));
    await expect(recovery.issueEmailChange({
      id: uuid(812), accountId, expectedAuthVersion: current!.authVersion, sessionToken,
      normalizedEmail: "new@example.com", emailDigest: digest("new@example.com"), encryptedEmail: encrypted,
      tokenDigest: digest(token), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: new Date(at.getTime() + 2_000),
      outbox: mailOutbox(uuid(812), "email_change", "New@example.com", token),
    })).resolves.toBe("queued");
    await expect(accounts.findForLogin({ kind: "email", value: "player@example.com" }))
      .resolves.toMatchObject({ emailDisplay: "Player@example.com" });
    const wrongSessionToken = "T".repeat(43);
    await sessions.createWebSession({
      id: uuid(820), accountId, expectedAuthVersion: current!.authVersion,
      sessionToken: wrongSessionToken, csrfToken: "Z".repeat(43),
      expiresAt: new Date(at.getTime() + 3_600_000), createdAt: new Date(at.getTime() + 2_000),
    });
    await expect(recovery.consumeEmailChange(
      accountId, wrongSessionToken, digest(token), "New@example.com", "new@example.com",
      new Date(at.getTime() + 3_000), audit(821),
    )).resolves.toBe("invalid");
    await database.pool.execute(
      "UPDATE web_sessions SET password_confirmed_at = ? WHERE session_digest = ?",
      [new Date(at.getTime() - 30 * 60_000 - 1), digest(sessionToken)],
    );
    await expect(recovery.consumeEmailChange(
      accountId, sessionToken, digest(token), "New@example.com", "new@example.com",
      new Date(at.getTime() + 3_000), audit(819),
    )).resolves.toBe("invalid");
    await expect(accounts.findForLogin({ kind: "email", value: "player@example.com" }))
      .resolves.toMatchObject({ emailDisplay: "Player@example.com" });
    await database.pool.execute(
      "UPDATE web_sessions SET password_confirmed_at = ? WHERE session_digest = ?",
      [new Date(at.getTime() + 2_000), digest(sessionToken)],
    );
    const results = await Promise.all([
      recovery.consumeEmailChange(accountId, sessionToken, digest(token), "New@example.com", "new@example.com", new Date(at.getTime() + 3_000), audit(813)),
      recovery.consumeEmailChange(accountId, sessionToken, digest(token), "New@example.com", "new@example.com", new Date(at.getTime() + 3_000), audit(815)),
    ]);
    expect(results.sort()).toEqual(["changed", "invalid"]);
    await expect(accounts.findForLogin({ kind: "email", value: "player@example.com" })).resolves.toBeNull();
    await expect(accounts.findForLogin({ kind: "email", value: "new@example.com" }))
      .resolves.toMatchObject({ emailDisplay: "New@example.com", authVersion: 3n });
    await expect(sessions.findWebSession(sessionToken, new Date(at.getTime() + 4_000))).resolves.toBeNull();
    const [stored] = await database.pool.query<RowDataPacket[]>(
      "SELECT email_ciphertext, consumed_at FROM email_changes WHERE id = ?", [bytes(uuid(812))],
    );
    expect(Buffer.from(stored[0]?.email_ciphertext).toString("utf8")).not.toContain("new@example.com");
    expect(stored[0]?.consumed_at).toEqual(new Date(at.getTime() + 3_000));
  });

  it("serializes two accounts racing for one normalized email without leaking a database deadlock", async () => {
    const ids = [uuid(830), uuid(831)];
    const currentEmails = ["race-one@example.com", "race-two@example.com"];
    const sessionTokens = ["U".repeat(43), "V".repeat(43)];
    const changeTokens = ["M".repeat(43), "N".repeat(43)];
    for (let index = 0; index < 2; index += 1) {
      await withTransaction(database.pool, (tx) => accounts.create({
        id: ids[index]!, emailDisplay: currentEmails[index]!, emailNormalized: currentEmails[index]!,
        characterNameDisplay: `Race Hero ${index + 1}`, characterNameNormalized: `race hero ${index + 1}`,
        passwordHash: "$argon2id$synthetic-race", state: "active", gameReady: true,
        termsVersion: "seven-edicts-v1", termsAcceptedAt: at, createdAt: at,
      }, tx));
      await accounts.markEmailVerified(bytes(ids[index]!), at);
      await sessions.createWebSession({
        id: uuid(832 + index), accountId: ids[index]!, expectedAuthVersion: 1n,
        sessionToken: sessionTokens[index]!, csrfToken: String(index).repeat(43),
        expiresAt: new Date(at.getTime() + 3_600_000), createdAt: at,
      });
      await recovery.issueEmailChange({
        id: uuid(834 + index), accountId: ids[index]!, expectedAuthVersion: 1n,
        sessionToken: sessionTokens[index]!, normalizedEmail: "shared@example.com",
        emailDigest: digest("shared@example.com"),
        encryptedEmail: encryptPendingEmail({ display: "Shared@example.com", normalized: "shared@example.com" },
          Buffer.alloc(32, 0x63), Buffer.alloc(12, 0x64 + index)),
        tokenDigest: digest(changeTokens[index]!), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: at,
        outbox: mailOutbox(uuid(834 + index), "email_change", "Shared@example.com", changeTokens[index]!),
      });
    }
    const settled = await Promise.allSettled(ids.map((id, index) => recovery.consumeEmailChange(
      id, sessionTokens[index]!, digest(changeTokens[index]!), "Shared@example.com", "shared@example.com",
      new Date(at.getTime() + 1_000), audit(840 + index * 2),
    )));
    expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
    expect(settled.map((result) => result.status === "fulfilled" ? result.value : "rejected").sort())
      .toEqual(["changed", "email_unavailable"]);
    const [remaining] = await database.pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM email_changes
       WHERE account_id IN (?, ?) AND consumed_at IS NULL`, [bytes(ids[0]!), bytes(ids[1]!)],
    );
    expect(remaining).toEqual([{ count: "0" }]);
  });
});

describe("recovery outbox lifecycle", () => {
  it("claims only a current eligible token and quarantines SMTP ambiguity", async () => {
    const outbox = new MySqlEmailOutboxRepository(database.pool);
    const account = await accounts.findForLogin({ kind: "email", value: "new@example.com" });
    const token = "Q".repeat(43);
    await recovery.replacePasswordReset({ kind: "email", value: "new@example.com" }, (_id, email) => ({
      id: uuid(817), tokenDigest: digest(token), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: new Date(at.getTime() + 5_000),
      outbox: { ...mailOutbox(uuid(817), "password_reset", email, token), availableAt: new Date(at.getTime() + 5_000), createdAt: new Date(at.getTime() + 5_000) },
    }));
    expect(account).not.toBeNull();
    const dispatcher = new EmailOutboxDispatcher({ repository: outbox,
      mailer: { sendVerification: async () => { throw new Error("private smtp failure"); } },
      encryptionKey: outboxKey, clock: { now: () => new Date(at.getTime() + 6_000) },
      random: { uuidV7: () => uuid(818) },
    });
    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT mail_kind, status, last_error_code FROM email_outbox WHERE id = ?", [bytes(uuid(817))],
    );
    expect(rows).toEqual([{ mail_kind: "password_reset", status: "uncertain", last_error_code: "delivery_uncertain" }]);
  });
});
