import { createHash } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import { withTransaction } from "../../src/db/transaction.js";
import { MySqlAccountRepository } from "../../src/repositories/accounts.js";
import { MySqlRegistrationRepository } from "../../src/repositories/registration.js";
import { MySqlEmailOutboxRepository, type NewEmailOutbox } from "../../src/repositories/email-outbox.js";
import { MySqlSessionRepository } from "../../src/repositories/sessions.js";
import { MySqlTicketRepository } from "../../src/repositories/tickets.js";
import { createAuthenticate } from "../../src/services/authenticate.js";
import { WebSessionService } from "../../src/services/web-sessions.js";
import type { PasswordService } from "../../src/security/passwords.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function binaryUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

function signal() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

function deterministicRandom(seed: number) {
  let uuidCounter = seed;
  return {
    bytes: (length: number) => Buffer.alloc(length, seed),
    uuidV7: () => `01987056-0000-7000-8000-${String(uuidCounter++).padStart(12, "0")}`,
  };
}

function outbox(id: string, label: string, at: Date): NewEmailOutbox {
  return {
    id,
    dedupeKey: digest(`outbox-${label}`),
    nonce: digest(`nonce-${label}`).subarray(0, 12),
    ciphertext: Buffer.from(`encrypted-${label}`, "utf8"),
    tag: digest(`tag-${label}`).subarray(0, 16),
    availableAt: at,
    createdAt: at,
  };
}

