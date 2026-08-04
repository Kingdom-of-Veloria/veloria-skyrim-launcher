import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { Mailer, VerificationMail } from "../src/mail/mailer.js";
import type {
  PendingRegistration,
  RegistrationRepository,
  VerificationIssue,
} from "../src/repositories/registration.js";
import type { RegistrationRateLimitInput, RegistrationRateLimiter } from "../src/services/registration.js";
import { validatePassword, type PasswordService } from "../src/security/passwords.js";
import type { BreachedPasswordClient } from "../src/security/breached-passwords.js";
import { deriveAccountSecurityKeys, verificationTokenDigest } from "../src/security/account-keys.js";
import { decryptVerificationMail } from "../src/mail/outbox.js";
import type { ClaimedEmailOutbox, EmailOutboxRepository } from "../src/repositories/email-outbox.js";

const now = new Date("2026-08-03T12:00:00.000Z");
const keys = deriveAccountSecurityKeys("synthetic-token-pepper-that-is-at-least-thirty-two-bytes");

function digest(value: string): Buffer {
  return verificationTokenDigest(value, keys.verificationDigestKey);
}

async function* safeBody(): AsyncIterable<Uint8Array> {
  yield Buffer.from(`${"A".repeat(35)}:0\n`);
}

const breachClient: BreachedPasswordClient = {
  endpoint: "https://breaches.example.test/range",
  request: async (request) => ({
    statusCode: 200,
    contentType: "text/plain",
    url: request.url,
    body: safeBody(),
  }),
};

const passwordService: PasswordService = Object.freeze({
  validate: validatePassword,
  hash: async () => "$argon2id$synthetic",
  verify: async () => false,
  needsRehash: () => false,
});

interface StoredAccount {
  id: string;
  emailDisplay: string;
  emailNormalized: string;
  verifiedAt: Date | null;
}

interface StoredVerification extends VerificationIssue {
  accountId: string;
  consumedAt?: Date;
}

class VerificationRepository implements RegistrationRepository {
  readonly accounts: StoredAccount[] = [];
  readonly verifications: StoredVerification[] = [];

  seedAccount(account: StoredAccount): void {
    this.accounts.push(structuredClone(account));
  }

  seedToken(accountId: string, token: string, expiresAt: Date): void {
    this.verifications.push({
      id: `01987056-0000-7000-8000-${String(this.verifications.length + 1).padStart(12, "0")}`,
      accountId,
      tokenDigest: digest(token),
      expiresAt,
      createdAt: now,
    });
  }

  async createPending(_input: PendingRegistration): Promise<void> {
    throw new Error("unused");
  }

  async replaceForUnverifiedEmail(
    emailNormalized: string,
    createIssue: (emailDisplay: string) => VerificationIssue,
  ): Promise<"sent" | "ineligible"> {
    const account = this.accounts.find((candidate) => candidate.emailNormalized === emailNormalized);
    if (!account || account.verifiedAt) return "ineligible";
    const issue = createIssue(account.emailDisplay);
    for (const existing of this.verifications) {
      if (existing.accountId === account.id && !existing.consumedAt) existing.consumedAt = issue.createdAt;
    }
    this.verifications.push({ ...structuredClone(issue), accountId: account.id });
    return "sent";
  }

  async consume(tokenDigest: Uint8Array, consumedAt: Date): Promise<boolean> {
    const verification = this.verifications.find((candidate) =>
      Buffer.from(candidate.tokenDigest).equals(Buffer.from(tokenDigest)));
    if (!verification || verification.consumedAt || verification.expiresAt.getTime() <= consumedAt.getTime()) {
      return false;
    }
    const account = this.accounts.find((candidate) => candidate.id === verification.accountId);
    if (!account || account.verifiedAt) return false;
    verification.consumedAt = consumedAt;
    account.verifiedAt = consumedAt;
    return true;
  }
}

class MemoryOutboxRepository implements EmailOutboxRepository {
  async claim(): Promise<ClaimedEmailOutbox | null> { return null; }
  async beginDelivery(): Promise<boolean> { return true; }
  async markSent(): Promise<void> {}
  async markFailed(): Promise<void> {}
  async markUncertain(): Promise<void> {}
}

