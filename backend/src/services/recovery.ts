import { createHmac } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import { normalizeCharacterName } from "../identity/normalize-character.js";
import { normalizeEmail } from "../identity/normalize-email.js";
import { encryptTransactionalMail } from "../mail/outbox.js";
import type { AccountRepository, NormalizedIdentity } from "../repositories/accounts.js";
import type { RecoveryRepository } from "../repositories/recovery.js";
import {
  emailChangeTokenDigest,
  passwordResetTokenDigest,
  pendingEmailDigest,
} from "../security/account-keys.js";
import type { BreachedPasswordClient } from "../security/breached-passwords.js";
import { checkBreachedPassword } from "../security/breached-passwords.js";
import { decryptPendingEmail, encryptPendingEmail } from "../security/pending-email.js";
import { encryptRecoveryIdentity } from "../security/recovery-identity.js";
import type { PasswordService } from "../security/passwords.js";
import type { RegistrationRateLimiter, RegistrationRateLimitRoute } from "./registration.js";
import type { RecoveryAdmissionController } from "./recovery-admission.js";
import { WebSessionError, type WebSessionService } from "./web-sessions.js";

const credentialPattern = /^[A-Za-z0-9_-]{43}$/u;
const emailChangeLifetimeMs = 30 * 60 * 1_000;
const emailChangeLink = "https://kingdomsofveloria.com/account/email/verify?token=";

export type RecoveryErrorCode =
  | "authentication_required"
  | "breach_check_unavailable"
  | "csrf_invalid"
  | "email_invalid"
  | "email_unavailable"
  | "password_breached"
  | "password_invalid"
  | "password_reset_invalid"
  | "protection_unavailable"
  | "rate_limited"
  | "recent_password_required"
  | "recovery_unavailable";

export class RecoveryError extends Error {
  constructor(readonly code: RecoveryErrorCode) {
    super(code);
    this.name = "RecoveryError";
  }
}

export interface RecoveryDependencies {
  readonly repository: RecoveryRepository;
  readonly accounts: AccountRepository;
  readonly webSessions: WebSessionService;
  readonly passwordService: PasswordService;
  readonly breachedPasswordClient: BreachedPasswordClient;
  readonly rateLimiter: RegistrationRateLimiter;
  readonly admission: RecoveryAdmissionController;
  readonly requestLifetimeSeconds: number;
  readonly queueCapacity: number;
  readonly resetDigestKey: Uint8Array;
  readonly emailChangeDigestKey: Uint8Array;
  readonly emailChangeEncryptionKey: Uint8Array;
  readonly recoveryRequestEncryptionKey: Uint8Array;
  readonly outboxEncryptionKey: Uint8Array;
  readonly rateLimitKey: Uint8Array;
  readonly clock: BridgeClock;
  readonly random: BridgeRandom;
}

function identity(value: string): NormalizedIdentity {
  if (value.includes("@")) {
    return { kind: "email", value: Buffer.from(normalizeEmail(value).normalized).toString("utf8") };
  }
  return {
    kind: "character_name",
    value: Buffer.from(normalizeCharacterName(value).normalized).toString("utf8"),
  };
}

export class RecoveryService {
  readonly #rateLimitKey: Buffer;

  constructor(private readonly dependencies: RecoveryDependencies) {
    for (const key of [dependencies.resetDigestKey, dependencies.emailChangeDigestKey,
      dependencies.emailChangeEncryptionKey, dependencies.recoveryRequestEncryptionKey,
      dependencies.outboxEncryptionKey, dependencies.rateLimitKey]) {
      if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error("recovery_dependencies_required");
    }
    if (!Number.isSafeInteger(dependencies.requestLifetimeSeconds)
      || dependencies.requestLifetimeSeconds < 60 || dependencies.requestLifetimeSeconds > 3_600
      || !Number.isSafeInteger(dependencies.queueCapacity)
      || dependencies.queueCapacity < 100 || dependencies.queueCapacity > 100_000) {
      throw new Error("recovery_dependencies_required");
    }
    this.#rateLimitKey = Buffer.from(dependencies.rateLimitKey);
  }

