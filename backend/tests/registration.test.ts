import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { Mailer, VerificationMail } from "../src/mail/mailer.js";
import { decryptVerificationMail } from "../src/mail/outbox.js";
import { deriveAccountSecurityKeys, verificationTokenDigest } from "../src/security/account-keys.js";
import type { EmailOutboxRepository, ClaimedEmailOutbox } from "../src/repositories/email-outbox.js";
import type {
  PendingRegistration,
  RegistrationRepository,
  VerificationIssue,
} from "../src/repositories/registration.js";
import type { RegistrationRateLimitInput, RegistrationRateLimiter } from "../src/services/registration.js";
import { validatePassword, type PasswordService } from "../src/security/passwords.js";
import type {
  BreachedPasswordClient,
  BreachedPasswordRequest,
  BreachedPasswordResponse,
} from "../src/security/breached-passwords.js";

const validPassword = "correct horse citadel 47";
const now = new Date("2026-08-03T12:00:00.000Z");
const keys = deriveAccountSecurityKeys("synthetic-token-pepper-that-is-at-least-thirty-two-bytes");

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

async function* body(value: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(value, "utf8");
}

function safeBreachClient(): BreachedPasswordClient {
  return {
    endpoint: "https://breaches.example.test/range",
    request: async (request: BreachedPasswordRequest): Promise<BreachedPasswordResponse> => ({
      statusCode: 200,
      contentType: "text/plain",
      url: request.url,
      body: body(`${"A".repeat(35)}:0\n`),
    }),
  };
}

const passwordService: PasswordService = Object.freeze({
  validate: validatePassword,
  hash: async (password) => `$argon2id$synthetic-${Buffer.byteLength(password, "utf8")}`,
  verify: async () => false,
  needsRehash: () => false,
});

class MemoryRegistrationRepository implements RegistrationRepository {
  readonly accounts: PendingRegistration[] = [];
  readonly verifications: Array<VerificationIssue & { accountId: string }> = [];

  async createPending(input: PendingRegistration): Promise<void> {
    if (this.accounts.some((account) =>
      account.emailNormalized === input.emailNormalized ||
      account.characterNameNormalized === input.characterNameNormalized)) {
      const conflict = new Error("repository_conflict") as Error & { code: string };
      conflict.code = "repository_conflict";
      throw conflict;
    }
    this.accounts.push(structuredClone(input));
    this.verifications.push({
      id: input.verificationId,
      accountId: input.accountId,
      tokenDigest: Buffer.from(input.tokenDigest),
      expiresAt: input.verificationExpiresAt,
      createdAt: input.createdAt,
    });
  }

  async replaceForUnverifiedEmail(): Promise<"ineligible"> {
    return "ineligible";
  }