let database: TestMariaDb;
let accounts: MySqlAccountRepository;
let sessions: MySqlSessionRepository;
let tickets: MySqlTicketRepository;
let registrations: MySqlRegistrationRepository;
let emailOutbox: MySqlEmailOutboxRepository;
const accountId = "01987056-0000-7000-8000-000000000401";
const createdAt = new Date("2026-08-03T02:00:00.000Z");

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  accounts = new MySqlAccountRepository(database.pool);
  sessions = new MySqlSessionRepository(database.pool);
  tickets = new MySqlTicketRepository(database.pool);
  registrations = new MySqlRegistrationRepository(database.pool);
  emailOutbox = new MySqlEmailOutboxRepository(database.pool);
  await withTransaction(database.pool, (transaction) => accounts.create({
    id: accountId,
    emailDisplay: "Player@One.Example",
    emailNormalized: "player@one.example",
    characterNameDisplay: "Veloria Hero",
    characterNameNormalized: "veloria hero",
    passwordHash: "$argon2id$synthetic-original",
    state: "active",
    gameReady: true,
    termsVersion: "seven-edicts-v1",
    termsAcceptedAt: createdAt,
    createdAt,
  }, transaction));
  await database.pool.execute(
    "UPDATE accounts SET whitelist_state = 'approved' WHERE id = ?",
    [binaryUuid(accountId)],
  );
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("registration repository", () => {
  it("commits the pending account, zero-balance wallet, verification digest, and encrypted outbox atomically", async () => {
    const token = "repository-registration-token";
    const registrationId = "01987056-0000-7000-8000-000000000430";
    await registrations.createPending({
      accountId: registrationId,
      emailDisplay: "Pending@example.test",
      emailNormalized: "pending@example.test",
      characterNameDisplay: "Pending Hero",
      characterNameNormalized: "pending hero",
      passwordHash: "$argon2id$synthetic-pending",
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      verificationId: "01987056-0000-7000-8000-000000000431",
      tokenDigest: digest(token),
      verificationExpiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
      outbox: outbox("01987056-0000-7000-8000-000000000431", "registration", createdAt),
    });
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT a.terms_version, a.terms_accepted_at, w.balance_minor, w.version AS wallet_version,
         v.token_digest, o.status AS outbox_status
       FROM accounts a JOIN email_verifications v ON v.account_id = a.id
       JOIN character_wallets w ON w.character_id = a.id
       JOIN email_outbox o ON o.id = v.id
       WHERE a.id = ?`,
      [binaryUuid(registrationId)],
    );
    expect(rows).toEqual([{
      terms_version: "seven-edicts-v1",
      terms_accepted_at: createdAt,
      balance_minor: "0",
      wallet_version: "1",
      token_digest: digest(token),
      outbox_status: "pending",
    }]);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("rolls back account, verification, and mail when wallet creation fails", async () => {
    const registrationId = "01987056-0000-7000-8000-000000000432";
    const outboxId = "01987056-0000-7000-8000-000000000433";
    await database.pool.query(`
      CREATE TRIGGER fail_registration_wallet
      BEFORE INSERT ON character_wallets
      FOR EACH ROW
      BEGIN
        IF NEW.character_id = UNHEX('01987056000070008000000000000432') THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected wallet failure';
        END IF;
      END
    `);
    try {
      const failure = await registrations.createPending({
        accountId: registrationId,
        emailDisplay: "Rollback@example.test",
        emailNormalized: "rollback@example.test",
        characterNameDisplay: "Rollback Hero",
        characterNameNormalized: "rollback hero",
        passwordHash: "$argon2id$synthetic-rollback",
        termsVersion: "seven-edicts-v1",
        termsAcceptedAt: createdAt,
        verificationId: outboxId,
        tokenDigest: digest("wallet-failure-token"),
        verificationExpiresAt: new Date("2026-08-04T02:00:00.000Z"),
        createdAt,
        outbox: outbox(outboxId, "wallet-failure", createdAt),
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "repository_unavailable" });
      const [rows] = await database.pool.query<RowDataPacket[]>(
        `SELECT a.id, w.character_id, v.id AS verification_id, o.id AS outbox_id
         FROM accounts a
         LEFT JOIN character_wallets w ON w.character_id = a.id
         LEFT JOIN email_verifications v ON v.account_id = a.id
         LEFT JOIN email_outbox o ON o.id = v.id
         WHERE a.id = ?`,
        [binaryUuid(registrationId)],
      );
      expect(rows).toEqual([]);
      const [outboxRows] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM email_outbox WHERE id = ?",
        [binaryUuid(outboxId)],
      );
      expect(outboxRows).toEqual([]);
    } finally {
      await database.pool.query("DROP TRIGGER fail_registration_wallet");
    }
  });

  it("replaces prior tokens transactionally and consumes only the current token once", async () => {
    const registrationId = "01987056-0000-7000-8000-000000000434";
    const oldToken = "old-verification-token";
    const currentToken = "current-verification-token";
    await registrations.createPending({
      accountId: registrationId,
      emailDisplay: "Replace@example.test",
      emailNormalized: "replace@example.test",
      characterNameDisplay: "Replace Hero",
      characterNameNormalized: "replace hero",
      passwordHash: "$argon2id$synthetic-replace",
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      verificationId: "01987056-0000-7000-8000-000000000435",
      tokenDigest: digest(oldToken),
      verificationExpiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
      outbox: outbox("01987056-0000-7000-8000-000000000435", "old", createdAt),
    });
    await expect(registrations.replaceForUnverifiedEmail(
      "replace@example.test",
      () => ({
        id: "01987056-0000-7000-8000-000000000436",
        tokenDigest: digest(currentToken),
        expiresAt: new Date("2026-08-04T02:05:00.000Z"),
        createdAt: new Date("2026-08-03T02:05:00.000Z"),
        outbox: outbox(
          "01987056-0000-7000-8000-000000000436",
          "current",
          new Date("2026-08-03T02:05:00.000Z"),
        ),
      }),
    )).resolves.toBe("sent");
    await expect(registrations.consume(digest(oldToken), new Date("2026-08-03T02:10:00.000Z")))
      .resolves.toBe(false);
    const results = await Promise.all([
      registrations.consume(digest(currentToken), new Date("2026-08-03T02:10:00.000Z")),
      registrations.consume(digest(currentToken), new Date("2026-08-03T02:10:00.000Z")),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const [account] = await database.pool.query<RowDataPacket[]>(
      "SELECT email_verified_at FROM accounts WHERE id = ?",
      [binaryUuid(registrationId)],
    );
    expect(account[0]?.email_verified_at).toEqual(new Date("2026-08-03T02:10:00.000Z"));
  });

  it("recovers an expired dispatcher lease and preserves a bounded attempt count", async () => {
    await database.pool.execute("UPDATE email_outbox SET status = 'sent' WHERE status = 'pending'");
    const item = outbox("01987056-0000-7000-8000-000000000437", "lease-recovery", createdAt);
    await registrations.createPending({
      accountId: "01987056-0000-7000-8000-000000000440",
      emailDisplay: "Lease@example.test",
      emailNormalized: "lease@example.test",
      characterNameDisplay: "Lease Hero",
      characterNameNormalized: "lease hero",
      passwordHash: "$argon2id$synthetic-lease",
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      verificationId: item.id,
      tokenDigest: digest("lease-token"),
      verificationExpiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
      outbox: item,
    });
    const firstOwner = "01987056-0000-7000-8000-000000000438";
    const secondOwner = "01987056-0000-7000-8000-000000000439";
    await expect(emailOutbox.claim(firstOwner, createdAt, new Date("2026-08-03T02:01:00.000Z")))
      .resolves.toMatchObject({ id: item.id, attemptCount: 1, leaseOwner: firstOwner });
    await expect(emailOutbox.claim(secondOwner, new Date("2026-08-03T02:00:30.000Z"),
      new Date("2026-08-03T02:01:30.000Z"))).resolves.toBeNull();
    await expect(emailOutbox.claim(secondOwner, new Date("2026-08-03T02:01:00.001Z"),
      new Date("2026-08-03T02:02:00.001Z")))
      .resolves.toMatchObject({ id: item.id, attemptCount: 2, leaseOwner: secondOwner });
    await expect(emailOutbox.beginDelivery(
      item.id, secondOwner, new Date("2026-08-03T02:01:00.002Z"),
    )).resolves.toBe(true);
    await emailOutbox.markFailed(item.id, secondOwner, "delivery_failed", new Date("2026-08-03T02:03:00.000Z"));
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, attempt_count, last_error_code, lease_owner FROM email_outbox WHERE id = ?",
      [binaryUuid(item.id)],
    );
    expect(rows).toEqual([{ status: "pending", attempt_count: 2, last_error_code: "delivery_failed", lease_owner: null }]);
  });
});

describe("account repositories", () => {
  it("returns domain accounts without credential digests and accepts a caller transaction", async () => {
    const account = await accounts.findForLogin({ kind: "email", value: "player@one.example" });
    expect(account).toMatchObject({
      id: accountId,
      emailDisplay: "Player@One.Example",
      characterNameDisplay: "Veloria Hero",
      passwordHash: "$argon2id$synthetic-original",
      gameReady: true,
      whitelistState: "approved",
    });
    expect(account).not.toHaveProperty("emailNormalized");
    expect(account).not.toHaveProperty("characterNameNormalized");
    expect(Object.keys(account ?? {}).join(",")).not.toMatch(/digest/i);

    await expect(accounts.findForLogin({ kind: "character_name", value: "veloria hero" }))
      .resolves.toMatchObject({ id: accountId });
    await expect(accounts.findForLogin({ kind: "email", value: "missing@example.test" }))
      .resolves.toBeNull();
  });

  it("marks email verified with a strict 16-byte account identifier", async () => {
    const verifiedAt = new Date("2026-08-03T02:01:00.000Z");
    await expect(accounts.markEmailVerified(binaryUuid(accountId), verifiedAt)).resolves.toBe(true);
    await expect(accounts.markEmailVerified(binaryUuid(accountId), verifiedAt)).resolves.toBe(false);
    await expect(accounts.markEmailVerified(Buffer.alloc(15), verifiedAt))
      .rejects.toMatchObject({ code: "repository_invalid" });
  });

  it("rolls back password and web-session changes when refresh revocation fails", async () => {
    await sessions.createWebSession({
      id: "01987056-0000-7000-8000-000000000402",
      accountId,
      expectedAuthVersion: 1n,
      sessionToken: "synthetic-web-session",
      csrfToken: "synthetic-csrf-token",
      expiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
    });
    await database.pool.execute(
      `INSERT INTO refresh_sessions (
        id, refresh_digest, account_id, family_id, access_digest, access_expires_at,
        expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        binaryUuid("01987056-0000-7000-8000-000000000403"), digest("synthetic-refresh-for-password"),
        binaryUuid(accountId), binaryUuid("01987056-0000-7000-8000-000000000404"), digest("synthetic-access-for-password"),
        new Date("2026-08-03T03:00:00.000Z"), new Date("2026-08-04T02:00:00.000Z"), createdAt, createdAt,
      ],
    );
    await database.pool.query(`
      CREATE TRIGGER reject_refresh_revoke BEFORE UPDATE ON refresh_sessions
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'private synthetic trigger detail'
    `);
    const changedAt = new Date("2026-08-03T02:02:00.000Z");
    const failure = await accounts.updatePasswordAndRevoke(
      binaryUuid(accountId),
      "$argon2id$synthetic-new",
      changedAt,
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "repository_unavailable" });
    expect(JSON.stringify(failure)).not.toContain("private synthetic trigger detail");
    await database.pool.query("DROP TRIGGER reject_refresh_revoke");

    const [unchanged] = await database.pool.query<RowDataPacket[]>(
      `SELECT password_hash,
        auth_version,
        (SELECT revoked_at FROM web_sessions WHERE account_id = accounts.id LIMIT 1) AS web_revoked_at
       FROM accounts WHERE id = ?`,
      [binaryUuid(accountId)],
    );
    expect(unchanged[0]?.password_hash).toBe("$argon2id$synthetic-original");
    expect(unchanged[0]?.auth_version).toBe("1");
    expect(unchanged[0]?.web_revoked_at).toBeNull();

    await accounts.updatePasswordAndRevoke(binaryUuid(accountId), "$argon2id$synthetic-new", changedAt);
    const [changed] = await database.pool.query<RowDataPacket[]>(
      `SELECT password_hash,
        auth_version,
        (SELECT revoked_at FROM web_sessions WHERE account_id = accounts.id LIMIT 1) AS web_revoked_at,
        (SELECT revoked_at FROM refresh_sessions WHERE account_id = accounts.id LIMIT 1) AS refresh_revoked_at
       FROM accounts WHERE id = ?`,
      [binaryUuid(accountId)],
    );
    expect(changed[0]?.password_hash).toBe("$argon2id$synthetic-new");
    expect(changed[0]?.auth_version).toBe("2");
    expect(changed[0]?.web_revoked_at).toEqual(changedAt);
    expect(changed[0]?.refresh_revoked_at).toEqual(changedAt);
  });
});