  async requestPassword(identityInput: string, source: string): Promise<void> {
    let normalized: NormalizedIdentity | undefined;
    try { normalized = identity(identityInput); } catch { /* generic */ }
    await this.enforceRate("password_request", source, normalized ? [normalized.value] : []);
    if (!normalized) return;
    const createdAt = this.dependencies.clock.now();
    try {
      const admission = await this.dependencies.admission.admit();
      if (admission !== "allowed") throw new RecoveryError("rate_limited");
      const result = await this.dependencies.repository.enqueuePasswordRecoveryRequest({
        id: this.dependencies.random.uuidV7(),
        ...encryptRecoveryIdentity(normalized, this.dependencies.recoveryRequestEncryptionKey,
          this.dependencies.random.bytes(12)),
        availableAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + this.dependencies.requestLifetimeSeconds * 1_000),
        createdAt,
      }, this.dependencies.queueCapacity);
      if (result !== "queued") throw new RecoveryError("recovery_unavailable");
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError("recovery_unavailable");
    }
  }

  async resetPassword(token: string, password: string, source: string): Promise<void> {
    await this.enforceRate("password_reset", source);
    if (!credentialPattern.test(token)) throw new RecoveryError("password_reset_invalid");
    try { this.dependencies.passwordService.validate(password); }
    catch { throw new RecoveryError("password_invalid"); }
    let breach: "safe" | "breached";
    try { breach = await checkBreachedPassword(password, this.dependencies.breachedPasswordClient); }
    catch { throw new RecoveryError("breach_check_unavailable"); }
    if (breach === "breached") throw new RecoveryError("password_breached");
    let hash: string;
    try { hash = await this.dependencies.passwordService.hash(password); }
    catch { throw new RecoveryError("recovery_unavailable"); }
    const digest = passwordResetTokenDigest(token, this.dependencies.resetDigestKey);
    const now = this.dependencies.clock.now();
    try {
      const consumed = await this.dependencies.repository.consumePasswordReset(digest, hash, now, {
        id: this.dependencies.random.uuidV7(),
        correlationId: this.dependencies.random.uuidV7(),
        sourceHash: this.sourceHash(source),
      });
      if (!consumed) throw new RecoveryError("password_reset_invalid");
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError("recovery_unavailable");
    } finally {
      digest.fill(0);
    }
  }

  async requestEmailChange(input: {
    sessionToken: string;
    csrfToken: string;
    email: string;
    password: string;
    source: string;
  }): Promise<void> {
    const session = await this.authorize(input.sessionToken, input.csrfToken);
    await this.enforceRate("email_change_request", input.source, [session.accountId]);
    let email: ReturnType<typeof normalizeEmail>;
    try { email = normalizeEmail(input.email); }
    catch { throw new RecoveryError("email_invalid"); }
    const normalized = Buffer.from(email.normalized).toString("utf8");
    let current;
    try {
      current = await this.dependencies.accounts.findForLogin({
        kind: "email",
        value: Buffer.from(normalizeEmail(session.account.emailDisplay).normalized).toString("utf8"),
      });
      const confirmed = current?.id === session.accountId
        && await this.dependencies.passwordService.verify(current.passwordHash, input.password);
      if (!confirmed) throw new RecoveryError("recent_password_required");
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError("recovery_unavailable");
    }
    const createdAt = this.dependencies.clock.now();
    const tokenBytes = Buffer.from(this.dependencies.random.bytes(32));
    const token = tokenBytes.toString("base64url");
    tokenBytes.fill(0);
    const digest = emailChangeTokenDigest(token, this.dependencies.emailChangeDigestKey);
    const id = this.dependencies.random.uuidV7();
    try {
      const result = await this.dependencies.repository.issueEmailChange({
        id,
        accountId: session.accountId,
        expectedAuthVersion: session.account.authVersion,
        sessionToken: input.sessionToken,
        normalizedEmail: normalized,
        emailDigest: pendingEmailDigest(normalized, this.dependencies.emailChangeDigestKey),
        encryptedEmail: encryptPendingEmail({ display: email.display, normalized },
          this.dependencies.emailChangeEncryptionKey, this.dependencies.random.bytes(12)),
        tokenDigest: digest,
        expiresAt: new Date(createdAt.getTime() + emailChangeLifetimeMs),
        createdAt,
        outbox: {
          id,
          kind: "email_change",
          accountId: session.accountId,
          dedupeKey: this.outboxDedupe("email_change", digest),
          ...encryptTransactionalMail("email_change", {
            to: email.display,
            link: `${emailChangeLink}${token}`,
            idempotencyKey: id,
          }, this.dependencies.outboxEncryptionKey, this.dependencies.random.bytes(12)),
          availableAt: createdAt,
          createdAt,
        },
      });
      if (result === "email_unavailable") throw new RecoveryError("email_unavailable");
      if (result !== "queued") throw new RecoveryError("authentication_required");
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError("recovery_unavailable");
    } finally {
      digest.fill(0);
    }
  }

  async verifyEmailChange(input: {
    sessionToken: string;
    csrfToken: string;
    token: string;
    source: string;
  }): Promise<void> {
    const session = await this.authorize(input.sessionToken, input.csrfToken);
    await this.enforceRate("email_change_verify", input.source, [session.accountId]);
    if (!credentialPattern.test(input.token)) throw new RecoveryError("email_unavailable");
    const digest = emailChangeTokenDigest(input.token, this.dependencies.emailChangeDigestKey);
    try {
      const pending = await this.dependencies.repository.findPendingEmailChange(digest, this.dependencies.clock.now());
      if (!pending || pending.accountId !== session.accountId) throw new RecoveryError("email_unavailable");
      const email = decryptPendingEmail(pending, this.dependencies.emailChangeEncryptionKey);
      const now = this.dependencies.clock.now();
      const result = await this.dependencies.repository.consumeEmailChange(
        session.accountId, input.sessionToken, digest, email.display, email.normalized, now, {
          id: this.dependencies.random.uuidV7(), correlationId: this.dependencies.random.uuidV7(),
          sourceHash: this.sourceHash(input.source),
        },
      );
      if (result !== "changed") throw new RecoveryError("email_unavailable");
    } catch (error) {
      if (error instanceof RecoveryError) throw error;
      throw new RecoveryError("recovery_unavailable");
    } finally {
      digest.fill(0);
    }
  }

  private async authorize(sessionToken: string, csrfToken: string) {
    try { return await this.dependencies.webSessions.authorizeMutation(sessionToken, csrfToken); }
    catch (error) {
      if (error instanceof WebSessionError && error.code === "csrf_invalid") throw new RecoveryError("csrf_invalid");
      if (error instanceof WebSessionError && error.code === "authentication_required") {
        throw new RecoveryError("authentication_required");
      }
      throw new RecoveryError("recovery_unavailable");
    }
  }

  private sourceHash(source: string): Buffer {
    return createHmac("sha256", this.#rateLimitKey).update("audit-source\0", "utf8").update(source).digest();
  }

  private outboxDedupe(kind: string, digest: Uint8Array): Buffer {
    return createHmac("sha256", this.dependencies.outboxEncryptionKey)
      .update("veloria:email-outbox-dedupe:v1\0", "utf8").update(kind).update("\0").update(digest).digest();
  }

  private bucket(kind: "source" | "identity", value: string): string {
    return createHmac("sha256", this.#rateLimitKey).update(kind).update("\0").update(value).digest("hex");
  }

  private async rateAllowed(route: RegistrationRateLimitRoute, source: string, identities: readonly string[] = []) {
    try {
      return await this.dependencies.rateLimiter.consume({
        route,
        sourceBucket: this.bucket("source", source),
        identityBuckets: identities.map((value) => this.bucket("identity", value)),
      }) === "allowed";
    } catch { throw new RecoveryError("protection_unavailable"); }
  }

  private async enforceRate(route: RegistrationRateLimitRoute, source: string, identities: readonly string[] = []) {
    if (!await this.rateAllowed(route, source, identities)) throw new RecoveryError("rate_limited");
  }
}
