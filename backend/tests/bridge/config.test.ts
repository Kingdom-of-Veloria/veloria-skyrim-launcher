import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const secretValue = "synthetic-secret-value";
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repositoryRoot = path.resolve(backendRoot, "..");
const externalKeyDirectory = path.join(path.dirname(repositoryRoot), "bridge-fixtures");

function productionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    PORT: "3000",
    PUBLIC_ORIGIN: "https://api.kingdomsofveloria.com",
    WEBSITE_ORIGIN: "https://kingdomsofveloria.com",
    DATABASE_URL: "mysql://synthetic-user:synthetic-password@db.example.test/account_api",
    DATABASE_CA_CERT_PATH: path.join(externalKeyDirectory, "database-ca.pem"),
    TOKEN_PEPPER: "synthetic-token-pepper-that-is-at-least-thirty-two-bytes",
    COOKIE_SECRET: secretValue,
    SMTP_URL: "smtps://smtp.example.test",
    SMTP_FROM: "no-reply@kingdomsofveloria.com",
    BREACHED_PASSWORD_API: "https://api.pwnedpasswords.com",
    SEVEN_EDICTS_VERSION: "seven-edicts-v1",
    TRUSTED_PROXY_CIDRS: "10.0.0.0/8",
    REDIS_URL: "rediss://cache.example.test:6380",
    SKYMP_SERVER_KEYS_FILE: path.join(externalKeyDirectory, "server-keys.json"),
    SKYMP_CHANNEL_KEYS_FILE: path.join(externalKeyDirectory, "channel-keys.json"),
    SKYMP_OPERATOR_KEYS_FILE: path.join(externalKeyDirectory, "operator-capabilities.json"),
    SKYMP_HMAC_CLOCK_SKEW_SECONDS: "30",
    SKYMP_NONCE_TTL_SECONDS: "120",
    WEB_SESSION_TTL_SECONDS: "28800",
    LAUNCHER_ACCESS_TTL_SECONDS: "900",
    LAUNCHER_REFRESH_TTL_SECONDS: "2592000",
    GAME_TICKET_AUDIENCE: "skymp:production:veloria-one",
    GAME_TICKET_TTL_SECONDS: "60",
    PASSWORD_RECOVERY_QUEUE_CAPACITY: "1000",
    PASSWORD_RECOVERY_REQUEST_TTL_SECONDS: "900",
    PASSWORD_RECOVERY_GLOBAL_LIMIT: "200",
    PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS: "60",
    PASSWORD_RECOVERY_BATCH_SIZE: "8",
    PASSWORD_RECOVERY_WORKER_CONCURRENCY: "2",
    PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS: "1000",
    ...overrides,
  };
}

