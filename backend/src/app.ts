import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { v7 as uuidV7 } from "uuid";
import type { BridgeClock, BridgeRandom } from "./bridge/types.js";
import { healthRoute } from "./routes/health.js";
import type { RedisStore } from "./redis/redis-store.js";

export interface BridgeDependencies {
  redis: RedisStore;
  clock: BridgeClock;
  random: BridgeRandom;
}

declare module "fastify" {
  interface FastifyInstance {
    bridgeDependencies: BridgeDependencies;
  }
}

export interface BuildAppOptions {
  mode: "development" | "production" | "test";
  dependencies?: BridgeDependencies;
}

class InMemoryRedisStore implements RedisStore {
  readonly #values = new Map<string, string>();

  async setIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.#values.has(key)) {
      return false;
    }

    this.#values.set(key, value);
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.#values.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.#values.delete(key);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.#values.clear();
  }
}

class UnconfiguredRedisStore implements RedisStore {
  async setIfAbsent(): Promise<boolean> {
    throw new Error("bridge_dependencies_required");
  }

  async get(): Promise<string | null> {
    throw new Error("bridge_dependencies_required");
  }

  async delete(): Promise<void> {
    throw new Error("bridge_dependencies_required");
  }

  async ping(): Promise<boolean> {
    return false;
  }

  async close(): Promise<void> {}
}

function defaultDependencies(mode: BuildAppOptions["mode"]): BridgeDependencies {
  return {
    redis: mode === "test" ? new InMemoryRedisStore() : new UnconfiguredRedisStore(),
    clock: { now: () => new Date() },
    random: {
      bytes: (length) => randomBytes(length),
      uuidV7,
    },
  };
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const dependencies = options.dependencies ?? defaultDependencies(options.mode);

  const app = Fastify({ logger: options.mode !== "test" });
  app.decorate("bridgeDependencies", dependencies);
  app.addHook("onClose", async () => {
    await dependencies.redis.close();
  });
  await app.register(healthRoute);
  await app.ready();
  return app;
}