describe("session and ticket repositories", () => {
  it("persists only web-session digests and returns the caller token", async () => {
    const token = "synthetic-second-web-session";
    await expect(sessions.createWebSession({
      id: "01987056-0000-7000-8000-000000000410",
      accountId,
      expectedAuthVersion: 2n,
      sessionToken: token,
      csrfToken: "synthetic-second-csrf",
      expiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
    })).resolves.toBe(token);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT session_digest, csrf_digest FROM web_sessions WHERE id = ?",
      [binaryUuid("01987056-0000-7000-8000-000000000410")],
    );
    expect(rows[0]?.session_digest).toEqual(digest(token));
    expect(rows[0]?.csrf_digest).toEqual(digest("synthetic-second-csrf"));
    expect(JSON.stringify(rows[0])).not.toContain(token);

    await expect(sessions.findWebSession(token, new Date("2026-08-03T02:10:00.000Z")))
      .resolves.toMatchObject({
        accountId,
        account: {
          id: accountId,
          emailDisplay: "Player@One.Example",
          characterNameDisplay: "Veloria Hero",
          state: "active",
          gameReady: true,
        },
        csrfDigest: digest("synthetic-second-csrf"),
        expiresAt: new Date("2026-08-04T02:00:00.000Z"),
      });
    await expect(sessions.findWebSession(token, new Date("2026-08-04T02:00:00.000Z")))
      .resolves.toBeNull();
    await expect(sessions.revokeWebSession(token, new Date("2026-08-03T02:15:00.000Z")))
      .resolves.toBeUndefined();
    await expect(sessions.revokeWebSession(token, new Date("2026-08-03T02:16:00.000Z")))
      .resolves.toBeUndefined();
    await expect(sessions.findWebSession(token, new Date("2026-08-03T02:20:00.000Z")))
      .resolves.toBeNull();
  });

  it("blocks stale old-password issuance behind a concurrent auth-revision update", async () => {
    const raceAccountId = "01987056-0000-7000-8000-000000000450";
    const oldHash = "$argon2id$synthetic-race-old";
    const newHash = "$argon2id$synthetic-race-new";
    const oldPassword = "synthetic race old password";
    await withTransaction(database.pool, (transaction) => accounts.create({
      id: raceAccountId,
      emailDisplay: "Race@Example.test",
      emailNormalized: "race@example.test",
      characterNameDisplay: "Race Hero",
      characterNameNormalized: "race hero",
      passwordHash: oldHash,
      state: "active",
      gameReady: true,
      whitelistState: "approved",
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      createdAt,
    }, transaction));
    await accounts.markEmailVerified(binaryUuid(raceAccountId), createdAt);

    const passwordService: PasswordService = {
      validate: () => {},
      needsRehash: () => false,
      hash: async () => "$argon2id$synthetic-race-dummy",
      verify: async (hash, candidate) => hash === oldHash && candidate === oldPassword,
    };
    const authenticate = await createAuthenticate({
      accounts,
      passwordService,
      random: deterministicRandom(70),
    });
    const authenticated = await authenticate("race@example.test", oldPassword);
    expect(authenticated.account).not.toHaveProperty("authVersion");

    const mutation = await database.pool.getConnection();
    const issuanceLock = signal();
    let mutationCommitted = false;
    try {
      await mutation.beginTransaction();
      await mutation.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [binaryUuid(raceAccountId)]);
      await mutation.execute(
        `UPDATE accounts SET password_hash = ?, auth_version = auth_version + 1,
          version = version + 1, updated_at = ? WHERE id = ?`,
        [newHash, new Date("2026-08-03T02:30:00.000Z"), binaryUuid(raceAccountId)],
      );
      await mutation.execute(
        "UPDATE web_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE account_id = ?",
        [new Date("2026-08-03T02:30:00.000Z"), binaryUuid(raceAccountId)],
      );
      await mutation.execute(
        `UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?
         WHERE account_id = ?`,
        [
          new Date("2026-08-03T02:30:00.000Z"),
          new Date("2026-08-03T02:30:00.000Z"),
          binaryUuid(raceAccountId),
        ],
      );

      const lockAwarePool = {
        async execute(sql: string, values: unknown[]) {
          issuanceLock.release();
          return database.pool.execute(sql, values);
        },
        async getConnection() {
          const connection = await database.pool.getConnection();
          const wrapped = {
            beginTransaction: () => connection.beginTransaction(),
            commit: () => connection.commit(),
            rollback: () => connection.rollback(),
            release: () => connection.release(),
            execute(sql: string, values: unknown[]) {
              if (sql.includes("FOR UPDATE")) issuanceLock.release();
              return connection.execute(sql, values);
            },
          } as unknown as PoolConnection;
          return wrapped;
        },
      } as unknown as Pool;
      const raceSessions = new MySqlSessionRepository(lockAwarePool);
      const webSessions = new WebSessionService({
        sessions: raceSessions,
        clock: { now: () => new Date("2026-08-03T02:31:00.000Z") },
        random: deterministicRandom(80),
        csrfKey: Buffer.alloc(32, 0x33),
        sessionLifetimeSeconds: 28_800,
      });

      const issuance = webSessions.issue(authenticated).catch((error: unknown) => error);
      await issuanceLock.reached;
      await mutation.commit();
      mutationCommitted = true;

      await expect(issuance).resolves.toMatchObject({ code: "authentication_failed" });
      const [created] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM web_sessions WHERE account_id = ?",
        [binaryUuid(raceAccountId)],
      );
      expect(created).toEqual([]);
    } finally {
      if (!mutationCommitted) await mutation.rollback();
      mutation.release();
    }
  });

  it("stops accepting an issued session when email verification is removed", async () => {
    const transitionAccountId = "01987056-0000-7000-8000-000000000460";
    await withTransaction(database.pool, (transaction) => accounts.create({
      id: transitionAccountId,
      emailDisplay: "Transition@Example.test",
      emailNormalized: "transition@example.test",
      characterNameDisplay: "Transition Hero",
      characterNameNormalized: "transition hero",
      passwordHash: "$argon2id$synthetic-transition",
      state: "active",
      gameReady: true,
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      createdAt,
    }, transaction));
    await accounts.markEmailVerified(binaryUuid(transitionAccountId), createdAt);
    const current = await accounts.findForLogin({ kind: "email", value: "transition@example.test" });
    const transitionToken = "synthetic-transition-web-session";
    await sessions.createWebSession({
      id: "01987056-0000-7000-8000-000000000461",
      accountId: transitionAccountId,
      expectedAuthVersion: current!.authVersion,
      sessionToken: transitionToken,
      csrfToken: "synthetic-transition-csrf",
      expiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
    });

    await database.pool.execute(
      `UPDATE accounts SET email_verified_at = NULL, auth_version = auth_version + 1,
       version = version + 1 WHERE id = ?`,
      [binaryUuid(transitionAccountId)],
    );

    await expect(sessions.findWebSession(transitionToken, new Date("2026-08-03T02:40:00.000Z")))
      .resolves.toBeNull();
  });

  it("advances the authentication revision during global session revocation", async () => {
    const revokeAccountId = "01987056-0000-7000-8000-000000000470";
    await withTransaction(database.pool, (transaction) => accounts.create({
      id: revokeAccountId,
      emailDisplay: "Revoke@Example.test",
      emailNormalized: "revoke@example.test",
      characterNameDisplay: "Revoke Hero",
      characterNameNormalized: "revoke hero",
      passwordHash: "$argon2id$synthetic-revoke",
      state: "active",
      gameReady: true,
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      createdAt,
    }, transaction));
    await accounts.markEmailVerified(binaryUuid(revokeAccountId), createdAt);
    await sessions.createWebSession({
      id: "01987056-0000-7000-8000-000000000471",
      accountId: revokeAccountId,
      expectedAuthVersion: 1n,
      sessionToken: "synthetic-revoke-web-session",
      csrfToken: "synthetic-revoke-csrf",
      expiresAt: new Date("2026-08-04T02:00:00.000Z"),
      createdAt,
    });

    await sessions.revokeAllForAccount(
      binaryUuid(revokeAccountId),
      new Date("2026-08-03T02:45:00.000Z"),
    );

    await expect(accounts.findForLogin({ kind: "email", value: "revoke@example.test" }))
      .resolves.toMatchObject({ authVersion: 2n });
    await expect(sessions.findWebSession(
      "synthetic-revoke-web-session",
      new Date("2026-08-03T02:46:00.000Z"),
    )).resolves.toBeNull();
  });

  it("rotates refresh tokens once and treats the concurrent second use as replay", async () => {
    const oldToken = "synthetic-refresh-old";
    const familyId = "01987056-0000-7000-8000-000000000412";
    const currentAccount = await accounts.findForLogin({ kind: "email", value: "player@one.example" });
    await database.pool.execute(
      `INSERT INTO refresh_sessions (
        id, refresh_digest, account_id, family_id, auth_version, access_digest,
        access_expires_at, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        binaryUuid("01987056-0000-7000-8000-000000000411"), digest(oldToken), binaryUuid(accountId),
        binaryUuid(familyId), currentAccount!.authVersion.toString(), digest("synthetic-access-old"), new Date("2026-08-03T04:00:00.000Z"),
        new Date("2026-08-04T02:00:00.000Z"), createdAt, createdAt,
      ],
    );
    const rotation = {
      refreshDigest: digest(oldToken),
      replacement: {
        id: "01987056-0000-7000-8000-000000000413",
        refreshDigest: digest("synthetic-refresh-new"),
        accessDigest: digest("synthetic-access-new"),
        expiresAt: new Date("2026-08-04T02:05:00.000Z"),
        accessExpiresAt: new Date("2026-08-03T02:20:00.000Z"),
      },
      now: new Date("2026-08-03T02:05:00.000Z"),
    };
    const results = await Promise.all([
      sessions.rotateRefresh(rotation),
      sessions.rotateRefresh(rotation),
    ]);
    expect(results.filter((result) => result === "replay")).toHaveLength(1);
    expect(results.filter((result) => typeof result === "object")).toEqual([
      expect.objectContaining({
        account: expect.objectContaining({ id: accountId, characterNameDisplay: "Veloria Hero" }),
      }),
    ]);
    await expect(sessions.rotateRefresh(rotation)).resolves.toBe("replay");
    const [family] = await database.pool.query<RowDataPacket[]>(
      "SELECT revoked_at FROM refresh_sessions WHERE family_id = ?",
      [binaryUuid(familyId)],
    );
    expect(family).toHaveLength(2);
    expect(family.every((row) => row.revoked_at instanceof Date)).toBe(true);
    await expect(sessions.rotateRefresh({ ...rotation, refreshDigest: digest("unknown-refresh") }))
      .resolves.toBe("invalid");
  });

  it("rejects stale launcher issuance after the authentication revision advances", async () => {
    const launcherAccountId = "01987056-0000-7000-8000-000000000416";
    await withTransaction(database.pool, (transaction) => accounts.create({
      id: launcherAccountId,
      emailDisplay: "Launcher@Example.test",
      emailNormalized: "launcher@example.test",
      characterNameDisplay: "Launcher Hero",
      characterNameNormalized: "launcher hero",
      passwordHash: "$argon2id$synthetic-launcher",
      state: "active",
      gameReady: true,
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: createdAt,
      createdAt,
    }, transaction));
    await accounts.markEmailVerified(binaryUuid(launcherAccountId), createdAt);
    const input = {
      id: "01987056-0000-7000-8000-000000000417",
      familyId: "01987056-0000-7000-8000-000000000418",
      accountId: launcherAccountId,
      expectedAuthVersion: 1n,
      refreshDigest: digest("synthetic-issued-refresh"),
      accessDigest: digest("synthetic-issued-access"),
      expiresAt: new Date("2026-09-02T02:00:00.000Z"),
      accessExpiresAt: new Date("2026-08-03T02:15:00.000Z"),
      createdAt,
    };
    await expect(sessions.createLauncherSession(input)).resolves.toBe(true);
    await sessions.revokeAllForAccount(binaryUuid(launcherAccountId), new Date("2026-08-03T02:06:00.000Z"));
    await expect(sessions.createLauncherSession({
      ...input,
      id: "01987056-0000-7000-8000-000000000419",
      familyId: "01987056-0000-7000-8000-000000000421",
      refreshDigest: digest("synthetic-stale-refresh"),
      accessDigest: digest("synthetic-stale-access"),
    })).resolves.toBe(false);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT refresh_digest, access_digest, auth_version, revoked_at
       FROM refresh_sessions WHERE account_id = ?`,
      [binaryUuid(launcherAccountId)],
    );
    expect(rows).toEqual([{
      refresh_digest: input.refreshDigest,
      access_digest: input.accessDigest,
      auth_version: "1",
      revoked_at: new Date("2026-08-03T02:06:00.000Z"),
    }]);
  });

  it("revokes a refresh family idempotently by digest without exposing existence", async () => {
    const refreshDigest = digest("synthetic-logout-refresh");
    const familyId = binaryUuid("01987056-0000-7000-8000-000000000415");
    await database.pool.execute(
      `INSERT INTO refresh_sessions (
        id, refresh_digest, account_id, family_id, auth_version, access_digest,
        access_expires_at, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      [
        binaryUuid("01987056-0000-7000-8000-000000000414"), refreshDigest,
        binaryUuid(accountId), familyId, digest("synthetic-logout-access"),
        new Date("2026-08-03T04:00:00.000Z"), new Date("2026-08-04T02:00:00.000Z"),
        createdAt, createdAt,
      ],
    );
    await expect(sessions.revokeRefreshFamily(refreshDigest, new Date("2026-08-03T02:07:00.000Z")))
      .resolves.toBeUndefined();
    await expect(sessions.revokeRefreshFamily(refreshDigest, new Date("2026-08-03T02:08:00.000Z")))
      .resolves.toBeUndefined();
    await expect(sessions.revokeRefreshFamily(digest("unknown-logout"), new Date("2026-08-03T02:08:00.000Z")))
      .resolves.toBeUndefined();
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT revoked_at FROM refresh_sessions WHERE family_id = ?",
      [familyId],
    );
    expect(rows).toEqual([{ revoked_at: new Date("2026-08-03T02:07:00.000Z") }]);
  });

  it("consumes a game ticket exactly once under concurrency", async () => {
    const ticket = "synthetic-game-ticket";
    const access = "synthetic-game-ticket-access";
    const currentAccount = await accounts.findForLogin({ kind: "email", value: "player@one.example" });
    await expect(sessions.createLauncherSession({
      id: "01987056-0000-7000-8000-000000000422",
      familyId: "01987056-0000-7000-8000-000000000423",
      accountId,
      expectedAuthVersion: currentAccount!.authVersion,
      refreshDigest: digest("synthetic-game-ticket-refresh"),
      accessDigest: digest(access),
      expiresAt: new Date("2026-09-02T02:00:00.000Z"),
      accessExpiresAt: new Date("2026-08-03T02:15:00.000Z"),
      createdAt,
    })).resolves.toBe(true);
    await expect(tickets.issue({
      id: "01987056-0000-7000-8000-000000000420",
      accessDigest: digest(access),
      ticketDigest: digest(ticket),
      purpose: "admission",
      audience: "skymp:test:veloria-one",
      environment: "test",
      expiresAt: new Date("2026-08-03T02:01:00.000Z"),
      createdAt,
      audit: {
        id: "01987056-0000-7000-8000-000000000424",
        correlationId: "01987056-0000-7000-8000-000000000425",
        sourceHash: digest("synthetic-ticket-source"),
      },
    })).resolves.toBe("issued");
    await expect(tickets.consume({
      ticketDigest: digest(ticket),
      audience: "wrong-audience",
      environment: "test",
      now: new Date("2026-08-03T02:00:30.000Z"),
      audit: {
        id: "01987056-0000-7000-8000-000000000426",
        correlationId: "01987056-0000-7000-8000-000000000427",
        sourceHash: null,
      },
    }))
      .resolves.toBeNull();

    const results = await Promise.all([
      tickets.consume({
        ticketDigest: digest(ticket), audience: "skymp:test:veloria-one",
        environment: "test",
        now: new Date("2026-08-03T02:00:30.000Z"),
        audit: { id: "01987056-0000-7000-8000-000000000428",
          correlationId: "01987056-0000-7000-8000-000000000429", sourceHash: null },
      }),
      tickets.consume({
        ticketDigest: digest(ticket), audience: "skymp:test:veloria-one",
        environment: "test",
        now: new Date("2026-08-03T02:00:30.000Z"),
        audit: { id: "01987056-0000-7000-8000-000000000430",
          correlationId: "01987056-0000-7000-8000-000000000431", sourceHash: null },
      }),
    ]);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect(results.filter((result) => result !== null)).toEqual([{
      ticketId: "01987056-0000-7000-8000-000000000420",
      accountId,
      characterId: accountId,
      purpose: "admission",
      audience: "skymp:test:veloria-one",
      environment: "test",
      expiresAt: new Date("2026-08-03T02:01:00.000Z"),
    }]);

    const [stored] = await database.pool.query<RowDataPacket[]>(
      "SELECT ticket_digest FROM game_tickets WHERE id = ?",
      [binaryUuid("01987056-0000-7000-8000-000000000420")],
    );
    expect(stored[0]?.ticket_digest).toEqual(digest(ticket));
    expect(JSON.stringify(stored[0])).not.toContain(ticket);
  });
});
