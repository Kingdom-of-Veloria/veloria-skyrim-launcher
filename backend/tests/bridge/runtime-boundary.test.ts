import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { BridgeClock, BridgeRandom } from "../../src/bridge/types.js";
import type { RedisStore } from "../../src/redis/redis-store.js";

class SyntheticRedisStore implements RedisStore {
  readonly values = new Map<string, string>();

  async setIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.values.has(key)) {
      return false;
    }

    this.values.set(key, value);
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.values.clear();
  }
}

const clock: BridgeClock = { now: () => new Date("2026-08-03T00:00:00.000Z") };
const random: BridgeRandom = {
  bytes: (length) => new Uint8Array(length),
  uuidV7: () => "01987056-0000-7000-8000-000000000000",
};

describe("SkyMP bridge runtime boundary", () => {
  it("uses the explicitly injected Redis store without a process-wide client", async () => {
    const redis = new SyntheticRedisStore();
    const app = await buildApp({
      mode: "test",
      dependencies: { redis, clock, random },
    });

    expect(app.bridgeDependencies.redis).toBe(redis);
    expect(await app.bridgeDependencies.redis.setIfAbsent("nonce:synthetic", "used", 120)).toBe(true);
    expect(await app.bridgeDependencies.redis.setIfAbsent("nonce:synthetic", "used", 120)).toBe(false);
    expect(await app.bridgeDependencies.redis.get("nonce:synthetic")).toBe("used");
    await app.close();
  });

  it("provides a disposable in-memory Redis store in test mode", async () => {
    const app = await buildApp({ mode: "test" });

    expect(await app.bridgeDependencies.redis.ping()).toBe(true);
    expect(await app.bridgeDependencies.redis.get("missing")).toBeNull();
    await app.close();
  });
});