describe("SkyMP bridge configuration", () => {
  it("loads one exact game-ticket audience and a bounded lifetime", () => {
    expect(loadConfig(productionEnv()).gameTickets).toEqual({
      audience: "skymp:production:veloria-one",
      lifetimeSeconds: 60,
    });
    for (const [key, value] of [
      ["GAME_TICKET_AUDIENCE", ""],
      ["GAME_TICKET_AUDIENCE", "skymp:production:one,skymp:production:two"],
      ["GAME_TICKET_AUDIENCE", "SKYMP:production:one"],
      ["GAME_TICKET_AUDIENCE", "skymp:production:other-server"],
      ["GAME_TICKET_TTL_SECONDS", ""],
      ["GAME_TICKET_TTL_SECONDS", "61"],
      ["GAME_TICKET_TTL_SECONDS", "0"],
    ]) {
      expect(() => loadConfig(productionEnv({ [key]: value }))).toThrow("configuration_invalid");
    }
  });

  it("loads bounded password recovery queue policy and requires it in production", () => {
    expect(loadConfig(productionEnv()).accountRecovery).toEqual({
      queueCapacity: 1_000, requestLifetimeSeconds: 900,
      globalAdmissionLimit: 200, globalAdmissionWindowSeconds: 60,
      batchSize: 8, concurrency: 2, dispatchIntervalMs: 1_000,
    });
    expect(() => loadConfig(productionEnv({ PASSWORD_RECOVERY_QUEUE_CAPACITY: "" })))
      .toThrow("configuration_invalid");
  });

  it.each([
    ["PASSWORD_RECOVERY_QUEUE_CAPACITY", "99"],
    ["PASSWORD_RECOVERY_REQUEST_TTL_SECONDS", "3601"],
    ["PASSWORD_RECOVERY_GLOBAL_LIMIT", "9"],
    ["PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS", "301"],
    ["PASSWORD_RECOVERY_BATCH_SIZE", "0"],
    ["PASSWORD_RECOVERY_WORKER_CONCURRENCY", "5"],
    ["PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS", "999"],
  ])("rejects out-of-bounds recovery config %s=%s", (key, value) => {
    expect(() => loadConfig(productionEnv({ [key]: value }))).toThrow("configuration_invalid");
  });

  it("rejects recovery concurrency above its batch size", () => {
    expect(() => loadConfig(productionEnv({
      PASSWORD_RECOVERY_BATCH_SIZE: "1", PASSWORD_RECOVERY_WORKER_CONCURRENCY: "2",
    }))).toThrow("configuration_invalid");
  });

  it("loads bounded Argon2 defaults and explicit deployment policy", () => {
    expect(loadConfig({ NODE_ENV: "test" }).passwordHashing).toEqual({
      memoryCost: 65_536,
      timeCost: 3,
      parallelism: 1,
    });
    expect(loadConfig(productionEnv({
      ARGON2_MEMORY_COST_KIB: "19456",
      ARGON2_TIME_COST: "2",
      ARGON2_PARALLELISM: "1",
    })).passwordHashing).toEqual({
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
  });

  it.each([
    ["ARGON2_MEMORY_COST_KIB", "19455"],
    ["ARGON2_MEMORY_COST_KIB", "131073"],
    ["ARGON2_TIME_COST", "1"],
    ["ARGON2_TIME_COST", "6"],
    ["ARGON2_PARALLELISM", "0"],
    ["ARGON2_PARALLELISM", "5"],
    ["ARGON2_TIME_COST", "2.5"],
  ])("rejects out-of-bounds password hashing config %s=%s", (key, value) => {
    expect(() => loadConfig(productionEnv({ [key]: value }))).toThrow("configuration_invalid");
  });

  it.each([
    "REDIS_URL",
    "SKYMP_CHANNEL_KEYS_FILE",
    "SKYMP_SERVER_KEYS_FILE",
    "SKYMP_OPERATOR_KEYS_FILE",
    "SKYMP_HMAC_CLOCK_SKEW_SECONDS",
    "SKYMP_NONCE_TTL_SECONDS",
    "DATABASE_CA_CERT_PATH",
  ])("rejects production when %s is missing without echoing secrets", (key) => {
    expect(() => loadConfig(productionEnv({ [key]: "" }))).toThrow(
      "configuration_invalid",
    );
  });

  it("rejects an unknown NODE_ENV", () => {
    expect(() => loadConfig(productionEnv({ NODE_ENV: "staging" }))).toThrow(
      "configuration_invalid",
    );
  });

  it("accepts exactly 30 seconds of clock skew and 120 seconds of nonce TTL", () => {
    expect(() => loadConfig(productionEnv())).not.toThrow();
    expect(() => loadConfig(productionEnv({ SKYMP_HMAC_CLOCK_SKEW_SECONDS: "31" }))).toThrow(
      "configuration_invalid",
    );
    expect(() => loadConfig(productionEnv({ SKYMP_NONCE_TTL_SECONDS: "120" }))).not.toThrow();
    expect(() => loadConfig(productionEnv({ SKYMP_NONCE_TTL_SECONDS: "121" }))).toThrow(
      "configuration_invalid",
    );
  });

  it("rejects non-TLS Redis, relative key paths, and repository key paths", () => {
    expect(() => loadConfig(productionEnv({ REDIS_URL: "redis://127.0.0.1:6379" }))).toThrow(
      "configuration_invalid",
    );
    expect(() => loadConfig(productionEnv({ SKYMP_SERVER_KEYS_FILE: "keys.json" }))).toThrow(
      "configuration_invalid",
    );
    expect(() =>
      loadConfig(
        productionEnv({
          SKYMP_CHANNEL_KEYS_FILE: path.join(repositoryRoot, "keys.json"),
        }),
      ),
    ).toThrow("configuration_invalid");
    expect(() => loadConfig(productionEnv({
      DATABASE_CA_CERT_PATH: path.join(repositoryRoot, "database-ca.pem"),
    }))).toThrow("configuration_invalid");
  });

  it("rejects repository and backend key paths regardless of the launch directory", () => {
    const originalWorkingDirectory = process.cwd();
    process.chdir(path.join(backendRoot, "tests"));

    try {
      expect(() =>
        loadConfig(
          productionEnv({
            SKYMP_SERVER_KEYS_FILE: path.join(repositoryRoot, "server-keys.json"),
          }),
        ),
      ).toThrow("configuration_invalid");
      expect(() =>
        loadConfig(
          productionEnv({
            SKYMP_CHANNEL_KEYS_FILE: path.join(backendRoot, "channel-keys.json"),
          }),
        ),
      ).toThrow("configuration_invalid");
      expect(() =>
        loadConfig(
          productionEnv({
            SKYMP_SERVER_KEYS_FILE: path.join(externalKeyDirectory, "server-keys.json"),
            SKYMP_CHANNEL_KEYS_FILE: path.join(externalKeyDirectory, "channel-keys.json"),
          }),
        ),
      ).not.toThrow();
    } finally {
      process.chdir(originalWorkingDirectory);
    }
  });

  it("never includes supplied values or key paths in configuration errors", () => {
    const suppliedRedisUrl = "rediss://private-redis.example.test:6380";
    const suppliedKeyPath = "C:\\private-secrets\\channel-key-material.json";

    try {
      loadConfig(
        productionEnv({
          REDIS_URL: suppliedRedisUrl,
          SKYMP_CHANNEL_KEYS_FILE: suppliedKeyPath,
          SKYMP_HMAC_CLOCK_SKEW_SECONDS: "31",
        }),
      );
      throw new Error("expected configuration validation to throw");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toBe("configuration_invalid");
      expect(message).not.toContain(suppliedRedisUrl);
      expect(message).not.toContain(suppliedKeyPath);
      expect(message).not.toContain(secretValue);
    }
  });
});
