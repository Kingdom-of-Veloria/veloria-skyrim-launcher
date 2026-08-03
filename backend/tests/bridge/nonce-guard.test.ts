import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { RedisStore } from "../../src/redis/redis-store.js";
import { NonceGuard, NonceGuardError } from "../../src/bridge/security/nonce-guard.js";

class RecordingRedis implements RedisStore {
  calls: Array<{ key: string; value: string; ttl: number }> = [];
  result = true;
  failure: Error | undefined;

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    this.calls.push({ key, value, ttl: ttlSeconds });
    if (this.failure) throw this.failure;
    return this.result;
  }
  async get(): Promise<string | null> { return null; }
  async delete(): Promise<void> {}
  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> {}
}

describe("SkyMP nonce guard", () => {
  it("reserves the server-scoped nonce digest for exactly 120 seconds", async () => {
    const redis = new RecordingRedis();
    const nonce = "nonce-0123456789abcdef";
    const serverId = "01989bf2-0000-7000-8000-000000000001";
    await new NonceGuard(redis).reserve(serverId, nonce);

    expect(redis.calls).toEqual([{
      key: `nonce:${serverId}:${createHash("sha256").update(nonce, "utf8").digest("hex")}`,
      value: "used",
      ttl: 120,
    }]);
  });

  it("fails closed when a nonce was already reserved", async () => {
    const redis = new RecordingRedis();
    redis.result = false;
    await expect(new NonceGuard(redis).reserve("server", "nonce-0123456789abcdef")).rejects.toMatchObject({
      code: "nonce_reused",
    });
  });

  it("reduces Redis failures to a stable safe code", async () => {
    const redis = new RecordingRedis();
    redis.failure = new Error("redis://private-user:private-password@internal.example.test");
    const failure = await new NonceGuard(redis)
      .reserve("server", "nonce-0123456789abcdef")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NonceGuardError);
    expect(failure).toMatchObject({ code: "nonce_unavailable", message: "nonce_unavailable" });
    expect(JSON.stringify(failure)).not.toContain("private-password");
  });
});
