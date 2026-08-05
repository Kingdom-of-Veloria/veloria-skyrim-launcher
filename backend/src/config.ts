import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "./bridge/types.js";
import type { Argon2Parameters } from "./security/passwords.js";
import { approvedGameTicketAudience } from "./security/game-ticket-policy.js";
import { isIP } from "node:net";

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
  smtpFrom: string;
  breachedPasswordApi: string;
  termsVersion: string;
  webSessionLifetimeSeconds: number;
  launcherAccessLifetimeSeconds: number;
  launcherRefreshLifetimeSeconds: number;
  gameTickets: Readonly<{
    audience: string;
    lifetimeSeconds: number;
  }>;
  accountRecovery: Readonly<{
    queueCapacity: number;
    requestLifetimeSeconds: number;
    globalAdmissionLimit: number;
    globalAdmissionWindowSeconds: number;
    batchSize: number;
    concurrency: number;
    dispatchIntervalMs: number;
  }>;
  trustedProxyCidrs: readonly string[];
  passwordHashing: Readonly<Argon2Parameters>;
  bridge: BridgeConfig;
}

const productionApiOrigin = "https://api.kingdomsofveloria.com";
const productionWebsiteOrigin = "https://kingdomsofveloria.com";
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

function loadWebSessionLifetime(env: NodeJS.ProcessEnv, required: boolean): number {
  if (required && !env.WEB_SESSION_TTL_SECONDS?.trim()) {
    throw new Error("configuration_invalid");
  }
  return loadBoundedInteger(env.WEB_SESSION_TTL_SECONDS, 28_800, 300, 86_400);
}

function loadLauncherLifetime(
  env: NodeJS.ProcessEnv,
  key: "LAUNCHER_ACCESS_TTL_SECONDS" | "LAUNCHER_REFRESH_TTL_SECONDS",
  fallback: number,
  maximum: number,
  required: boolean,
): number {
  if (required && !env[key]?.trim()) throw new Error("configuration_invalid");
  return loadBoundedInteger(env[key], fallback, 1, maximum);
}

function loadGameTickets(
  env: NodeJS.ProcessEnv,
  nodeEnv: string,
  required: boolean,
): AppConfig["gameTickets"] {
  const approvedAudience = approvedGameTicketAudience(nodeEnv);
  if (!approvedAudience) throw new Error("configuration_invalid");
  const audience = required
    ? requiredValue(env, "GAME_TICKET_AUDIENCE")
    : (env.GAME_TICKET_AUDIENCE?.trim() ?? approvedAudience);
  if (audience !== approvedAudience) {
    throw new Error("configuration_invalid");
  }
  if (required && !env.GAME_TICKET_TTL_SECONDS?.trim()) throw new Error("configuration_invalid");
  return Object.freeze({
    audience,
    lifetimeSeconds: loadBoundedInteger(env.GAME_TICKET_TTL_SECONDS, 60, 1, 60),
  });
}

function loadAccountRecovery(env: NodeJS.ProcessEnv, required: boolean): AppConfig["accountRecovery"] {
  const fields = [
    "PASSWORD_RECOVERY_QUEUE_CAPACITY", "PASSWORD_RECOVERY_REQUEST_TTL_SECONDS",
    "PASSWORD_RECOVERY_GLOBAL_LIMIT", "PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS",
    "PASSWORD_RECOVERY_BATCH_SIZE", "PASSWORD_RECOVERY_WORKER_CONCURRENCY",
    "PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS",
  ] as const;
  if (required && fields.some((key) => !env[key]?.trim())) throw new Error("configuration_invalid");
  const batchSize = loadBoundedInteger(env.PASSWORD_RECOVERY_BATCH_SIZE, 8, 1, 32);
  const concurrency = loadBoundedInteger(env.PASSWORD_RECOVERY_WORKER_CONCURRENCY, 2, 1, 4);
  if (concurrency > batchSize) throw new Error("configuration_invalid");
  return Object.freeze({
    queueCapacity: loadBoundedInteger(env.PASSWORD_RECOVERY_QUEUE_CAPACITY, 1_000, 100, 100_000),
    requestLifetimeSeconds: loadBoundedInteger(env.PASSWORD_RECOVERY_REQUEST_TTL_SECONDS, 900, 60, 3_600),
    globalAdmissionLimit: loadBoundedInteger(env.PASSWORD_RECOVERY_GLOBAL_LIMIT, 200, 10, 10_000),
    globalAdmissionWindowSeconds: loadBoundedInteger(
      env.PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS, 60, 10, 300,
    ),
    batchSize,
    concurrency,
    dispatchIntervalMs: loadBoundedInteger(env.PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS, 1_000, 1_000, 60_000),
  });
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
    operatorKeysFile: loadKeyFile(env, "SKYMP_OPERATOR_KEYS_FILE", isProduction),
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

function loadTokenPepper(env: NodeJS.ProcessEnv, required: boolean): string {
  const value = required ? requiredValue(env, "TOKEN_PEPPER") : (env.TOKEN_PEPPER ?? "");
  const length = Buffer.byteLength(value, "utf8");
  if (required && (length < 32 || length > 256)) throw new Error("configuration_invalid");
  return value;
}

function loadTermsVersion(env: NodeJS.ProcessEnv, required: boolean): string {
  const value = required ? requiredValue(env, "SEVEN_EDICTS_VERSION") : (env.SEVEN_EDICTS_VERSION?.trim() ?? "");
  if (required && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)) throw new Error("configuration_invalid");
  return value;
}