class MemoryMailer implements Mailer {
  readonly sent: VerificationMail[] = [];
  failure?: Error;

  async sendVerification(message: VerificationMail): Promise<void> {
    if (this.failure) throw this.failure;
    this.sent.push(structuredClone(message));
  }
}

class Limiter implements RegistrationRateLimiter {
  readonly inputs: RegistrationRateLimitInput[] = [];
  result: "allowed" | "limited" = "allowed";
  failure?: Error;

  async consume(input: RegistrationRateLimitInput): Promise<"allowed" | "limited"> {
    this.inputs.push(structuredClone(input));
    if (this.failure) throw this.failure;
    return this.result;
  }
}

async function testApp(overrides: {
  repository?: VerificationRepository;
  mailer?: MemoryMailer;
  limiter?: Limiter;
} = {}) {
  const repository = overrides.repository ?? new VerificationRepository();
  const mailer = overrides.mailer ?? new MemoryMailer();
  const rateLimiter = overrides.limiter ?? new Limiter();
  const app = await buildApp({
    mode: "test",
    passwordService,
    dependencies: { clock: { now: () => now } },
    accountApi: {
      repository,
      outboxRepository: new MemoryOutboxRepository(),
      mailer,
      breachedPasswordClient: breachClient,
      rateLimiter,
      tokenDigestKey: keys.verificationDigestKey,
      outboxEncryptionKey: keys.outboxEncryptionKey,
      rateLimitKey: keys.rateLimitKey,
      termsVersion: "seven-edicts-v1",
    },
  });
  return { app, repository, mailer, rateLimiter };
}

function tokenFromMail(mail: VerificationMail): string {
  return new URL(mail.link).searchParams.get("token")!;
}

