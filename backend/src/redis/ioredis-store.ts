import { Redis } from "ioredis";
import type { RedisStore } from "./redis-store.js";
import type { AtomicRateLimitRule, AtomicRateLimitStore } from "../services/registration-rate-limit.js";

export interface IoredisClient {
  set(key: string, value: string, expiryMode: "EX", ttlSeconds: number, condition: "NX"): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  ping(): Promise<unknown>;
  quit(): Promise<unknown>;
  eval?(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export type IoredisClientFactory = (redisUrl: string) => IoredisClient;

const createIoredisClient: IoredisClientFactory = (redisUrl) => new Redis(redisUrl, {
  enableOfflineQueue: false,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});

export class IoredisStore implements RedisStore, AtomicRateLimitStore {
  readonly #client: IoredisClient;
  #closePromise: Promise<void> | undefined;

  constructor(redisUrl: string, clientFactory: IoredisClientFactory = createIoredisClient) {
    this.#client = clientFactory(redisUrl);
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    return this.withRedactedErrors(async () => {
      const result = await this.#client.set(key, value, "EX", ttlSeconds, "NX");
      return result === "OK";
    });
  }

  async get(key: string): Promise<string | null> {
    return this.withRedactedErrors(() => this.#client.get(key));
  }

  async delete(key: string): Promise<void> {
    await this.withRedactedErrors(async () => {
      await this.#client.del(key);
    });
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.#client.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async consumeAtomically(rules: readonly AtomicRateLimitRule[]): Promise<boolean> {
    if (!this.#client.eval || rules.length < 1 || rules.length > 3) throw new Error("redis_unavailable");
    const script = `
      for i, key in ipairs(KEYS) do
        local value = tonumber(redis.call('GET', key) or '0')
        local limit = tonumber(ARGV[i])
        if value >= limit then return 0 end
      end
      for i, key in ipairs(KEYS) do
        local value = redis.call('INCR', key)
        if value == 1 then redis.call('EXPIRE', key, tonumber(ARGV[#KEYS + i])) end
      end
      return 1
    `;
    return this.withRedactedErrors(async () => {
      const keys = rules.map((rule) => rule.key);
      const result = await this.#client.eval!(script, keys.length, ...keys,
        ...rules.map((rule) => rule.limit), ...rules.map((rule) => rule.windowSeconds));
      return result === 1;
    });
  }

  async close(): Promise<void> {
    this.#closePromise ??= this.withRedactedErrors(async () => {
      await this.#client.quit();
    });
    await this.#closePromise;
  }

  private async withRedactedErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new Error("redis_unavailable");
    }
  }
}