function loadSmtpFrom(env: NodeJS.ProcessEnv, required: boolean): string {
  const value = required ? requiredValue(env, "SMTP_FROM") : (env.SMTP_FROM?.trim() ?? "");
  if (required && !/^[^\s@]{1,64}@[^\s@]{1,189}$/u.test(value)) throw new Error("configuration_invalid");
  return value;
}

function loadTrustedProxyCidrs(env: NodeJS.ProcessEnv, required: boolean): readonly string[] {
  const raw = required ? requiredValue(env, "TRUSTED_PROXY_CIDRS") : (env.TRUSTED_PROXY_CIDRS?.trim() ?? "");
  if (!raw) return [];
  const values = raw.split(",").map((value) => value.trim());
  if (values.length < 1 || values.length > 8 || new Set(values).size !== values.length) {
    throw new Error("configuration_invalid");
  }
  for (const value of values) {
    const match = /^([^/]+)\/(\d{1,3})$/u.exec(value);
    if (!match) throw new Error("configuration_invalid");
    const version = isIP(match[1]!);
    const prefix = Number(match[2]);
    if ((version === 4 && (prefix < 8 || prefix > 32))
      || (version === 6 && (prefix < 32 || prefix > 128)) || version === 0) {
      throw new Error("configuration_invalid");
    }
  }
  return Object.freeze(values);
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
    tokenPepper: loadTokenPepper(env, isProduction),
    cookieSecret: isProduction ? requiredValue(env, "COOKIE_SECRET") : (env.COOKIE_SECRET ?? ""),
    smtpUrl: isProduction ? requiredValue(env, "SMTP_URL") : (env.SMTP_URL ?? ""),
    smtpFrom: loadSmtpFrom(env, isProduction),
    breachedPasswordApi: isProduction
      ? requiredValue(env, "BREACHED_PASSWORD_API")
      : (env.BREACHED_PASSWORD_API ?? ""),
    termsVersion: loadTermsVersion(env, isProduction),
    webSessionLifetimeSeconds: loadWebSessionLifetime(env, isProduction),
    launcherAccessLifetimeSeconds: loadLauncherLifetime(
      env, "LAUNCHER_ACCESS_TTL_SECONDS", 900, 900, isProduction,
    ),
    launcherRefreshLifetimeSeconds: loadLauncherLifetime(
      env, "LAUNCHER_REFRESH_TTL_SECONDS", 2_592_000, 2_592_000, isProduction,
    ),
    gameTickets: loadGameTickets(env, nodeEnv, isProduction),
    accountRecovery: loadAccountRecovery(env, isProduction),
    trustedProxyCidrs: loadTrustedProxyCidrs(env, isProduction),
    passwordHashing: loadPasswordHashing(env),
    bridge: loadBridgeConfig(env, isProduction),
  };

  if (isProduction && config.publicOrigin !== productionApiOrigin) {
    throw new Error("configuration_invalid");
  }
  if (isProduction && config.websiteOrigin !== productionWebsiteOrigin) {
    throw new Error("configuration_invalid");
  }

  return config;
}
