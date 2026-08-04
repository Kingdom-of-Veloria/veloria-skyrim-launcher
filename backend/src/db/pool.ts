import mysql, { type Pool, type PoolOptions } from "mysql2/promise";

export type DatabaseEnvironment = "development" | "test" | "production";

export interface DatabasePoolConfig {
  url: string;
  environment: DatabaseEnvironment;
  ca?: string;
  connectionLimit?: number;
  connectTimeoutMs?: number;
}

export class DatabaseConfigurationError extends Error {
  constructor() {
    super("database_configuration_invalid");
    this.name = "DatabaseConfigurationError";
  }
}

function parseDatabaseUrl(value: string) {
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "mysql:" ||
      parsed.hostname === "" ||
      parsed.username === "" ||
      parsed.password === "" ||
      parsed.pathname.length < 2 ||
      (parsed.port !== "" && (!Number.isSafeInteger(Number(parsed.port)) || Number(parsed.port) < 1))
    ) {
      throw new DatabaseConfigurationError();
    }
    return {
      host: parsed.hostname,
      port: parsed.port === "" ? 3306 : Number(parsed.port),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.slice(1)),
    };
  } catch (error) {
    if (error instanceof DatabaseConfigurationError) {
      throw error;
    }
    throw new DatabaseConfigurationError();
  }
}

type PoolFactory = (options: PoolOptions) => Pool;

function buildDatabasePool(config: DatabasePoolConfig, factory: PoolFactory): Pool {
  const location = parseDatabaseUrl(config.url);
  if (config.environment === "production" && config.ca === undefined) {
    throw new DatabaseConfigurationError();
  }
  const connectionLimit = config.connectionLimit ?? 10;
  const connectTimeout = config.connectTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(connectionLimit) || connectionLimit < 1 || connectionLimit > 32) {
    throw new DatabaseConfigurationError();
  }
  if (!Number.isSafeInteger(connectTimeout) || connectTimeout < 1_000 || connectTimeout > 30_000) {
    throw new DatabaseConfigurationError();
  }

  let pool: Pool;
  try {
    pool = factory({
      ...location,
      ssl: config.environment === "production"
        ? { ca: config.ca, rejectUnauthorized: true, verifyIdentity: true }
        : undefined,
      connectionLimit,
      maxIdle: connectionLimit,
      idleTimeout: 60_000,
      queueLimit: 64,
      waitForConnections: true,
      connectTimeout,
      timezone: "Z",
      dateStrings: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      enableKeepAlive: true,
    });
  } catch {
    throw new DatabaseConfigurationError();
  }
  pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00', max_statement_time = 10");
  });
  return pool;
}

export function createDatabasePool(config: DatabasePoolConfig): Pool {
  return buildDatabasePool(config, (options) => mysql.createPool(options));
}

/** Explicit construction seam for unit tests; production composition never accepts a factory. */
export function createDatabasePoolForTest(config: DatabasePoolConfig, factory: PoolFactory): Pool {
  return buildDatabasePool(config, factory);
}
