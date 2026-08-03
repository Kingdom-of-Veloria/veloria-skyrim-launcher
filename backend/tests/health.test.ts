import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildApp } from "../src/app.js";

describe("backend boundary", () => {
  it("rejects production configuration without required secrets", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(
      "configuration_invalid",
    );
  });

  it("serves a dependency-neutral health response", async () => {
    const app = await buildApp({ mode: "test" });
    const response = await app.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    await app.close();
  });
});
