import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/app.js";
import { createPasswordService } from "../src/security/passwords.js";

describe("backend boundary", () => {
  it("rejects production configuration without required secrets", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      "configuration_invalid",
    );
  });

  it("rejects an unknown NODE_ENV instead of using development defaults", () => {
    expect(() => loadConfig({ NODE_ENV: "prod" })).toThrow("configuration_invalid");
  });

  it("rejects a missing NODE_ENV", () => {
    expect(() => loadConfig({})).toThrow("configuration_invalid");
  });

  it("rejects a production public origin outside the approved API domain", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        PORT: "3000",
        PUBLIC_ORIGIN: "https://api.example.com",
        WEBSITE_ORIGIN: "https://kingdomsofveloria.com",
        DATABASE_URL: "mysql://account-api:password@db.example.com/account_api",
        TOKEN_PEPPER: "test-token-pepper",
        COOKIE_SECRET: "test-cookie-secret",
        SMTP_URL: "smtps://smtp.example.com",
        BREACHED_PASSWORD_API: "https://api.pwnedpasswords.com",
      }),
    ).toThrow("configuration_invalid");
  });

  it.each([
    ["short token pepper", { TOKEN_PEPPER: "short" }],
    ["blank Seven Edicts version", { SEVEN_EDICTS_VERSION: " " }],
    ["blank SMTP sender", { SMTP_FROM: " " }],
    ["blank trusted proxies", { TRUSTED_PROXY_CIDRS: " " }],
    ["blanket proxy trust", { TRUSTED_PROXY_CIDRS: "0.0.0.0/0" }],
    ["malformed proxy CIDR", { TRUSTED_PROXY_CIDRS: "10.0.0.0/99" }],
    ["unapproved website origin", { WEBSITE_ORIGIN: "https://kingdomsofveloria.com.evil.test" }],
    ["missing web-session lifetime", { WEB_SESSION_TTL_SECONDS: undefined }],
    ["short web-session lifetime", { WEB_SESSION_TTL_SECONDS: "299" }],
    ["long web-session lifetime", { WEB_SESSION_TTL_SECONDS: "86401" }],
    ["missing launcher access lifetime", { LAUNCHER_ACCESS_TTL_SECONDS: undefined }],
    ["long launcher access lifetime", { LAUNCHER_ACCESS_TTL_SECONDS: "901" }],
    ["missing launcher refresh lifetime", { LAUNCHER_REFRESH_TTL_SECONDS: undefined }],
    ["long launcher refresh lifetime", { LAUNCHER_REFRESH_TTL_SECONDS: "2592001" }],
  ])("rejects production configuration with %s", (_label, override) => {
    const valid = {
      NODE_ENV: "production",
      PORT: "3000",
      PUBLIC_ORIGIN: "https://api.kingdomsofveloria.com",
      WEBSITE_ORIGIN: "https://kingdomsofveloria.com",
      DATABASE_URL: "mysql://account-api:password@db.example.com/account_api",
      DATABASE_CA_CERT_PATH: "C:\\external\\database-ca.pem",
      TOKEN_PEPPER: "synthetic-token-pepper-that-is-at-least-thirty-two-bytes",
      COOKIE_SECRET: "synthetic-cookie-secret",
      SMTP_URL: "smtps://smtp.example.com",
      SMTP_FROM: "no-reply@kingdomsofveloria.com",
      BREACHED_PASSWORD_API: "https://api.pwnedpasswords.com",
      SEVEN_EDICTS_VERSION: "seven-edicts-v1",
      TRUSTED_PROXY_CIDRS: "10.0.0.0/8",
      REDIS_URL: "rediss://cache.example.test:6380",
      SKYMP_SERVER_KEYS_FILE: "C:\\external\\server-keys.json",
      SKYMP_CHANNEL_KEYS_FILE: "C:\\external\\channel-keys.json",
      SKYMP_HMAC_CLOCK_SKEW_SECONDS: "30",
      SKYMP_NONCE_TTL_SECONDS: "120",
      WEB_SESSION_TTL_SECONDS: "28800",
      LAUNCHER_ACCESS_TTL_SECONDS: "900",
      LAUNCHER_REFRESH_TTL_SECONDS: "2592000",
      PASSWORD_RECOVERY_QUEUE_CAPACITY: "1000",
      PASSWORD_RECOVERY_REQUEST_TTL_SECONDS: "900",
      PASSWORD_RECOVERY_GLOBAL_LIMIT: "200",
      PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS: "60",
      PASSWORD_RECOVERY_BATCH_SIZE: "8",
      PASSWORD_RECOVERY_WORKER_CONCURRENCY: "2",
      PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS: "1000",
      ...override,
    };
    expect(() => loadConfig(valid)).toThrow("configuration_invalid");
  });

  it("serves a dependency-neutral health response", async () => {
    const app = await buildApp({ mode: "test" });
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    await app.close();
  });

  it("exposes the exact immutable password service supplied at composition", async () => {
    const passwordService = createPasswordService({
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    let decoratedService: unknown;
    const app = await buildApp({
      mode: "test",
      passwordService,
      registerRoutes: (configuredApp) => {
        decoratedService = configuredApp.passwordService;
      },
    });

    expect(Object.isFrozen(passwordService)).toBe(true);
    expect(decoratedService).toBe(passwordService);
    await app.close();
  });
});
