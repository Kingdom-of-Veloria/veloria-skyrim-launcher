import type { AtomicRateLimitStore } from "./registration-rate-limit.js";

export interface RecoveryAdmissionController {
  admit(): Promise<"allowed" | "limited">;
}

export class RedisRecoveryAdmissionController implements RecoveryAdmissionController {
  constructor(
    private readonly store: AtomicRateLimitStore,
    private readonly policy: { readonly limit: number; readonly windowSeconds: number },
  ) {
    if (!Number.isSafeInteger(policy.limit) || policy.limit < 10 || policy.limit > 10_000
      || !Number.isSafeInteger(policy.windowSeconds)
      || policy.windowSeconds < 10 || policy.windowSeconds > 300) {
      throw new Error("recovery_admission_configuration_invalid");
    }
  }

  async admit(): Promise<"allowed" | "limited"> {
    try {
      return await this.store.consumeAtomically([{
        key: "account-rate:password_request:global",
        limit: this.policy.limit,
        windowSeconds: this.policy.windowSeconds,
      }]) ? "allowed" : "limited";
    } catch {
      throw new Error("recovery_admission_unavailable");
    }
  }
}
