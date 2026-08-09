import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";
import { withTransaction } from "../../src/db/transaction.js";
import type { Mailer, VerificationMail } from "../../src/mail/mailer.js";
import { EmailOutboxDispatcher, encryptVerificationMail } from "../../src/mail/outbox.js";
import {
  MySqlEmailOutboxRepository,
  type EmailOutboxRepository,
  type NewEmailOutbox,
} from "../../src/repositories/email-outbox.js";
import { MySqlRegistrationRepository, type PendingRegistration } from "../../src/repositories/registration.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const encryptionKey = Buffer.alloc(32, 11);
const initialAt = new Date("2026-08-03T04:00:00.000Z");
const dispatchAt = new Date("2026-08-03T04:10:00.000Z");

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function binaryUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

function outbox(id: string, token: string, at: Date): NewEmailOutbox {
  return {
    id,
    dedupeKey: digest(`dedupe-${id}`),
    ...encryptVerificationMail({
      to: "Player@example.test",
      link: `https://kingdomsofveloria.com/account/verify?token=${token}`,
      idempotencyKey: id,
    }, encryptionKey, digest(`nonce-${id}`).subarray(0, 12)),
    availableAt: at,
    createdAt: at,
  };
}

function pending(
  accountId: string,
  verificationId: string,
  suffix: string,
  token: string,
  expiresAt: Date,
): PendingRegistration {
  return {
    accountId,
    emailDisplay: "Player@example.test",
    emailNormalized: `player-${suffix}@example.test`,
    characterNameDisplay: `Player ${suffix}`,
    characterNameNormalized: `player ${suffix}`,
    passwordHash: "$argon2id$synthetic",
    termsVersion: "seven-edicts-v1",
    termsAcceptedAt: initialAt,
    verificationId,
    tokenDigest: digest(token),
    verificationExpiresAt: expiresAt,
    createdAt: initialAt,
    outbox: outbox(verificationId, token, initialAt),
  };
}

