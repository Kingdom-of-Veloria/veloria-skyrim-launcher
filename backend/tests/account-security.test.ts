import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deriveAccountSecurityKeys,
  emailChangeTokenDigest,
  passwordResetTokenDigest,
  verificationTokenDigest,
} from "../src/security/account-keys.js";
import {
  RedisRegistrationRateLimiter,
  type AtomicRateLimitStore,
  type AtomicRateLimitRule,
} from "../src/services/registration-rate-limit.js";

describe("account security keys", () => {
  it("derives independent fixed-length domain keys from the startup token pepper", () => {
    const keys = deriveAccountSecurityKeys("synthetic-token-pepper-that-is-at-least-thirty-two-bytes");

    expect(keys.verificationDigestKey).toHaveLength(32);
    expect(keys.passwordResetDigestKey).toHaveLength(32);
    expect(keys.emailChangeDigestKey).toHaveLength(32);
    expect(keys.emailChangeEncryptionKey).toHaveLength(32);
    expect(keys.recoveryRequestEncryptionKey).toHaveLength(32);
    expect(keys.outboxEncryptionKey).toHaveLength(32);
    expect(keys.rateLimitKey).toHaveLength(32);
    expect(keys.webSessionCsrfKey).toHaveLength(32);
    expect(keys.launcherAccessDigestKey).toHaveLength(32);
    expect(keys.launcherRefreshDigestKey).toHaveLength(32);
    expect(keys.gameTicketDigestKey).toHaveLength(32);
    expect(keys.auditSourceDigestKey).toHaveLength(32);
    expect(new Set([
      keys.verificationDigestKey.toString("hex"),
      keys.passwordResetDigestKey.toString("hex"),
      keys.emailChangeDigestKey.toString("hex"),
      keys.emailChangeEncryptionKey.toString("hex"),
      keys.recoveryRequestEncryptionKey.toString("hex"),
      keys.outboxEncryptionKey.toString("hex"),
      keys.rateLimitKey.toString("hex"),
      keys.webSessionCsrfKey.toString("hex"),
      keys.launcherAccessDigestKey.toString("hex"),
      keys.launcherRefreshDigestKey.toString("hex"),
      keys.gameTicketDigestKey.toString("hex"),
      keys.auditSourceDigestKey.toString("hex"),
    ])).toHaveProperty("size", 12);
  });

  it("separates password-reset and email-change token domains", () => {
    const token = "A".repeat(43);
    const keys = deriveAccountSecurityKeys("synthetic-token-pepper-that-is-at-least-thirty-two-bytes");
    const reset = passwordResetTokenDigest(token, keys.passwordResetDigestKey);
    const email = emailChangeTokenDigest(token, keys.emailChangeDigestKey);
    expect(reset).not.toEqual(email);
    expect(reset).not.toEqual(createHash("sha256").update(token).digest());
  });

  it("uses domain-separated keyed HMAC rather than raw SHA-256 for verification tokens", () => {
    const token = "A".repeat(43);
    const key = deriveAccountSecurityKeys(
      "synthetic-token-pepper-that-is-at-least-thirty-two-bytes",
    ).verificationDigestKey;
    const keyed = verificationTokenDigest(token, key);
    const raw = createHash("sha256").update(token, "utf8").digest();

    expect(keyed).toHaveLength(32);
    expect(keyed).not.toEqual(raw);
    expect(keyed).toEqual(verificationTokenDigest(token, key));
    expect(keyed).not.toEqual(verificationTokenDigest("B".repeat(43), key));
  });

  it.each(["short", "x".repeat(257)])("rejects an unsafe token pepper without echoing it", (pepper) => {
    const failure = (() => {
      try {
        deriveAccountSecurityKeys(pepper);
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(failure).toEqual(new Error("account_key_configuration_invalid"));
    expect(JSON.stringify(failure)).not.toContain(pepper);
  });
});

class RecordingAtomicStore implements AtomicRateLimitStore {
  readonly calls: AtomicRateLimitRule[][] = [];
  result = true;
  failure?: Error;

  async consumeAtomically(rules: readonly AtomicRateLimitRule[]): Promise<boolean> {
    this.calls.push(structuredClone([...rules]));
    if (this.failure) throw this.failure;
    return this.result;
  }
}

describe("durable registration rate limiting", () => {
  it("checks source, email, and character buckets in one atomic Redis operation", async () => {
    const store = new RecordingAtomicStore();
    const limiter = new RedisRegistrationRateLimiter(store);
    const result = await limiter.consume({
      route: "register",
      sourceBucket: "a".repeat(64),
      identityBuckets: ["b".repeat(64), "c".repeat(64)],
    });

    expect(result).toBe("allowed");
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]).toHaveLength(3);
    expect(store.calls[0]?.map((rule) => rule.key)).toEqual([
      `account-rate:register:source:${"a".repeat(64)}`,
      `account-rate:register:identity:${"b".repeat(64)}`,
      `account-rate:register:identity:${"c".repeat(64)}`,
    ]);
  });

  it("fails closed when the atomic Redis operation is unavailable", async () => {
    const store = new RecordingAtomicStore();
    store.failure = new Error("private redis endpoint detail");
    const limiter = new RedisRegistrationRateLimiter(store);

    const failure = await limiter.consume({
      route: "register",
      sourceBucket: "a".repeat(64),
      identityBuckets: ["b".repeat(64), "c".repeat(64)],
    }).catch((error: unknown) => error);
    expect(failure).toEqual(new Error("rate_limit_unavailable"));
    expect(JSON.stringify(failure)).not.toContain("private redis endpoint detail");
  });
});