describe("POST /auth/verification/resend", () => {
  it("uses one generic response for eligible, missing, malformed, verified, and mail-failure identities", async () => {
    const repository = new VerificationRepository();
    repository.seedAccount({
      id: "01987056-0000-7000-8000-000000000501",
      emailDisplay: "Player@example.com",
      emailNormalized: "player@example.com",
      verifiedAt: null,
    });
    repository.seedAccount({
      id: "01987056-0000-7000-8000-000000000502",
      emailDisplay: "Verified@example.com",
      emailNormalized: "verified@example.com",
      verifiedAt: now,
    });
    const successful = await testApp({ repository });
    const expected = { status: "verification_sent_if_eligible" };
    for (const email of [" PLAYER@example.com ", "missing@example.com", "not-an-email", "verified@example.com"]) {
      const response = await successful.app.inject({
        method: "POST", url: "/auth/verification/resend", payload: { email },
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual(expected);
    }
    expect(successful.mailer.sent).toHaveLength(0);
    const queued = decryptVerificationMail(repository.verifications.at(-1)!.outbox, keys.outboxEncryptionKey);
    expect(queued.to).toBe("Player@example.com");
    expect(queued.link).toMatch(
      /^https:\/\/kingdomsofveloria\.com\/account\/verify\?token=[A-Za-z0-9_-]{43}$/,
    );
    await successful.app.close();

    const failingMailer = new MemoryMailer();
    failingMailer.failure = new Error("private smtp credential detail");
    const failing = await testApp({ repository, mailer: failingMailer });
    const failureResponse = await failing.app.inject({
      method: "POST", url: "/auth/verification/resend", payload: { email: "player@example.com" },
    });
    expect(failureResponse.statusCode).toBe(202);
    expect(failureResponse.json()).toEqual(expected);
    expect(failureResponse.body).not.toContain("private smtp credential detail");
    await failing.app.close();
  });

  it("atomically invalidates the previous token when the replacement mail is durably enqueued", async () => {
    const repository = new VerificationRepository();
    repository.seedAccount({
      id: "01987056-0000-7000-8000-000000000503",
      emailDisplay: "Player@example.com",
      emailNormalized: "player@example.com",
      verifiedAt: null,
    });
    const { app } = await testApp({ repository });
    await app.inject({ method: "POST", url: "/auth/verification/resend", payload: { email: "player@example.com" } });
    await app.inject({ method: "POST", url: "/auth/verification/resend", payload: { email: "player@example.com" } });
    const first = tokenFromMail(decryptVerificationMail(repository.verifications[0]!.outbox, keys.outboxEncryptionKey));
    const second = tokenFromMail(decryptVerificationMail(repository.verifications[1]!.outbox, keys.outboxEncryptionKey));

    const replaced = await app.inject({ method: "POST", url: "/auth/verification/consume", payload: { token: first } });
    const current = await app.inject({ method: "POST", url: "/auth/verification/consume", payload: { token: second } });
    expect(replaced.statusCode).toBe(400);
    expect(replaced.json()).toEqual({ error: "verification_token_invalid" });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toEqual({ status: "verified" });
    await app.close();
  });

  it("rate-limits resend without revealing whether the identity exists", async () => {
    const limiter = new Limiter();
    limiter.result = "limited";
    const { app, mailer, rateLimiter } = await testApp({ limiter });
    const response = await app.inject({
      method: "POST", url: "/auth/verification/resend", payload: { email: "player@example.com" },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "verification_sent_if_eligible" });
    expect(mailer.sent).toHaveLength(0);
    expect(rateLimiter.inputs[0]).toEqual(expect.objectContaining({ route: "verification_resend" }));
    expect(JSON.stringify(rateLimiter.inputs)).not.toContain("player@example.com");
    await app.close();
  });
});

describe("POST /auth/verification/consume", () => {
  it("atomically verifies one unexpired token exactly once under concurrent use", async () => {
    const repository = new VerificationRepository();
    const accountId = "01987056-0000-7000-8000-000000000510";
    const token = "A".repeat(43);
    repository.seedAccount({
      id: accountId,
      emailDisplay: "Player@example.com",
      emailNormalized: "player@example.com",
      verifiedAt: null,
    });
    repository.seedToken(accountId, token, new Date("2026-08-04T12:00:00.000Z"));
    const { app } = await testApp({ repository });
    const responses = await Promise.all([
      app.inject({ method: "POST", url: "/auth/verification/consume", payload: { token } }),
      app.inject({ method: "POST", url: "/auth/verification/consume", payload: { token } }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 400]);
    expect(responses.map((response) => response.json())).toEqual(expect.arrayContaining([
      { status: "verified" },
      { error: "verification_token_invalid" },
    ]));
    expect(repository.accounts[0]?.verifiedAt).toEqual(now);
    await app.close();
  });

  it("returns one safe invalid-token response for expired, unknown, malformed, and reused tokens", async () => {
    const repository = new VerificationRepository();
    const accountId = "01987056-0000-7000-8000-000000000511";
    repository.seedAccount({
      id: accountId,
      emailDisplay: "Player@example.com",
      emailNormalized: "player@example.com",
      verifiedAt: null,
    });
    repository.seedToken(accountId, "B".repeat(43), new Date("2026-08-03T11:59:59.999Z"));
    const { app } = await testApp({ repository });
    for (const token of ["B".repeat(43), "C".repeat(43), "not a valid token"]) {
      const response = await app.inject({
        method: "POST", url: "/auth/verification/consume", payload: { token },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "verification_token_invalid" });
      expect(response.body).not.toContain(token);
    }
    await app.close();
  });

  it("rejects schema/body violations and fails closed when consume protection is unavailable", async () => {
    const limiter = new Limiter();
    const { app } = await testApp({ limiter });
    const extra = await app.inject({
      method: "POST", url: "/auth/verification/consume", payload: { token: "D".repeat(43), accountId: "private" },
    });
    const oversized = await app.inject({
      method: "POST", url: "/auth/verification/consume", payload: { token: "private-" + "x".repeat(2_048) },
    });
    expect(extra.statusCode).toBe(400);
    expect(extra.json()).toEqual({ error: "request_invalid" });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: "request_too_large" });

    limiter.failure = new Error("private limiter failure");
    const unavailable = await app.inject({
      method: "POST", url: "/auth/verification/consume", payload: { token: "D".repeat(43) },
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ error: "protection_unavailable" });
    expect(unavailable.body).not.toContain("private limiter failure");
    await app.close();
  });
});
