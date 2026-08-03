import { Redis } from "ioredis";
import type { RedisStore } from "./redis-store.js";

export interface IoredisClient {
  set(key: string, value: string, expiryMode: "EX", ttlSeconds: number, condition: "NX"): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  ping(): Promise<unknown>;
  quit(): Promise<unknown>;
}

export type IoredisClientFactory = (redisUrl: string) => IoredisClient;

const createIoredisClient: IoredisClientFactory = (redisUrl) => new Redis(redisUrl, {
  enableOfflineQueue: false,
  lazyConnect: true,
  maxRetriesPerRequest: 1,
});

export class IoredisStore implements RedisStore {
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
