import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
import { encryptRecoveryIdentity } from "../../src/security/recovery-identity.js";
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

function mailOutbox(id: string, kind: "password_reset" | "email_change", to: string, token: string, owner = accountId) {
  const link = kind === "password_reset"
    ? `https://kingdomsofveloria.com/account/password/reset?token=${token}`
    : `https://kingdomsofveloria.com/account/email/verify?token=${token}`;
  return {
    id, kind, accountId: owner, dedupeKey: digest(`dedupe-${id}`),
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

describe("durable password recovery request queue", () => {
  const identityKey = Buffer.alloc(32, 0x71);

  async function createAccount(counter: number, email: string, state: "active" | "disabled", verified: boolean) {
    const id = uuid(counter);
    await withTransaction(database.pool, (tx) => accounts.create({
      id, emailDisplay: email, emailNormalized: email.toLowerCase(),
      characterNameDisplay: `Queue Hero ${counter}`, characterNameNormalized: `queue hero ${counter}`,
      passwordHash: "$argon2id$synthetic-queue", state, gameReady: true,
      termsVersion: "seven-edicts-v1", termsAcceptedAt: at, createdAt: at,
    }, tx));
    if (verified) await accounts.markEmailVerified(bytes(id), at);
    return id;
  }

  it("enqueues opaque identical-shape work and processes known, unknown, disabled, and unverified identities later", async () => {
    const knownId = await createAccount(850, "queue-known@example.com", "active", true);
    await createAccount(851, "queue-disabled@example.com", "disabled", true);
    await createAccount(852, "queue-unverified@example.com", "active", false);
    const identities = [
      "queue-known@example.com", "queue-unknown@example.com",
      "queue-disabled@example.com", "queue-unverified@example.com",
    ];
    for (let index = 0; index < identities.length; index += 1) {
      await recovery.enqueuePasswordRecoveryRequest({
        id: uuid(853 + index),
        ...encryptRecoveryIdentity({ kind: "email", value: identities[index]! }, identityKey,
          Buffer.alloc(12, 0x20 + index)),
        availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at,
      }, 1_000);
    }
    const [stored] = await database.pool.query<RowDataPacket[]>(
      `SELECT status, attempt_count, OCTET_LENGTH(identity_nonce) AS nonce_length,
        OCTET_LENGTH(identity_auth_tag) AS tag_length, identity_ciphertext
       FROM password_recovery_requests ORDER BY id`,
    );
    expect(stored).toHaveLength(4);
    expect(stored.map(({ identity_ciphertext: _ciphertext, ...row }) => row))
      .toEqual(Array(4).fill({ status: "pending", attempt_count: 0, nonce_length: 12, tag_length: 16 }));
    const serializedCiphertext = stored.map((row) => Buffer.from(row.identity_ciphertext).toString("utf8")).join("|");
    for (const identity of identities) expect(serializedCiphertext).not.toContain(identity);

    let created = 0;
    for (let index = 0; index < identities.length; index += 1) {
      const owner = uuid(860 + index);
      const claimed = await recovery.claimPasswordRecoveryRequest(owner, at, new Date(at.getTime() + 60_000));
      expect(claimed).not.toBeNull();
      await recovery.completePasswordRecoveryRequest(
        claimed!.id, owner, { kind: "email", value: identities[index]! }, new Date(at.getTime() + 1_000),
        (id, email) => {
          created += 1;
          const resetId = uuid(870 + index);
          const token = String(index).repeat(43);
          return { id: resetId, tokenDigest: digest(token), expiresAt: new Date(at.getTime() + 1_801_000),
            createdAt: new Date(at.getTime() + 1_000),
            outbox: { ...mailOutbox(resetId, "password_reset", email, token, id),
              availableAt: new Date(at.getTime() + 1_000), createdAt: new Date(at.getTime() + 1_000) } };
        },
      );
    }
    expect(created).toBe(1);
    const [results] = await database.pool.query<RowDataPacket[]>(
      `SELECT
        (SELECT COUNT(*) FROM password_recovery_requests WHERE status = 'completed') AS completed,
        (SELECT COUNT(*) FROM password_resets WHERE account_id = ?) AS resets,
        (SELECT COUNT(*) FROM email_outbox WHERE account_id = ? AND mail_kind = 'password_reset') AS mail_rows`,
      [bytes(knownId), bytes(knownId)],
    );
    expect(results).toEqual([{ completed: "4", resets: "1", mail_rows: "1" }]);
  });

  it("leases once, retries safely without private errors, survives commit uncertainty, and cleans retained terminal rows", async () => {
    const requestId = uuid(880);
    await recovery.enqueuePasswordRecoveryRequest({ id: requestId,
      ...encryptRecoveryIdentity({ kind: "email", value: "lease-unknown@example.com" }, identityKey, Buffer.alloc(12, 0x41)),
      availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at }, 1_000);
    const owners = [uuid(881), uuid(882)];
    const claims = await Promise.all(owners.map((owner) => recovery.claimPasswordRecoveryRequest(
      owner, at, new Date(at.getTime() + 60_000),
    )));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const winner = claims.find(Boolean)!;
    await recovery.retryPasswordRecoveryRequest(winner.id, winner.leaseOwner, "processing_failed",
      new Date(at.getTime() + 120_000));
    await expect(recovery.claimPasswordRecoveryRequest(uuid(883), new Date(at.getTime() + 119_999),
      new Date(at.getTime() + 179_999))).resolves.toBeNull();
    const reclaimed = await recovery.claimPasswordRecoveryRequest(uuid(884), new Date(at.getTime() + 120_000),
      new Date(at.getTime() + 180_000));
    expect(reclaimed?.attemptCount).toBe(2);
    await recovery.completePasswordRecoveryRequest(reclaimed!.id, reclaimed!.leaseOwner,
      { kind: "email", value: "lease-unknown@example.com" }, new Date(at.getTime() + 121_000),
      () => { throw new Error("must remain ineligible"); });
    await recovery.retryPasswordRecoveryRequest(reclaimed!.id, reclaimed!.leaseOwner, "processing_failed",
      new Date(at.getTime() + 181_000));
    const [terminal] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, last_error_code, lease_owner FROM password_recovery_requests WHERE id = ?", [bytes(requestId)],
    );
    expect(terminal).toEqual([{ status: "completed", last_error_code: "processing_failed", lease_owner: null }]);
    await database.pool.execute(
      "UPDATE password_recovery_requests SET completed_at = ? WHERE id = ?",
      [new Date(at.getTime() - 8 * 86_400_000), bytes(requestId)],
    );
    await expect(recovery.deleteExpiredPasswordRecoveryRequests(new Date(at.getTime() - 7 * 86_400_000), 100))
      .resolves.toBe(1);
  });

  it("serializes queued reset issuance against email completion so the old-address token is unusable", async () => {
    const ownerId = await createAccount(890, "issuance-old@example.com", "active", true);
    const sessionToken = "I".repeat(43);
    await sessions.createWebSession({ id: uuid(891), accountId: ownerId, expectedAuthVersion: 1n,
      sessionToken, csrfToken: "J".repeat(43), expiresAt: new Date(at.getTime() + 3_600_000), createdAt: at });
    const changeToken = "K".repeat(43);
    await recovery.issueEmailChange({ id: uuid(892), accountId: ownerId, expectedAuthVersion: 1n, sessionToken,
      normalizedEmail: "issuance-new@example.com", emailDigest: digest("issuance-new@example.com"),
      encryptedEmail: encryptPendingEmail({ display: "Issuance-New@example.com", normalized: "issuance-new@example.com" },
        Buffer.alloc(32, 0x65), Buffer.alloc(12, 0x66)), tokenDigest: digest(changeToken),
      expiresAt: new Date(at.getTime() + 1_800_000), createdAt: at,
      outbox: mailOutbox(uuid(892), "email_change", "Issuance-New@example.com", changeToken, ownerId) });
    await recovery.enqueuePasswordRecoveryRequest({ id: uuid(893),
      ...encryptRecoveryIdentity({ kind: "email", value: "issuance-old@example.com" }, identityKey, Buffer.alloc(12, 0x67)),
      availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at }, 1_000);
    const leaseOwner = uuid(894);
    const claimed = await recovery.claimPasswordRecoveryRequest(leaseOwner, at, new Date(at.getTime() + 60_000));
    const resetToken = "L".repeat(43);
    const settled = await Promise.allSettled([
      recovery.completePasswordRecoveryRequest(claimed!.id, leaseOwner,
        { kind: "email", value: "issuance-old@example.com" }, new Date(at.getTime() + 1_000), (id, email) => ({
          id: uuid(895), tokenDigest: digest(resetToken), expiresAt: new Date(at.getTime() + 1_801_000),
          createdAt: new Date(at.getTime() + 1_000),
          outbox: { ...mailOutbox(uuid(895), "password_reset", email, resetToken, id),
            availableAt: new Date(at.getTime() + 1_000), createdAt: new Date(at.getTime() + 1_000) },
        })),
      recovery.consumeEmailChange(ownerId, sessionToken, digest(changeToken), "Issuance-New@example.com",
        "issuance-new@example.com", new Date(at.getTime() + 2_000), audit(896)),
    ]);
    expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
    expect(settled[1]).toMatchObject({ status: "fulfilled", value: "changed" });
    await expect(recovery.consumePasswordReset(digest(resetToken), "$argon2id$must-not-apply",
      new Date(at.getTime() + 3_000), audit(898))).resolves.toBe(false);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT
        (SELECT COUNT(*) FROM password_resets WHERE account_id = ? AND consumed_at IS NULL) AS current_resets,
        (SELECT COUNT(*) FROM email_outbox WHERE account_id = ? AND mail_kind = 'password_reset'
          AND status IN ('pending', 'leased')) AS deliverable_reset_mail`,
      [bytes(ownerId), bytes(ownerId)],
    );
    expect(rows).toEqual([{ current_resets: "0", deliverable_reset_mail: "0" }]);
  });

  it("serializes reset dispatch against email completion and leaves any terminal mail token unusable", async () => {
    const ownerId = await createAccount(900, "dispatch-old@example.com", "active", true);
    const resetToken = "P".repeat(43);
    const resetAt = new Date(at.getTime() - 10_000);
    await recovery.replacePasswordReset({ kind: "email", value: "dispatch-old@example.com" }, (id, email) => ({
      id: uuid(901), tokenDigest: digest(resetToken), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: resetAt,
      outbox: { ...mailOutbox(uuid(901), "password_reset", email, resetToken, id),
        availableAt: resetAt, createdAt: resetAt },
    }));
    const sessionToken = "Q".repeat(43);
    await sessions.createWebSession({ id: uuid(902), accountId: ownerId, expectedAuthVersion: 1n,
      sessionToken, csrfToken: "R".repeat(43), expiresAt: new Date(at.getTime() + 3_600_000), createdAt: at });
    const changeToken = "S".repeat(43);
    await recovery.issueEmailChange({ id: uuid(903), accountId: ownerId, expectedAuthVersion: 1n, sessionToken,
      normalizedEmail: "dispatch-new@example.com", emailDigest: digest("dispatch-new@example.com"),
      encryptedEmail: encryptPendingEmail({ display: "Dispatch-New@example.com", normalized: "dispatch-new@example.com" },
        Buffer.alloc(32, 0x68), Buffer.alloc(12, 0x69)), tokenDigest: digest(changeToken),
      expiresAt: new Date(at.getTime() + 1_800_000), createdAt: at,
      outbox: mailOutbox(uuid(903), "email_change", "Dispatch-New@example.com", changeToken, ownerId) });
    const outbox = new MySqlEmailOutboxRepository(database.pool);
    const claimed = await outbox.claim(uuid(904), new Date(at.getTime() + 500), new Date(at.getTime() + 60_500));
    expect(claimed?.id).toBe(uuid(901));
    const settled = await Promise.allSettled([
      outbox.beginDelivery(claimed!.id, claimed!.leaseOwner, new Date(at.getTime() + 700)),
      recovery.consumeEmailChange(ownerId, sessionToken, digest(changeToken), "Dispatch-New@example.com",
        "dispatch-new@example.com", new Date(at.getTime() + 1_000), audit(905)),
    ]);
    expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
    expect(settled[1]).toMatchObject({ status: "fulfilled", value: "changed" });
    await expect(recovery.consumePasswordReset(digest(resetToken), "$argon2id$must-not-apply",
      new Date(at.getTime() + 2_000), audit(907))).resolves.toBe(false);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status FROM email_outbox WHERE id = ?", [bytes(uuid(901))],
    );
    expect(["canceled", "sending"]).toContain(rows[0]?.status);
  });

  it("enforces the authoritative database capacity under concurrent distributed admission", async () => {
    const requests = [0, 1].map((index) => ({
      id: uuid(920 + index),
      ...encryptRecoveryIdentity({ kind: "email", value: `capacity-${index}@example.com` },
        identityKey, Buffer.alloc(12, 0x72 + index)),
      availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at,
    }));
    const results = await Promise.all(requests.map((request) =>
      recovery.enqueuePasswordRecoveryRequest(request, 1)));
    expect(results.sort()).toEqual(["full", "queued"]);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS count FROM password_recovery_requests
       WHERE id IN (?, ?) AND status IN ('pending', 'leased')`,
      requests.map((request) => bytes(request.id)),
    );
    expect(rows).toEqual([{ count: "1" }]);
    await database.pool.execute(
      "DELETE FROM password_recovery_requests WHERE id IN (?, ?)",
      requests.map((request) => bytes(request.id)),
    );
  });

  it("fails closed under concurrent admission when the singleton guard row is missing", async () => {
    const requests = [0, 1].map((index) => ({
      id: uuid(940 + index),
      ...encryptRecoveryIdentity({ kind: "email", value: `missing-guard-${index}@example.com` },
        identityKey, Buffer.alloc(12, 0x78 + index)),
      availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at,
    }));
    await database.pool.execute("DELETE FROM password_recovery_queue_guard");
    try {
      const outcomes = await Promise.allSettled(requests.map((request) =>
        recovery.enqueuePasswordRecoveryRequest(request, 1)));
      expect(outcomes.map((outcome) => outcome.status === "rejected"
        ? (outcome.reason as { code?: unknown }).code : outcome.value))
        .toEqual(["repository_unavailable", "repository_unavailable"]);
      const [rows] = await database.pool.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM password_recovery_requests WHERE id IN (?, ?)",
        requests.map((request) => bytes(request.id)),
      );
      expect(rows).toEqual([{ count: "0" }]);
    } finally {
      await database.pool.execute("INSERT INTO password_recovery_queue_guard (id) VALUES (1)");
      await database.pool.execute(
        "DELETE FROM password_recovery_requests WHERE id IN (?, ?)",
        requests.map((request) => bytes(request.id)),
      );
    }
  });

  it("fails closed when the queue guard is corrupt or contains extra rows", async () => {
    const replaceGuard = async (ids: readonly number[]) => {
      const connection = await database.pool.getConnection();
      try {
        await connection.execute("SET SESSION check_constraint_checks = OFF");
        await connection.execute("DELETE FROM password_recovery_queue_guard");
        for (const id of ids) {
          await connection.execute("INSERT INTO password_recovery_queue_guard (id) VALUES (?)", [id]);
        }
      } finally {
        connection.release();
      }
    };
    const requests = [0, 1].map((index) => ({
      id: uuid(945 + index),
      ...encryptRecoveryIdentity({ kind: "email", value: `corrupt-guard-${index}@example.com` },
        identityKey, Buffer.alloc(12, 0x7e + index)),
      availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at,
    }));
    try {
      await replaceGuard([2]);
      await expect(recovery.enqueuePasswordRecoveryRequest(requests[0]!, 100))
        .rejects.toMatchObject({ code: "repository_unavailable" });
      await replaceGuard([1, 2]);
      await expect(recovery.enqueuePasswordRecoveryRequest(requests[1]!, 100))
        .rejects.toMatchObject({ code: "repository_unavailable" });
      const [rows] = await database.pool.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM password_recovery_requests WHERE id IN (?, ?)",
        requests.map((request) => bytes(request.id)),
      );
      expect(rows).toEqual([{ count: "0" }]);
    } finally {
      await replaceGuard([1]);
      await database.pool.execute(
        "DELETE FROM password_recovery_requests WHERE id IN (?, ?)",
        requests.map((request) => bytes(request.id)),
      );
    }
  });

  it("keeps capacity available while an expired row is locked", async () => {
    const expiredId = uuid(950);
    const liveId = uuid(951);
    await recovery.enqueuePasswordRecoveryRequest({ id: expiredId,
      ...encryptRecoveryIdentity({ kind: "email", value: "expired-lock@example.com" },
        identityKey, Buffer.alloc(12, 0x7a)),
      availableAt: at, expiresAt: new Date(at.getTime() - 1), createdAt: at }, 1);
    const lock = await database.pool.getConnection();
    await lock.beginTransaction();
    await lock.execute("SELECT id FROM password_recovery_requests WHERE id = ? FOR UPDATE", [bytes(expiredId)]);
    let admitted: "queued" | "full" | undefined;
    try {
      admitted = await recovery.enqueuePasswordRecoveryRequest({ id: liveId,
        ...encryptRecoveryIdentity({ kind: "email", value: "live-lock@example.com" },
          identityKey, Buffer.alloc(12, 0x7b)),
        availableAt: at, expiresAt: new Date(at.getTime() + 900_000), createdAt: at }, 1);
    } finally {
      await lock.rollback();
      lock.release();
    }
    expect(admitted).toBe("queued");
    await expect(recovery.terminalizeExpiredPasswordRecoveryRequests(at, 100)).resolves.toBe(1);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, last_error_code FROM password_recovery_requests WHERE id = ?", [bytes(expiredId)],
    );
    expect(rows).toEqual([{ status: "dead", last_error_code: "request_expired" }]);
    await database.pool.execute(
      "DELETE FROM password_recovery_requests WHERE id IN (?, ?)", [bytes(expiredId), bytes(liveId)],
    );
  });

  it("claims and processes live work while a different expired row is locked", async () => {
    const expiredId = uuid(960);
    const liveId = uuid(961);
    for (const [id, email, nonce, expiresAt] of [
      [expiredId, "expired-claim-lock@example.com", 0x7c, new Date(at.getTime() - 1)],
      [liveId, "live-claim-lock@example.com", 0x7d, new Date(at.getTime() + 900_000)],
    ] as const) {
      await recovery.enqueuePasswordRecoveryRequest({ id,
        ...encryptRecoveryIdentity({ kind: "email", value: email }, identityKey, Buffer.alloc(12, nonce)),
        availableAt: at, expiresAt, createdAt: at }, 100);
    }
    const lock = await database.pool.getConnection();
    await lock.beginTransaction();
    await lock.execute("SELECT id FROM password_recovery_requests WHERE id = ? FOR UPDATE", [bytes(expiredId)]);
    const claimPromise = recovery.claimPasswordRecoveryRequest(uuid(962), at, new Date(at.getTime() + 60_000));
    let claim: Awaited<typeof claimPromise> | "blocked" = "blocked";
    try {
      claim = await Promise.race([claimPromise, delay(500, "blocked" as const)]);
      if (claim !== "blocked" && claim) {
        await expect(recovery.completePasswordRecoveryRequest(
          claim.id, claim.leaseOwner, { kind: "email", value: "live-claim-lock@example.com" },
          new Date(at.getTime() + 1_000), () => { throw new Error("unknown identity must not issue"); },
        )).resolves.toBe("completed");
      }
    } finally {
      await lock.rollback();
      lock.release();
      await claimPromise.catch(() => undefined);
    }
    expect(claim).not.toBe("blocked");
    expect(claim !== "blocked" ? claim?.id : null).toBe(liveId);
    await expect(recovery.terminalizeExpiredPasswordRecoveryRequests(at, 100)).resolves.toBe(1);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, last_error_code FROM password_recovery_requests WHERE id = ?", [bytes(expiredId)],
    );
    expect(rows).toEqual([{ status: "dead", last_error_code: "request_expired" }]);
    await database.pool.execute(
      "DELETE FROM password_recovery_requests WHERE id IN (?, ?)", [bytes(expiredId), bytes(liveId)],
    );
  });

  it("terminalizes expired pending and leased requests without creating reset tokens or mail", async () => {
    const ownerId = await createAccount(930, "expiry-known@example.com", "active", true);
    const pendingId = uuid(931);
    await recovery.enqueuePasswordRecoveryRequest({ id: pendingId,
      ...encryptRecoveryIdentity({ kind: "email", value: "expiry-known@example.com" },
        identityKey, Buffer.alloc(12, 0x74)),
      availableAt: at, expiresAt: new Date(at.getTime() - 1), createdAt: at }, 100);
    await expect(recovery.claimPasswordRecoveryRequest(uuid(932), at, new Date(at.getTime() + 60_000)))
      .resolves.toBeNull();
    await expect(recovery.terminalizeExpiredPasswordRecoveryRequests(at, 100)).resolves.toBe(1);

    const leasedId = uuid(933);
    await recovery.enqueuePasswordRecoveryRequest({ id: leasedId,
      ...encryptRecoveryIdentity({ kind: "email", value: "expiry-known@example.com" },
        identityKey, Buffer.alloc(12, 0x75)),
      availableAt: at, expiresAt: new Date(at.getTime() + 500), createdAt: at }, 100);
    const owner = uuid(934);
    const claimed = await recovery.claimPasswordRecoveryRequest(owner, at, new Date(at.getTime() + 60_000));
    expect(claimed?.id).toBe(leasedId);
    let issueCalls = 0;
    await expect(recovery.completePasswordRecoveryRequest(
      leasedId, owner, { kind: "email", value: "expiry-known@example.com" },
      new Date(at.getTime() + 1_000), () => { issueCalls += 1; throw new Error("must not issue"); },
    )).resolves.toBe("expired");
    expect(issueCalls).toBe(0);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT status, last_error_code,
        (SELECT COUNT(*) FROM password_resets WHERE account_id = ?) AS reset_count,
        (SELECT COUNT(*) FROM email_outbox WHERE account_id = ? AND mail_kind = 'password_reset') AS mail_count
       FROM password_recovery_requests WHERE id IN (?, ?) ORDER BY id`,
      [bytes(ownerId), bytes(ownerId), bytes(pendingId), bytes(leasedId)],
    );
    expect(rows).toEqual([
      { status: "dead", last_error_code: "request_expired", reset_count: "0", mail_count: "0" },
      { status: "dead", last_error_code: "request_expired", reset_count: "0", mail_count: "0" },
    ]);
  });
});

describe("recovery outbox lifecycle", () => {
  it("claims only a current eligible token and quarantines SMTP ambiguity", async () => {
    const outbox = new MySqlEmailOutboxRepository(database.pool);
    const account = await accounts.findForLogin({ kind: "email", value: "new@example.com" });
    const token = "Q".repeat(43);
    const targetAt = new Date(at.getTime() - 20_000);
    await recovery.replacePasswordReset({ kind: "email", value: "new@example.com" }, (_id, email) => ({
      id: uuid(817), tokenDigest: digest(token), expiresAt: new Date(at.getTime() + 1_800_000), createdAt: targetAt,
      outbox: { ...mailOutbox(uuid(817), "password_reset", email, token), availableAt: targetAt, createdAt: targetAt },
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
