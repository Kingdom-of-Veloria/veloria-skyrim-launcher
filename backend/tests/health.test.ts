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
