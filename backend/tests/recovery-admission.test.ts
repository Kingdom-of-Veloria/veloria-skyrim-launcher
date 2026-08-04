import { describe, expect, it } from "vitest";
import type { AtomicRateLimitRule, AtomicRateLimitStore } from "../src/services/registration-rate-limit.js";
import { RedisRecoveryAdmissionController } from "../src/services/recovery-admission.js";

class RecordingStore implements AtomicRateLimitStore {
  calls: AtomicRateLimitRule[][] = [];
  result = true;
  failure?: Error;
  async consumeAtomically(rules: readonly AtomicRateLimitRule[]) {
    this.calls.push(structuredClone([...rules]));
    if (this.failure) throw this.failure;
    return this.result;
  }
}

describe("global password recovery admission", () => {
  it("uses one atomic process-wide Redis budget", async () => {
    const store = new RecordingStore();
    const admission = new RedisRecoveryAdmissionController(store, { limit: 200, windowSeconds: 60 });
    await expect(admission.admit()).resolves.toBe("allowed");
    expect(store.calls).toEqual([[{
      key: "account-rate:password_request:global", limit: 200, windowSeconds: 60,
    }]]);
    store.result = false;
    await expect(admission.admit()).resolves.toBe("limited");
  });

  it("fails closed without leaking Redis details", async () => {
    const store = new RecordingStore();
    store.failure = new Error("rediss://private-user:private-password@private-cache/recovery");
    const admission = new RedisRecoveryAdmissionController(store, { limit: 200, windowSeconds: 60 });
    const failure = await admission.admit().catch((error: unknown) => error);
    expect(failure).toEqual(new Error("recovery_admission_unavailable"));
    expect(JSON.stringify(failure)).not.toContain("private-password");
  });
});
