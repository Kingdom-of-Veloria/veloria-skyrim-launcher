import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

async function sourceApp(trustedProxyCidrs: readonly string[]) {
  return buildApp({
    mode: "test",
    trustedProxyCidrs,
    registerRoutes: (app) => {
      app.get("/test/source", async (request) => ({ source: request.ip }));
    },
  });
}

describe("production source attribution", () => {
  it("ignores forwarded identity from an untrusted peer", async () => {
    const app = await sourceApp(["10.0.0.0/8"]);
    const response = await app.inject({
      method: "GET",
      url: "/test/source",
      remoteAddress: "203.0.113.40",
      headers: { "x-forwarded-for": "198.51.100.20" },
    });

    expect(response.json()).toEqual({ source: "203.0.113.40" });
    await app.close();
  });

  it("accepts one forwarded client only from the configured proxy subnet", async () => {
    const app = await sourceApp(["10.0.0.0/8"]);
    const response = await app.inject({
      method: "GET",
      url: "/test/source",
      remoteAddress: "10.1.2.3",
      headers: { "x-forwarded-for": "198.51.100.20" },
    });

    expect(response.json()).toEqual({ source: "198.51.100.20" });
    await app.close();
  });

  it("stops at the nearest untrusted hop instead of accepting a spoofed leftmost address", async () => {
    const app = await sourceApp(["10.0.0.0/8"]);
    const response = await app.inject({
      method: "GET",
      url: "/test/source",
      remoteAddress: "10.1.2.3",
      headers: { "x-forwarded-for": "203.0.113.99, 198.51.100.20" },
    });

    expect(response.json()).toEqual({ source: "198.51.100.20" });
    await app.close();
  });
});
