import { describe, expect, it } from "vitest";
import {
  ActionRateLimitError,
  ActionRateLimiter,
  ReplayQueryRateLimiter,
  type ActionRateLimitStore,
} from "../../src/bridge/security/action-rate-limit.js";
import { IoredisStore } from "../../src/redis/ioredis-store.js";

class SyntheticSlidingWindowStore implements ActionRateLimitStore {
  readonly entries = new Map<string, Array<{ at: number; id: string }>>();
  unavailable = false;

  async consume(input: { key: string; nowMs: number; windowMs: number; limit: number; entryId: string }) {
    if (this.unavailable) throw new Error("synthetic_redis_unavailable");
    const retained = (this.entries.get(input.key) ?? []).filter((entry) => entry.at > input.nowMs - input.windowMs);
    if (retained.some((entry) => entry.id === input.entryId)) return { allowed: true, retryAfterSeconds: 0 };
    if (retained.length >= input.limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((retained[0]!.at + input.windowMs - input.nowMs) / 1_000)) };
    }
    retained.push({ at: input.nowMs, id: input.entryId });
    this.entries.set(input.key, retained);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

const policy = { limit: 2, windowSeconds: 10, risk: "low" as const };

describe("registry-owned SkyMP action rate limiting", () => {
  it("enforces the exact boundary, expiry, retry-after, and server/binding isolation", async () => {
    const store = new SyntheticSlidingWindowStore();
    const limiter = new ActionRateLimiter(store, { maximumEmergencyScopes: 2, emergencyTtlSeconds: 30 });
    const scope = { serverId: "server-one", characterId: "character-one", actionType: "bridge.observation.v1" };
    await expect(limiter.consume(scope, policy, 1_000, "intent-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume(scope, policy, 2_000, "intent-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume(scope, policy, 2_000, "intent-two")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume(scope, policy, 3_000, "intent-three")).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 8 });
    await expect(limiter.consume(scope, policy, 11_001, "intent-three")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume({ ...scope, serverId: "server-two" }, policy, 3_000, "intent-four")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume({ ...scope, characterId: "character-two" }, policy, 3_000, "intent-five")).resolves.toEqual({ retryAfterSeconds: 0 });
  });

  it("fails high-risk actions closed and bounds the low-risk emergency limiter on Redis outage", async () => {
    const store = new SyntheticSlidingWindowStore();
    store.unavailable = true;
    const limiter = new ActionRateLimiter(store, { maximumEmergencyScopes: 1, emergencyTtlSeconds: 30 });
    const scope = { serverId: "server-one", characterId: "character-one", actionType: "bridge.observation.v1" };
    await expect(limiter.consume(scope, { ...policy, risk: "high" }, 1_000, "intent-one")).rejects.toMatchObject({ code: "temporarily_unavailable" });
    await expect(limiter.consume(scope, policy, 1_000, "intent-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume(scope, policy, 1_500, "intent-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume({ ...scope, characterId: "character-two" }, policy, 1_000, "intent-two")).rejects.toMatchObject({ code: "temporarily_unavailable" });
    await expect(limiter.consume(scope, policy, 2_000, "intent-two")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume(scope, policy, 3_000, "intent-three")).rejects.toBeInstanceOf(ActionRateLimitError);
    await expect(limiter.consume({ ...scope, characterId: "character-two" }, policy, 33_001, "intent-four")).resolves.toEqual({ retryAfterSeconds: 0 });
  });

  it("uses the injected Redis adapter's atomic sliding-window result and redacts failures", async () => {
    const calls: unknown[][] = [];
    const client = {
      async set() { return "OK"; }, async get() { return null; }, async del() { return 1; },
      async ping() { return "PONG"; }, async quit() { return "OK"; },
      async eval(...args: unknown[]) { calls.push(args); return calls.length === 1 ? [1, 0] : [0, 7]; },
    };
    const store = new IoredisStore("rediss://synthetic.invalid:6380", () => client as never);
    await expect(store.consume({ key: "scope", nowMs: 1_000, windowMs: 10_000, limit: 2, entryId: "entry-one" }))
      .resolves.toEqual({ allowed: true, retryAfterSeconds: 0 });
    await expect(store.consume({ key: "scope", nowMs: 2_000, windowMs: 10_000, limit: 2, entryId: "entry-two" }))
      .resolves.toEqual({ allowed: false, retryAfterSeconds: 7 });
    expect(calls.every((call) => call.slice(1).join(":").includes("scope:1000") || call.slice(1).join(":").includes("scope:2000"))).toBe(true);

    const unavailable = new IoredisStore("rediss://synthetic.invalid:6380", () => ({
      ...client,
      async eval() { throw new Error("redis://private-host:6379/private-secret"); },
    }) as never);
    await expect(unavailable.consume({ key: "scope", nowMs: 1_000, windowMs: 10_000, limit: 2, entryId: "entry" }))
      .rejects.toThrow("redis_unavailable");
  });
});

describe("authenticated durable replay query limiting", () => {
  it("uses an independent Redis scope and limits every database probe", async () => {
    const store = new SyntheticSlidingWindowStore();
    const limiter = new ReplayQueryRateLimiter(store, {
      limit: 2,
      windowSeconds: 10,
      maximumEmergencyScopes: 2,
      emergencyTtlSeconds: 30,
    });

    await expect(limiter.consume("server-one", 1_000, "fresh-nonce-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume("server-one", 2_000, "fresh-nonce-two")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume("server-one", 3_000, "fresh-nonce-three"))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 8 });
    await expect(limiter.consume("server-two", 3_000, "fresh-nonce-four")).resolves.toEqual({ retryAfterSeconds: 0 });

    expect([...store.entries.keys()].sort()).toEqual([
      "bridge:action:replay-query:server-one",
      "bridge:action:replay-query:server-two",
    ]);
  });

  it("uses a TTL- and capacity-bounded emergency budget without returning unavailable", async () => {
    const store = new SyntheticSlidingWindowStore();
    store.unavailable = true;
    const limiter = new ReplayQueryRateLimiter(store, {
      limit: 2,
      windowSeconds: 10,
      maximumEmergencyScopes: 1,
      emergencyTtlSeconds: 30,
    });

    await expect(limiter.consume("server-one", 1_000, "fresh-nonce-one")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume("server-one", 2_000, "fresh-nonce-two")).resolves.toEqual({ retryAfterSeconds: 0 });
    await expect(limiter.consume("server-one", 3_000, "fresh-nonce-three"))
      .rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 8 });
    await expect(limiter.consume("server-two", 3_000, "fresh-nonce-four"))
      .rejects.toMatchObject({ code: "rate_limited" });
    await expect(limiter.consume("server-two", 31_001, "fresh-nonce-five"))
      .resolves.toEqual({ retryAfterSeconds: 0 });
  });
});