  async consume(): Promise<boolean> {
    return false;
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

class MemoryRateLimiter implements RegistrationRateLimiter {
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
  repository?: MemoryRegistrationRepository;
  mailer?: MemoryMailer;
  limiter?: MemoryRateLimiter;
  breachClient?: BreachedPasswordClient;
} = {}) {
  const repository = overrides.repository ?? new MemoryRegistrationRepository();
  const mailer = overrides.mailer ?? new MemoryMailer();
  const rateLimiter = overrides.limiter ?? new MemoryRateLimiter();
  const app = await buildApp({
    mode: "test",
    passwordService,
    dependencies: { clock: { now: () => now } },
    accountApi: {
      repository,
      outboxRepository: new MemoryOutboxRepository(),
      mailer,
      breachedPasswordClient: overrides.breachClient ?? safeBreachClient(),
      rateLimiter,
      tokenDigestKey: keys.verificationDigestKey,
      outboxEncryptionKey: keys.outboxEncryptionKey,
      rateLimitKey: keys.rateLimitKey,
      termsVersion: "seven-edicts-v1",
    },
  });
  return { app, repository, mailer, rateLimiter };
}

function validPayload() {
  return {
    email: " Player@Example.com ",
    characterName: "  Elara   Snow  ",
    password: validPassword,
    termsVersion: "seven-edicts-v1",
  };
}

describe("POST /auth/register", () => {
  it("accepts a valid registration, stores normalized identities and a digest, and mails only the fixed link", async () => {
    const { app, repository, mailer, rateLimiter } = await testApp();
    const response = await app.inject({ method: "POST", url: "/auth/register", payload: validPayload() });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "verification_required" });
    expect(repository.accounts).toHaveLength(1);
    expect(repository.accounts[0]).toMatchObject({
      emailDisplay: "Player@example.com",
      emailNormalized: "player@example.com",
      characterNameDisplay: "Elara Snow",
      characterNameNormalized: "elara snow",
      passwordHash: `$argon2id$synthetic-${Buffer.byteLength(validPassword)}`,
      termsVersion: "seven-edicts-v1",
      termsAcceptedAt: now,
      createdAt: now,
    });
    expect(repository.verifications).toHaveLength(1);
    // The HTTP contract only observes the queued verification; the real repository
    // integration test verifies account, wallet, verification, and outbox atomicity.
    expect(repository.verifications[0]?.tokenDigest).toHaveLength(32);
    expect(mailer.sent).toHaveLength(0);
    const queuedMail = decryptVerificationMail(repository.accounts[0]!.outbox, keys.outboxEncryptionKey);
    expect(queuedMail.to).toBe("Player@example.com");
    expect(queuedMail.link).toMatch(
      /^https:\/\/kingdomsofveloria\.com\/account\/verify\?token=[A-Za-z0-9_-]{43}$/,
    );
    const token = new URL(queuedMail.link).searchParams.get("token")!;
    expect(repository.verifications[0]?.tokenDigest).toEqual(verificationTokenDigest(token, keys.verificationDigestKey));
    expect(repository.verifications[0]?.tokenDigest).not.toEqual(digest(token));
    expect(JSON.stringify({ response: response.json(), mail: mailer.sent, stored: repository.accounts }))
      .not.toContain(validPassword);
    expect(rateLimiter.inputs).toEqual([expect.objectContaining({ route: "register" })]);
    expect(rateLimiter.inputs[0]?.sourceBucket).toMatch(/^[0-9a-f]{64}$/);
    expect(rateLimiter.inputs[0]?.identityBuckets).toHaveLength(2);
    expect(rateLimiter.inputs[0]?.identityBuckets).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
    expect(JSON.stringify(rateLimiter.inputs)).not.toContain("127.0.0.1");
    expect(JSON.stringify(rateLimiter.inputs)).not.toContain("player@example.com");
    await app.close();
  });

  it.each([
    [{ ...validPayload(), termsVersion: "seven-edicts-v0" }, "terms_version_invalid"],
    [{ ...validPayload(), email: "not-an-email" }, "email_invalid"],
    [{ ...validPayload(), characterName: "Admin" }, "character_name_invalid"],
    [{ ...validPayload(), password: "short" }, "password_invalid"],
  ])("returns the stable field error for invalid registration input", async (payload, code) => {
    const { app, repository, mailer } = await testApp();
    const response = await app.inject({ method: "POST", url: "/auth/register", payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: code });
    expect(repository.accounts).toHaveLength(0);
    expect(mailer.sent).toHaveLength(0);
    await app.close();
  });

