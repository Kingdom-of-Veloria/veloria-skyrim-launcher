import type {
  RegistrationRateLimiter,
  RegistrationRateLimitInput,
} from "./registration.js";

export interface AtomicRateLimitRule {
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

export interface AtomicRateLimitStore {
  consumeAtomically(rules: readonly AtomicRateLimitRule[]): Promise<boolean>;
}

const bucketPattern = /^[a-f0-9]{64}$/;
const policies = {
  register: { source: 5, identity: 3, windowSeconds: 60 },
  verification_resend: { source: 8, identity: 3, windowSeconds: 60 },
  verification_consume: { source: 12, identity: 6, windowSeconds: 60 },
  password_request: { source: 8, identity: 3, windowSeconds: 60 },
  password_reset: { source: 12, identity: 6, windowSeconds: 60 },
  email_change_request: { source: 6, identity: 4, windowSeconds: 60 },
  email_change_verify: { source: 12, identity: 6, windowSeconds: 60 },
} as const;

export class RedisRegistrationRateLimiter implements RegistrationRateLimiter {
  constructor(private readonly store: AtomicRateLimitStore) {}

  async consume(input: RegistrationRateLimitInput): Promise<"allowed" | "limited"> {
    const policy = policies[input.route];
    const identities = input.identityBuckets ?? [];
    if (!bucketPattern.test(input.sourceBucket)
      || identities.some((bucket) => !bucketPattern.test(bucket))
      || new Set(identities).size !== identities.length) {
      throw new Error("rate_limit_unavailable");
    }
    const rules: AtomicRateLimitRule[] = [{
      key: `account-rate:${input.route}:source:${input.sourceBucket}`,
      limit: policy.source,
      windowSeconds: policy.windowSeconds,
    }];
    for (const bucket of identities) {
      rules.push({
        key: `account-rate:${input.route}:identity:${bucket}`,
        limit: policy.identity,
        windowSeconds: policy.windowSeconds,
      });
    }
    try {
      return await this.store.consumeAtomically(rules) ? "allowed" : "limited";
    } catch {
      throw new Error("rate_limit_unavailable");
    }
  }
}
