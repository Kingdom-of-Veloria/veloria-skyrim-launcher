import { createHmac } from "node:crypto";
import type { BridgeClock, BridgeRandom } from "../bridge/types.js";
import { normalizeCharacterName } from "../identity/normalize-character.js";
import { normalizeEmail } from "../identity/normalize-email.js";
import { encryptVerificationMail } from "../mail/outbox.js";
import type { RegistrationRepository, VerificationIssue } from "../repositories/registration.js";
import type { BreachedPasswordClient } from "../security/breached-passwords.js";
import { checkBreachedPassword } from "../security/breached-passwords.js";
import { verificationTokenDigest } from "../security/account-keys.js";
import type { PasswordService } from "../security/passwords.js";

const verificationLifetimeMs = 24 * 60 * 60 * 1_000;
const verificationLinkPrefix = "https://kingdomsofveloria.com/account/verify?token=";
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export type RegistrationRateLimitRoute =
  | "register"
  | "verification_resend"
  | "verification_consume"
  | "password_request"
  | "password_reset"
  | "email_change_request"
  | "email_change_verify";

export interface RegistrationRateLimitInput {
  readonly route: RegistrationRateLimitRoute;
  readonly sourceBucket: string;
  readonly identityBuckets?: readonly string[];
}

export interface RegistrationRateLimiter {
  consume(input: RegistrationRateLimitInput): Promise<"allowed" | "limited">;
}

export type AccountOperationErrorCode =
  | "breach_check_unavailable"
  | "character_name_invalid"
  | "email_invalid"
  | "identity_unavailable"
  | "password_breached"
  | "password_invalid"
  | "protection_unavailable"
  | "rate_limited"
  | "registration_unavailable"
  | "terms_version_invalid"
  | "verification_token_invalid"
  | "verification_unavailable";

export class AccountOperationError extends Error {
  constructor(readonly code: AccountOperationErrorCode) {
    super(code);
    this.name = "AccountOperationError";
  }
}

export interface RegisterAccountInput {
  readonly email: string;
  readonly characterName: string;
  readonly password: string;
  readonly termsVersion: string;
  readonly source: string;
}

interface RegistrationServiceDependencies {
  readonly repository: RegistrationRepository;
  readonly passwordService: PasswordService;
  readonly breachedPasswordClient: BreachedPasswordClient;
  readonly rateLimiter: RegistrationRateLimiter;
  readonly tokenDigestKey: Uint8Array;
  readonly outboxEncryptionKey: Uint8Array;
  readonly rateLimitKey: Uint8Array;
  readonly termsVersion: string;
  readonly clock: BridgeClock;
  readonly random: BridgeRandom;
}

function utf8(value: Uint8Array): string {
  return Buffer.from(value).toString("utf8");
}

function repositoryCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

export class RegistrationService {
  readonly #rateLimitKey: Buffer;

  constructor(private readonly dependencies: RegistrationServiceDependencies) {
    if (dependencies.tokenDigestKey.byteLength !== 32
      || dependencies.outboxEncryptionKey.byteLength !== 32
      || dependencies.rateLimitKey.byteLength !== 32) throw new Error("account_dependencies_required");
    this.#rateLimitKey = Buffer.from(dependencies.rateLimitKey);
    if (!dependencies.termsVersion || dependencies.termsVersion.length > 64) {
      throw new Error("account_dependencies_required");
    }
  }

  async register(input: RegisterAccountInput): Promise<void> {
    if (input.termsVersion !== this.dependencies.termsVersion) {
      throw new AccountOperationError("terms_version_invalid");
    }

    let email: ReturnType<typeof normalizeEmail>;
    let character: ReturnType<typeof normalizeCharacterName>;
    try {
      email = normalizeEmail(input.email);
    } catch {
      throw new AccountOperationError("email_invalid");
    }
    try {
      character = normalizeCharacterName(input.characterName);
    } catch {
      throw new AccountOperationError("character_name_invalid");
    }
    try {
      this.dependencies.passwordService.validate(input.password);
    } catch {
      throw new AccountOperationError("password_invalid");
    }

    await this.enforceRateLimit("register", input.source, [
      utf8(email.normalized),
      utf8(character.normalized),
    ]);

    let breachResult: "safe" | "breached";
    try {
      breachResult = await checkBreachedPassword(input.password, this.dependencies.breachedPasswordClient);
    } catch {
      throw new AccountOperationError("breach_check_unavailable");
    }
    if (breachResult === "breached") throw new AccountOperationError("password_breached");

    let passwordHash: string;
    try {
      passwordHash = await this.dependencies.passwordService.hash(input.password);
    } catch {
      throw new AccountOperationError("registration_unavailable");
    }

    const createdAt = this.dependencies.clock.now();
    const accountId = this.dependencies.random.uuidV7();
    const verificationId = this.dependencies.random.uuidV7();
    const tokenBytes = Buffer.from(this.dependencies.random.bytes(32));
    if (tokenBytes.byteLength !== 32) throw new AccountOperationError("registration_unavailable");
    const token = tokenBytes.toString("base64url");
    tokenBytes.fill(0);
    const tokenDigest = verificationTokenDigest(token, this.dependencies.tokenDigestKey);
    const nonce = Buffer.from(this.dependencies.random.bytes(12));
    if (nonce.byteLength !== 12) throw new AccountOperationError("registration_unavailable");
    const outbox = {
      id: verificationId,
      dedupeKey: createHmac("sha256", this.dependencies.outboxEncryptionKey)
        .update("veloria:email-outbox-dedupe:v1\0", "utf8").update(tokenDigest).digest(),
      ...encryptVerificationMail({
        to: email.display,
        link: `${verificationLinkPrefix}${token}`,
        idempotencyKey: verificationId,
      }, this.dependencies.outboxEncryptionKey, nonce),
      availableAt: createdAt,
      createdAt,
    };

    try {
      await this.dependencies.repository.createPending({
        accountId,
        emailDisplay: email.display,
        emailNormalized: utf8(email.normalized),
        characterNameDisplay: character.display,
        characterNameNormalized: utf8(character.normalized),
        passwordHash,
        termsVersion: this.dependencies.termsVersion,
        termsAcceptedAt: createdAt,
        verificationId,
        tokenDigest,
        verificationExpiresAt: new Date(createdAt.getTime() + verificationLifetimeMs),
        createdAt,
        outbox,
      });
    } catch (error) {
      if (repositoryCode(error) === "repository_conflict") {
        throw new AccountOperationError("identity_unavailable");
      }
      throw new AccountOperationError("registration_unavailable");
    } finally {
      tokenDigest.fill(0);
    }
  }