  it("rejects extra fields, non-JSON content, and oversized bodies before business processing", async () => {
    const { app, repository, mailer } = await testApp();
    const extra = await app.inject({
      method: "POST", url: "/auth/register", payload: { ...validPayload(), role: "owner" },
    });
    const nonJson = await app.inject({
      method: "POST",
      url: "/auth/register",
      headers: { "content-type": "text/plain" },
      payload: JSON.stringify(validPayload()),
    });
    const oversizedSecret = `private-${"x".repeat(4_096)}`;
    const oversized = await app.inject({
      method: "POST", url: "/auth/register", payload: { ...validPayload(), password: oversizedSecret },
    });

    expect(extra.statusCode).toBe(400);
    expect(extra.json()).toEqual({ error: "request_invalid" });
    expect(nonJson.statusCode).toBe(415);
    expect(nonJson.json()).toEqual({ error: "unsupported_media_type" });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: "request_too_large" });
    expect(oversized.body).not.toContain(oversizedSecret);
    expect(repository.accounts).toHaveLength(0);
    expect(mailer.sent).toHaveLength(0);
    await app.close();
  });

  it("returns one non-enumerating conflict for either normalized identity collision", async () => {
    const repository = new MemoryRegistrationRepository();
    const first = await testApp({ repository });
    await first.app.inject({ method: "POST", url: "/auth/register", payload: validPayload() });
    await first.app.close();

    for (const payload of [
      { ...validPayload(), email: "PLAYER@example.com", characterName: "Another Hero" },
      { ...validPayload(), email: "another@example.com", characterName: "elara snow" },
    ]) {
      const { app } = await testApp({ repository });
      const response = await app.inject({ method: "POST", url: "/auth/register", payload });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "identity_unavailable" });
      await app.close();
    }
  });

  it("fails closed when breach screening is unavailable or the password is breached", async () => {
    const unavailableClient: BreachedPasswordClient = {
      endpoint: "https://breaches.example.test/range",
      request: async () => { throw new Error(`private breach detail ${validPassword}`); },
    };
    const unavailable = await testApp({ breachClient: unavailableClient });
    const unavailableResponse = await unavailable.app.inject({
      method: "POST", url: "/auth/register", payload: validPayload(),
    });
    expect(unavailableResponse.statusCode).toBe(503);
    expect(unavailableResponse.json()).toEqual({ error: "breach_check_unavailable" });
    expect(unavailableResponse.body).not.toContain(validPassword);
    expect(unavailable.repository.accounts).toHaveLength(0);
    await unavailable.app.close();

    const sha1 = createHash("sha1").update(validPassword, "utf8").digest("hex").toUpperCase();
    const breachedClient: BreachedPasswordClient = {
      endpoint: "https://breaches.example.test/range",
      request: async (request) => ({
        statusCode: 200,
        contentType: "text/plain",
        url: request.url,
        body: body(`${sha1.slice(5)}:12\n`),
      }),
    };
    const breached = await testApp({ breachClient: breachedClient });
    const breachedResponse = await breached.app.inject({
      method: "POST", url: "/auth/register", payload: validPayload(),
    });
    expect(breachedResponse.statusCode).toBe(400);
    expect(breachedResponse.json()).toEqual({ error: "password_breached" });
    expect(breached.repository.accounts).toHaveLength(0);
    await breached.app.close();
  });

  it("accepts after durable enqueue without contacting SMTP in the request transaction", async () => {
    const mailer = new MemoryMailer();
    mailer.failure = new Error(`private smtp detail ${validPassword}`);
    const { app, repository } = await testApp({ mailer });
    const response = await app.inject({ method: "POST", url: "/auth/register", payload: validPayload() });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ status: "verification_required" });
    expect(response.body).not.toContain(validPassword);
    expect(repository.accounts).toHaveLength(1);
    expect(repository.verifications).toHaveLength(1);
    expect(mailer.sent).toHaveLength(0);
    await app.close();
  });

  it("returns a bounded rate-limit response and fails closed when protection is unavailable", async () => {
    const limited = new MemoryRateLimiter();
    limited.result = "limited";
    const limitedApp = await testApp({ limiter: limited });
    const limitedResponse = await limitedApp.app.inject({
      method: "POST", url: "/auth/register", payload: validPayload(),
    });
    expect(limitedResponse.statusCode).toBe(429);
    expect(limitedResponse.json()).toEqual({ error: "rate_limited" });
    expect(limitedApp.repository.accounts).toHaveLength(0);
    await limitedApp.app.close();

    const unavailable = new MemoryRateLimiter();
    unavailable.failure = new Error("private limiter detail");
    const unavailableApp = await testApp({ limiter: unavailable });
    const unavailableResponse = await unavailableApp.app.inject({
      method: "POST", url: "/auth/register", payload: validPayload(),
    });
    expect(unavailableResponse.statusCode).toBe(503);
    expect(unavailableResponse.json()).toEqual({ error: "protection_unavailable" });
    expect(unavailableApp.repository.accounts).toHaveLength(0);
    await unavailableApp.app.close();
  });

  it("keeps email and character buckets independent so varying either identity cannot evade its limit", async () => {
    const { app, rateLimiter } = await testApp();
    await app.inject({ method: "POST", url: "/auth/register", payload: validPayload() });
    await app.inject({
      method: "POST", url: "/auth/register",
      payload: { ...validPayload(), characterName: "Another Hero" },
    });
    await app.inject({
      method: "POST", url: "/auth/register",
      payload: { ...validPayload(), email: "another@example.com" },
    });

    const [first, sameEmail, sameCharacter] = rateLimiter.inputs.map((input) => input.identityBuckets!);
    expect(first).toHaveLength(2);
    expect(sameEmail?.[0]).toBe(first?.[0]);
    expect(sameEmail?.[1]).not.toBe(first?.[1]);
    expect(sameCharacter?.[0]).not.toBe(first?.[0]);
    expect(sameCharacter?.[1]).toBe(first?.[1]);
    await app.close();
  });
});
