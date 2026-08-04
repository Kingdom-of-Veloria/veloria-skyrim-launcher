import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { Pool } from "mysql2/promise";
import { buildApp, type BuildAppOptions } from "./app.js";
import type { AppConfig } from "./config.js";
import { createDatabasePool, type DatabasePoolConfig } from "./db/pool.js";
import { createPasswordService } from "./security/passwords.js";

export class ServerBootstrapError extends Error {
  constructor() {
    super("server_bootstrap_failed");
    this.name = "ServerBootstrapError";
  }
}

interface BootstrapDependencies {
  readUtf8File(filePath: string): Promise<string>;
  createDatabasePool(config: DatabasePoolConfig): Pool;
  buildApp(options: BuildAppOptions): Promise<FastifyInstance>;
}

const productionDependencies: BootstrapDependencies = {
  readUtf8File: (filePath) => readFile(filePath, "utf8"),
  createDatabasePool,
  buildApp,
};

async function composeConfiguredApp(
  config: AppConfig,
  dependencies: BootstrapDependencies,
): Promise<FastifyInstance> {
  let passwordService;
  try {
    passwordService = createPasswordService(config.passwordHashing);
  } catch {
    throw new ServerBootstrapError();
  }

  if (config.nodeEnv !== "production") {
    try {
      return await dependencies.buildApp({ mode: "development", passwordService });
    } catch {
      throw new ServerBootstrapError();
    }
  }

  let pool: Pool | undefined;
  try {
    if (!config.databaseCaCertPath || !config.bridge.serverKeysFile || !config.bridge.redisUrl) {
      throw new ServerBootstrapError();
    }
    const ca = await dependencies.readUtf8File(config.databaseCaCertPath);
    pool = dependencies.createDatabasePool({
      url: config.databaseUrl,
      environment: "production",
      ca,
    });
    return await dependencies.buildApp({
      mode: "production",
      passwordService,
      authoritativeSkyMpAuthentication: {
        databasePool: pool,
        serverKeysFile: config.bridge.serverKeysFile,
        redisUrl: config.bridge.redisUrl,
      },
    });
  } catch {
    if (pool) {
      try {
        await pool.end();
      } catch {
        // Preserve the generic startup error; adapters do not escape this boundary.
      }
    }
    throw new ServerBootstrapError();
  }
}

export function buildConfiguredApp(config: AppConfig): Promise<FastifyInstance> {
  return composeConfiguredApp(config, productionDependencies);
}

/** Explicit dependency seam for unit tests; server.ts always uses buildConfiguredApp. */
export function buildConfiguredAppForTest(
  config: AppConfig,
  dependencies: BootstrapDependencies,
): Promise<FastifyInstance> {
  return composeConfiguredApp(config, dependencies);
}