  async resend(emailInput: string, source: string): Promise<void> {
    let email: ReturnType<typeof normalizeEmail> | undefined;
    try {
      email = normalizeEmail(emailInput);
    } catch {
      // Invalid and unknown identities intentionally share the generic response.
    }

    const allowed = await this.checkRateLimit(
      "verification_resend",
      source,
      email ? [utf8(email.normalized)] : [],
    );
    if (!allowed || !email) return;

    const issuedAt = this.dependencies.clock.now();
    const tokenBytes = Buffer.from(this.dependencies.random.bytes(32));
    if (tokenBytes.byteLength !== 32) return;
    const token = tokenBytes.toString("base64url");
    tokenBytes.fill(0);
    const tokenDigest = verificationTokenDigest(token, this.dependencies.tokenDigestKey);
    const verificationId = this.dependencies.random.uuidV7();
    const nonce = Buffer.from(this.dependencies.random.bytes(12));
    if (nonce.byteLength !== 12) return;
    try {
      await this.dependencies.repository.replaceForUnverifiedEmail(
        utf8(email.normalized),
        (emailDisplay): VerificationIssue => ({
          id: verificationId,
          tokenDigest,
          expiresAt: new Date(issuedAt.getTime() + verificationLifetimeMs),
          createdAt: issuedAt,
          outbox: {
            id: verificationId,
            dedupeKey: createHmac("sha256", this.dependencies.outboxEncryptionKey)
              .update("veloria:email-outbox-dedupe:v1\0", "utf8").update(tokenDigest).digest(),
            ...encryptVerificationMail({
              to: emailDisplay,
              link: `${verificationLinkPrefix}${token}`,
              idempotencyKey: verificationId,
            }, this.dependencies.outboxEncryptionKey, nonce),
            availableAt: issuedAt,
            createdAt: issuedAt,
          },
        }),
      );
    } catch {
      // Mail, repository, missing, and ineligible states are deliberately generic.
    } finally {
      tokenDigest.fill(0);
    }
  }

  async consume(token: string, source: string): Promise<void> {
    await this.enforceRateLimit("verification_consume", source);
    if (typeof token !== "string" || !tokenPattern.test(token)) {
      throw new AccountOperationError("verification_token_invalid");
    }
    const tokenDigest = verificationTokenDigest(token, this.dependencies.tokenDigestKey);
    try {
      const consumed = await this.dependencies.repository.consume(tokenDigest, this.dependencies.clock.now());
      if (!consumed) throw new AccountOperationError("verification_token_invalid");
    } catch (error) {
      if (error instanceof AccountOperationError) throw error;
      throw new AccountOperationError("verification_unavailable");
    } finally {
      tokenDigest.fill(0);
    }
  }

  private bucket(kind: "source" | "identity", value: string): string {
    return createHmac("sha256", this.#rateLimitKey)
      .update(kind, "ascii")
      .update("\0", "ascii")
      .update(value, "utf8")
      .digest("hex");
  }

  private async checkRateLimit(
    route: RegistrationRateLimitRoute,
    source: string,
    identities: readonly string[] = [],
  ): Promise<boolean> {
    try {
      const result = await this.dependencies.rateLimiter.consume({
        route,
        sourceBucket: this.bucket("source", source),
        identityBuckets: identities.map((identity) => this.bucket("identity", identity)),
      });
      return result === "allowed";
    } catch {
      throw new AccountOperationError("protection_unavailable");
    }
  }

  private async enforceRateLimit(
    route: RegistrationRateLimitRoute,
    source: string,
    identities: readonly string[] = [],
  ): Promise<void> {
    if (!await this.checkRateLimit(route, source, identities)) {
      throw new AccountOperationError("rate_limited");
    }
  }
}