async function seedVersion4PendingRegistration(pool: Pool, input: PendingRegistration): Promise<void> {
  await withTransaction(pool, async (connection) => {
    await connection.execute(
      `INSERT INTO accounts (
         id, email_display, email_normalized, character_name_display, character_name_normalized,
         password_hash, email_verified_at, state, game_ready, version, created_at, updated_at,
         terms_version, terms_accepted_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'active', 0, 1, ?, ?, ?, ?)`,
      [binaryUuid(input.accountId), input.emailDisplay, Buffer.from(input.emailNormalized),
        input.characterNameDisplay, Buffer.from(input.characterNameNormalized), input.passwordHash,
        input.createdAt, input.createdAt, input.termsVersion, input.termsAcceptedAt],
    );
    await connection.execute(
      `INSERT INTO email_verifications (id, token_digest, account_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [binaryUuid(input.verificationId), Buffer.from(input.tokenDigest), binaryUuid(input.accountId),
        input.verificationExpiresAt, input.createdAt],
    );
    await connection.execute(
      `INSERT INTO email_outbox (
         id, dedupe_key, nonce, ciphertext, auth_tag, available_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [binaryUuid(input.outbox.id), Buffer.from(input.outbox.dedupeKey), Buffer.from(input.outbox.nonce),
        Buffer.from(input.outbox.ciphertext), Buffer.from(input.outbox.tag), input.outbox.availableAt,
        input.outbox.createdAt],
    );
  });
}

class RecordingMailer implements Mailer {
  readonly sent: VerificationMail[] = [];
  async sendVerification(message: VerificationMail): Promise<void> {
    this.sent.push(structuredClone(message));
  }
}

let database: TestMariaDb;
let registrations: MySqlRegistrationRepository;
let emailOutbox: MySqlEmailOutboxRepository;

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  registrations = new MySqlRegistrationRepository(database.pool);
  emailOutbox = new MySqlEmailOutboxRepository(database.pool);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("verification-aware email outbox", () => {
  it("quarantines version-4 leases permanently while preserving unleased pending delivery", async () => {
    const legacyDatabase = await startMariaDb();
    const legacyMigrations = await mkdtemp(join(tmpdir(), "veloria-v4-outbox-"));
    try {
      const source = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
      for (const name of [
        "001_unified_accounts.sql",
        "002_skymp_authority_bridge.sql",
        "003_account_registration.sql",
        "004_email_outbox.sql",
      ]) {
        await copyFile(join(source, name), join(legacyMigrations, name));
      }
      await runMigrations(legacyDatabase.pool, { migrationsDirectory: legacyMigrations });
      const id = "01987056-0000-7000-8000-000000000751";
      const unleasedId = "01987056-0000-7000-8000-000000000754";
      await seedVersion4PendingRegistration(legacyDatabase.pool, pending(
        "01987056-0000-7000-8000-000000000750",
        id,
        "v4-lease",
        "H".repeat(43),
        new Date("2026-08-04T04:00:00.000Z"),
      ));
      await seedVersion4PendingRegistration(legacyDatabase.pool, pending(
        "01987056-0000-7000-8000-000000000755",
        unleasedId,
        "v4-unleased",
        "K".repeat(43),
        new Date("2026-08-04T04:00:00.000Z"),
      ));
      await legacyDatabase.pool.execute(
        `UPDATE email_outbox SET lease_owner = ?, lease_expires_at = ? WHERE id = ?`,
        [binaryUuid("01987056-0000-7000-8000-000000000752"),
          new Date("2026-08-03T04:20:00.000Z"), binaryUuid(id)],
      );
      await legacyDatabase.pool.execute(
        "UPDATE email_outbox SET available_at = ? WHERE id = ?",
        [new Date("2026-08-03T04:22:00.000Z"), binaryUuid(unleasedId)],
      );

      await runMigrations(legacyDatabase.pool);
      const [rows] = await legacyDatabase.pool.query<RowDataPacket[]>(
        `SELECT id, status, lease_owner, lease_expires_at, last_error_code
         FROM email_outbox WHERE id IN (?, ?) ORDER BY id`,
        [binaryUuid(id), binaryUuid(unleasedId)],
      );
      expect(rows).toEqual([
        {
          id: binaryUuid(id),
          status: "uncertain",
          lease_owner: null,
          lease_expires_at: null,
          last_error_code: "delivery_uncertain",
        },
        {
          id: binaryUuid(unleasedId),
          status: "pending",
          lease_owner: null,
          lease_expires_at: null,
          last_error_code: null,
        },
      ]);
      const migratedOutbox = new MySqlEmailOutboxRepository(legacyDatabase.pool);
      const mailer = new RecordingMailer();
      let now = new Date("2026-08-03T04:21:00.000Z");
      let lease = 756;
      const dispatcher = new EmailOutboxDispatcher({
        repository: migratedOutbox,
        mailer,
        encryptionKey,
        clock: { now: () => now },
        random: { uuidV7: () => `01987056-0000-7000-8000-${String(lease++).padStart(12, "0")}` },
      });

      await expect(dispatcher.dispatchOnce()).resolves.toBe(0);
      expect(mailer.sent).toEqual([]);

      now = new Date("2026-08-03T04:23:00.000Z");
      await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
      await expect(dispatcher.dispatchOnce()).resolves.toBe(0);
      expect(mailer.sent).toEqual([expect.objectContaining({ idempotencyKey: unleasedId })]);

      const [deliveredRows] = await legacyDatabase.pool.query<RowDataPacket[]>(
        "SELECT id, status FROM email_outbox WHERE id IN (?, ?) ORDER BY id",
        [binaryUuid(id), binaryUuid(unleasedId)],
      );
      expect(deliveredRows).toEqual([
        { id: binaryUuid(id), status: "uncertain" },
        { id: binaryUuid(unleasedId), status: "sent" },
      ]);
    } finally {
      await rm(legacyMigrations, { recursive: true, force: true });
      await legacyDatabase.stop();
    }
  }, 180_000);

  it("registration followed by resend before dispatch sends only the replacement link", async () => {
    const accountId = "01987056-0000-7000-8000-000000000701";
    const oldId = "01987056-0000-7000-8000-000000000702";
    const newId = "01987056-0000-7000-8000-000000000703";
    const oldToken = "A".repeat(43);
    const newToken = "B".repeat(43);
    await registrations.createPending(pending(
      accountId, oldId, "replace", oldToken, new Date("2026-08-04T04:00:00.000Z"),
    ));
    await expect(registrations.replaceForUnverifiedEmail("player-replace@example.test", () => ({
      id: newId,
      tokenDigest: digest(newToken),
      expiresAt: new Date("2026-08-04T04:05:00.000Z"),
      createdAt: new Date("2026-08-03T04:05:00.000Z"),
      outbox: outbox(newId, newToken, new Date("2026-08-03T04:05:00.000Z")),
    }))).resolves.toBe("sent");

    const mailer = new RecordingMailer();
    let lease = 710;
    const dispatcher = new EmailOutboxDispatcher({
      repository: emailOutbox,
      mailer,
      encryptionKey,
      clock: { now: () => dispatchAt },
      random: { uuidV7: () => `01987056-0000-7000-8000-${String(lease++).padStart(12, "0")}` },
    });
    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    await expect(dispatcher.dispatchOnce()).resolves.toBe(0);
    expect(mailer.sent).toEqual([expect.objectContaining({
      idempotencyKey: newId,
      link: `https://kingdomsofveloria.com/account/verify?token=${newToken}`,
    })]);
    expect(JSON.stringify(mailer.sent)).not.toContain(oldToken);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT id, status FROM email_outbox WHERE id IN (?, ?) ORDER BY id",
      [binaryUuid(oldId), binaryUuid(newId)],
    );
    expect(rows).toEqual([
      { id: binaryUuid(oldId), status: "canceled" },
      { id: binaryUuid(newId), status: "sent" },
    ]);
  });

  it("marks an expired verification mail terminal without contacting SMTP", async () => {
    const accountId = "01987056-0000-7000-8000-000000000721";
    const verificationId = "01987056-0000-7000-8000-000000000722";
    await registrations.createPending(pending(
      accountId, verificationId, "expired", "C".repeat(43), new Date("2026-08-03T04:09:59.999Z"),
    ));
    const mailer = new RecordingMailer();
    const dispatcher = new EmailOutboxDispatcher({
      repository: emailOutbox,
      mailer,
      encryptionKey,
      clock: { now: () => dispatchAt },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000723" },
    });

    await expect(dispatcher.dispatchOnce()).resolves.toBe(0);
    expect(mailer.sent).toEqual([]);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      "SELECT status, last_error_code FROM email_outbox WHERE id = ?",
      [binaryUuid(verificationId)],
    );
    expect(rows).toEqual([{ status: "canceled", last_error_code: "verification_ineligible" }]);
  });

  it("serializes a claimed delivery boundary against replacement without invalid mail state", async () => {
    const accountId = "01987056-0000-7000-8000-000000000731";
    const oldId = "01987056-0000-7000-8000-000000000732";
    const newId = "01987056-0000-7000-8000-000000000733";
    await registrations.createPending(pending(
      accountId, oldId, "race", "D".repeat(43), new Date("2026-08-04T04:00:00.000Z"),
    ));
    const owner = "01987056-0000-7000-8000-000000000734";
    const claimed = await emailOutbox.claim(owner, dispatchAt, new Date("2026-08-03T04:11:00.000Z"));
    expect(claimed?.id).toBe(oldId);

    const [began, replacement] = await Promise.all([
      emailOutbox.beginDelivery(oldId, owner, dispatchAt),
      registrations.replaceForUnverifiedEmail("player-race@example.test", () => ({
        id: newId,
        tokenDigest: digest("E".repeat(43)),
        expiresAt: new Date("2026-08-04T04:05:00.000Z"),
        createdAt: new Date("2026-08-03T04:05:00.000Z"),
        outbox: outbox(newId, "E".repeat(43), new Date("2026-08-03T04:05:00.000Z")),
      })),
    ]);

    expect([[true, "ineligible"], [false, "sent"]]).toContainEqual([began, replacement]);
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT o.id, o.status, v.consumed_at
       FROM email_outbox o JOIN email_verifications v ON v.id = o.id
       WHERE v.account_id = ? ORDER BY o.id`,
      [binaryUuid(accountId)],
    );
    if (began) {
      expect(rows).toEqual([{ id: binaryUuid(oldId), status: "sending", consumed_at: null }]);
      await emailOutbox.markFailed(oldId, owner, "delivery_failed", new Date("2026-08-03T04:12:00.000Z"));
    } else {
      expect(rows).toEqual([
        expect.objectContaining({ id: binaryUuid(oldId), status: "canceled", consumed_at: expect.any(Date) }),
        { id: binaryUuid(newId), status: "pending", consumed_at: null },
      ]);
    }
  });

  it("allows replacement to cancel an outbox claim racing before the send boundary", async () => {
    const accountId = "01987056-0000-7000-8000-000000000741";
    const oldId = "01987056-0000-7000-8000-000000000742";
    const newId = "01987056-0000-7000-8000-000000000743";
    await registrations.createPending(pending(
      accountId, oldId, "claim-race", "F".repeat(43), new Date("2026-08-04T04:00:00.000Z"),
    ));
    const owner = "01987056-0000-7000-8000-000000000744";
    const [claimed, replacement] = await Promise.all([
      emailOutbox.claim(owner, dispatchAt, new Date("2026-08-03T04:11:00.000Z")),
      registrations.replaceForUnverifiedEmail("player-claim-race@example.test", () => ({
        id: newId,
        tokenDigest: digest("G".repeat(43)),
        expiresAt: new Date("2026-08-04T04:05:00.000Z"),
        createdAt: new Date("2026-08-03T04:05:00.000Z"),
        outbox: outbox(newId, "G".repeat(43), new Date("2026-08-03T04:05:00.000Z")),
      })),
    ]);

    expect(replacement).toBe("sent");
    if (claimed) {
      await expect(emailOutbox.beginDelivery(claimed.id, owner, dispatchAt))
        .resolves.toBe(claimed.id === newId);
    }
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT o.id, o.status, v.consumed_at
       FROM email_outbox o JOIN email_verifications v ON v.id = o.id
       WHERE v.account_id = ? ORDER BY o.id`,
      [binaryUuid(accountId)],
    );
    expect(rows[0]).toEqual(expect.objectContaining({
      id: binaryUuid(oldId),
      status: "canceled",
      consumed_at: expect.any(Date),
    }));
    expect(rows[1]).toEqual(expect.objectContaining({
      id: binaryUuid(newId),
      consumed_at: null,
    }));
    expect(["pending", "leased", "sending"]).toContain(rows[1]?.status);
  });

  it("preserves the live token when SMTP succeeds but sent-state finalization fails", async () => {
    const accountId = "01987056-0000-7000-8000-000000000761";
    const verificationId = "01987056-0000-7000-8000-000000000762";
    await registrations.createPending(pending(
      accountId, verificationId, "finalize", "I".repeat(43), new Date("2026-08-04T04:00:00.000Z"),
    ));
    const finalizationFailureRepository: EmailOutboxRepository = {
      claim: (...args) => emailOutbox.claim(...args),
      beginDelivery: (...args) => emailOutbox.beginDelivery(...args),
      markSent: async () => { throw new Error("private transient database detail"); },
      markFailed: (...args) => emailOutbox.markFailed(...args),
      markUncertain: (...args) => emailOutbox.markUncertain(...args),
    };
    const mailer = new RecordingMailer();
    const dispatcher = new EmailOutboxDispatcher({
      repository: finalizationFailureRepository,
      mailer,
      encryptionKey,
      clock: { now: () => dispatchAt },
      random: { uuidV7: () => "01987056-0000-7000-8000-000000000763" },
    });
    await expect(dispatcher.dispatchOnce()).resolves.toBe(1);
    expect(mailer.sent).toHaveLength(1);
    await expect(registrations.replaceForUnverifiedEmail("player-finalize@example.test", () => ({
      id: "01987056-0000-7000-8000-000000000764",
      tokenDigest: digest("J".repeat(43)),
      expiresAt: new Date("2026-08-04T04:05:00.000Z"),
      createdAt: new Date("2026-08-03T04:11:00.000Z"),
      outbox: outbox(
        "01987056-0000-7000-8000-000000000764",
        "J".repeat(43),
        new Date("2026-08-03T04:11:00.000Z"),
      ),
    }))).resolves.toBe("ineligible");
    const [rows] = await database.pool.query<RowDataPacket[]>(
      `SELECT o.status, v.consumed_at FROM email_outbox o
       JOIN email_verifications v ON v.id = o.id WHERE o.id = ?`,
      [binaryUuid(verificationId)],
    );
    expect(rows).toEqual([{ status: "sending", consumed_at: null }]);
  });
});
