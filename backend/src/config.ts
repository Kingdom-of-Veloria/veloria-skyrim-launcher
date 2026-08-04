import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "./bridge/types.js";
import type { Argon2Parameters } from "./security/passwords.js";

export interface AppConfig {
  nodeEnv: string;
  port: number;
  publicOrigin: string;
  websiteOrigin: string;
  databaseUrl: string;
  databaseCaCertPath?: string;
  tokenPepper: string;
  cookieSecret: string;
  smtpUrl: string;
  breachedPasswordApi: string;
  passwordHashing: Readonly<Argon2Parameters>;
  bridge: BridgeConfig;
}

const productionApiOrigin = "https://api.kingdomsofveloria.com";
const allowedNodeEnvironments = new Set(["development", "production", "test"]);
const hmacClockSkewSeconds = 30;
const nonceTtlSeconds = 120;
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = path.resolve(backendRoot, "..");
const defaultPasswordHashing = Object.freeze({
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
});

function requiredValue(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error("configuration_invalid");
  }

  return value;
}

function loadPort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return 3000;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("configuration_invalid");
  }

  return port;
}

function loadBoundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const configured = value?.trim();
  if (!configured) return fallback;
  if (!/^\d+$/.test(configured)) throw new Error("configuration_invalid");
  const parsed = Number(configured);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error("configuration_invalid");
  }
  return parsed;
}

function loadPasswordHashing(env: NodeJS.ProcessEnv): Readonly<Argon2Parameters> {
  return Object.freeze({
    memoryCost: loadBoundedInteger(
      env.ARGON2_MEMORY_COST_KIB,
      defaultPasswordHashing.memoryCost,
      19_456,
      131_072,
    ),
    timeCost: loadBoundedInteger(
      env.ARGON2_TIME_COST,
      defaultPasswordHashing.timeCost,
      2,
      5,
    ),
    parallelism: loadBoundedInteger(
      env.ARGON2_PARALLELISM,
      defaultPasswordHashing.parallelism,
      1,
      4,
    ),
  });
}

function loadExactWindow(
  env: NodeJS.ProcessEnv,
  key: string,
  expected: 30 | 120,
  required: boolean,
): 30 | 120 {
  const value = env[key]?.trim();
  if (!value) {
    if (required) {
      throw new Error("configuration_invalid");
    }

    return expected;
  }

  if (!/^\d+$/.test(value) || Number(value) !== expected) {
    throw new Error("configuration_invalid");
  }

  return expected;
}

function isAbsolutePath(value: string): boolean {
  return path.isAbsolute(value);
}

function isInsidePath(root: string, candidate: string): boolean {
  if (!path.isAbsolute(root)) {
    return false;
  }

  const relative = path.relative(path.normalize(root), path.normalize(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isOutsideRepository(value: string): boolean {
  return !isInsidePath(repositoryRoot, value) && !isInsidePath(backendRoot, value);
}

function loadKeyFile(
  env: NodeJS.ProcessEnv,
  key: string,
  required: boolean,
): string | undefined {
  const value = env[key]?.trim();
  if (!value) {
    if (required) {
      throw new Error("configuration_invalid");
    }

    return undefined;
  }

  if (!isAbsolutePath(value) || !isOutsideRepository(value)) {
    throw new Error("configuration_invalid");
  }

  return value;
}

function loadRedisUrl(env: NodeJS.ProcessEnv, required: boolean): string | undefined {
  const value = env.REDIS_URL?.trim();
  if (!value) {
    if (required) {
      throw new Error("configuration_invalid");
    }

    return undefined;
  }

  try {
    const url = new URL(value);
    const isProductionUrl = url.protocol === "rediss:" && Boolean(url.hostname);
    const isLocalTestUrl = value === "redis://127.0.0.1";
    if ((required && !isProductionUrl) || (!required && !isProductionUrl && !isLocalTestUrl)) {
      throw new Error("configuration_invalid");
    }
  } catch {
    throw new Error("configuration_invalid");
  }

  return value;
}

function loadBridgeConfig(env: NodeJS.ProcessEnv, isProduction: boolean): BridgeConfig {
  return {
    redisUrl: loadRedisUrl(env, isProduction),
    serverKeysFile: loadKeyFile(env, "SKYMP_SERVER_KEYS_FILE", isProduction),
    channelKeysFile: loadKeyFile(env, "SKYMP_CHANNEL_KEYS_FILE", isProduction),
    hmacClockSkewSeconds: loadExactWindow(
      env,
      "SKYMP_HMAC_CLOCK_SKEW_SECONDS",
      hmacClockSkewSeconds,
      isProduction,
    ) as 30,
    nonceTtlSeconds: loadExactWindow(
      env,
      "SKYMP_NONCE_TTL_SECONDS",
      nonceTtlSeconds,
      isProduction,
    ) as 120,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const nodeEnv = env.NODE_ENV?.trim();
  if (!nodeEnv || !allowedNodeEnvironments.has(nodeEnv)) {
    throw new Error("configuration_invalid");
  }

  const isProduction = nodeEnv === "production";

  const config: AppConfig = {
    nodeEnv,
    port: loadPort(env.PORT),
    publicOrigin: isProduction
      ? requiredValue(env, "PUBLIC_ORIGIN")
      : (env.PUBLIC_ORIGIN ?? "http://localhost:3000"),
    websiteOrigin: isProduction
      ? requiredValue(env, "WEBSITE_ORIGIN")
      : (env.WEBSITE_ORIGIN ?? "http://localhost:5173"),
    databaseUrl: isProduction ? requiredValue(env, "DATABASE_URL") : (env.DATABASE_URL ?? ""),
    databaseCaCertPath: loadKeyFile(env, "DATABASE_CA_CERT_PATH", isProduction),
    tokenPepper: isProduction ? requiredValue(env, "TOKEN_PEPPER") : (env.TOKEN_PEPPER ?? ""),
    cookieSecret: isProduction ? requiredValue(env, "COOKIE_SECRET") : (env.COOKIE_SECRET ?? ""),
    smtpUrl: isProduction ? requiredValue(env, "SMTP_URL") : (env.SMTP_URL ?? ""),
    breachedPasswordApi: isProduction
      ? requiredValue(env, "BREACHED_PASSWORD_API")
      : (env.BREACHED_PASSWORD_API ?? ""),
    passwordHashing: loadPasswordHashing(env),
    bridge: loadBridgeConfig(env, isProduction),
  };

  if (isProduction && config.publicOrigin !== productionApiOrigin) {
    throw new Error("configuration_invalid");
  }

  return config;
}
