import type { ActionRisk } from "../actions/action-registry.js";

export interface ActionRateLimitStore {
  consume(input: {
    key: string;
    nowMs: number;
    windowMs: number;
    limit: number;
    entryId: string;
  }): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
}

export interface ActionRateLimitScope {
  serverId: string;
  characterId: string;
  actionType: string;
}

export class ActionRateLimitError extends Error {
  constructor(
    readonly code: "rate_limited" | "temporarily_unavailable",
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = "ActionRateLimitError";
  }
}

interface EmergencyEntry { intents: Map<string, number>; expiresAt: number }

export class ReplayQueryRateLimiter {
  readonly #emergency = new Map<string, EmergencyEntry>();

  constructor(
    private readonly store: ActionRateLimitStore,
    private readonly options: {
      limit: number;
      windowSeconds: number;
      maximumEmergencyScopes: number;
      emergencyTtlSeconds: number;
    },
  ) {
    if (
      !Number.isSafeInteger(options.limit) || options.limit < 1 ||
      !Number.isSafeInteger(options.windowSeconds) || options.windowSeconds < 1 ||
      !Number.isSafeInteger(options.maximumEmergencyScopes) || options.maximumEmergencyScopes < 1 ||
      !Number.isSafeInteger(options.emergencyTtlSeconds) || options.emergencyTtlSeconds < 1
    ) throw new Error("action_rate_limit_invalid");
  }

  async consume(serverId: string, nowMs: number, entryId: string): Promise<{ retryAfterSeconds: number }> {
    const key = `bridge:action:replay-query:${serverId}`;
    const windowMs = this.options.windowSeconds * 1_000;
    try {
      const result = await this.store.consume({
        key,
        nowMs,
        windowMs,
        limit: this.options.limit,
        entryId,
      });
      if (!result.allowed) throw new ActionRateLimitError("rate_limited", result.retryAfterSeconds);
      return { retryAfterSeconds: 0 };
    } catch (error) {
      if (error instanceof ActionRateLimitError) throw error;
      return this.consumeEmergency(key, windowMs, nowMs, entryId);
    }
  }

  private consumeEmergency(key: string, windowMs: number, nowMs: number, entryId: string) {
    for (const [storedKey, entry] of this.#emergency) {
      if (entry.expiresAt <= nowMs) this.#emergency.delete(storedKey);
    }
    let entry = this.#emergency.get(key);
    if (!entry) {
      if (this.#emergency.size >= this.options.maximumEmergencyScopes) {
        const earliestExpiry = Math.min(...[...this.#emergency.values()].map((value) => value.expiresAt));
        throw new ActionRateLimitError("rate_limited", Math.max(1, Math.ceil((earliestExpiry - nowMs) / 1_000)));
      }
      entry = { intents: new Map(), expiresAt: nowMs + this.options.emergencyTtlSeconds * 1_000 };
      this.#emergency.set(key, entry);
    }
    entry.intents = new Map([...entry.intents].filter(([, at]) => at > nowMs - windowMs));
    if (entry.intents.has(entryId)) return { retryAfterSeconds: 0 };
    if (entry.intents.size >= this.options.limit) {
      const oldest = Math.min(...entry.intents.values());
      throw new ActionRateLimitError(
        "rate_limited",
        Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1_000)),
      );
    }
    entry.intents.set(entryId, nowMs);
    return { retryAfterSeconds: 0 };
  }
}

export class ActionRateLimiter {
  readonly #emergency = new Map<string, EmergencyEntry>();

  constructor(
    private readonly store: ActionRateLimitStore,
    private readonly options: { maximumEmergencyScopes: number; emergencyTtlSeconds: number },
  ) {
    if (
      !Number.isSafeInteger(options.maximumEmergencyScopes) || options.maximumEmergencyScopes < 1 ||
      !Number.isSafeInteger(options.emergencyTtlSeconds) || options.emergencyTtlSeconds < 1
    ) throw new Error("action_rate_limit_invalid");
  }

  async consume(
    scope: ActionRateLimitScope,
    policy: { limit: number; windowSeconds: number; risk: ActionRisk },
    nowMs: number,
    entryId: string,
  ): Promise<{ retryAfterSeconds: number }> {
    const key = `bridge:action:rate:${scope.serverId}:${scope.characterId}:${scope.actionType}`;
    try {
      const result = await this.store.consume({
        key, nowMs, windowMs: policy.windowSeconds * 1_000, limit: policy.limit, entryId,
      });
      if (!result.allowed) throw new ActionRateLimitError("rate_limited", result.retryAfterSeconds);
      return { retryAfterSeconds: 0 };
    } catch (error) {
      if (error instanceof ActionRateLimitError) throw error;
      if (policy.risk === "high") throw new ActionRateLimitError("temporarily_unavailable");
      return this.consumeEmergency(key, policy.limit, policy.windowSeconds * 1_000, nowMs, entryId);
    }
  }

  private consumeEmergency(key: string, limit: number, windowMs: number, nowMs: number, entryId: string) {
    for (const [storedKey, entry] of this.#emergency) {
      if (entry.expiresAt <= nowMs) this.#emergency.delete(storedKey);
    }
    let entry = this.#emergency.get(key);
    if (!entry) {
      if (this.#emergency.size >= this.options.maximumEmergencyScopes) {
        throw new ActionRateLimitError("temporarily_unavailable");
      }
      entry = { intents: new Map(), expiresAt: nowMs + this.options.emergencyTtlSeconds * 1_000 };
      this.#emergency.set(key, entry);
    }
    entry.intents = new Map([...entry.intents].filter(([, at]) => at > nowMs - windowMs));
    entry.expiresAt = nowMs + this.options.emergencyTtlSeconds * 1_000;
    if (entry.intents.has(entryId)) return { retryAfterSeconds: 0 };
    if (entry.intents.size >= limit) {
      const oldest = Math.min(...entry.intents.values());
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1_000));
      throw new ActionRateLimitError("rate_limited", retryAfterSeconds);
    }
    entry.intents.set(entryId, nowMs);
    return { retryAfterSeconds: 0 };
  }
}
