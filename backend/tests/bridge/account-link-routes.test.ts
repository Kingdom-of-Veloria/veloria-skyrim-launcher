import { createHash, createHmac } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { AccountLinkService } from "../../src/bridge/admission/account-link-service.js";
import type { SkyMpServerMetadata } from "../../src/bridge/security/hmac.js";
import { registerWebSecurity } from "../../src/plugins/web-security.js";
import { registerLauncherSkyMpAdmissionApprovalRoute } from "../../src/routes/auth/launcher-skymp-admission-approval.js";
import { registerWebSkyMpAdmissionApprovalRoute } from "../../src/routes/auth/skymp-admission-approval.js";
import { AccountLinkError } from "../../src/bridge/admission/account-link-service.js";
import { WebSessionError } from "../../src/services/web-sessions.js";
import type { RedisStore } from "../../src/redis/redis-store.js";

const now = new Date("2026-08-09T14:00:00.000Z");
const serverId = "01900000-0000-7000-8000-000000003001";
const accountId = "01900000-0000-7000-8000-000000003002";
const secret = Buffer.alloc(32, 0x55);
const deviceCode = Buffer.alloc(32, 0x41).toString("base64url");
const accessToken = Buffer.alloc(32, 0x42).toString("base64url");

function service(): AccountLinkService {
  return {
    async create() {
      return {
        schemaVersion: 1,
        challengeId: "01900000-0000-7000-8000-000000003003",
        deviceCode,
        userCode: "KOV7-M2PX",
        verificationUri: "https://account.kingdomsofveloria.com/link-game",
        expiresAt: "2026-08-09T14:01:00.000Z",
      };
    },
    async approve() { return { schemaVersion: 1, status: "approved" }; },
    async redeem() { return { schemaVersion: 1, status: "pending", retryAfterMs: 1_000 }; },
  };
}

function authHeaders(body: Buffer, target: string, nonce: string) {
  const timestamp = String(Math.floor(now.getTime() / 1_000));
  const canonical = [
    "KOV-HMAC-V1", "POST", target, createHash("sha256").update(body).digest("hex"),
    timestamp, nonce, serverId, "v1",
  ].join("\n");
  return {
    "content-type": "application/json",
    "x-kov-server-id": serverId,
    "x-kov-key-version": "v1",
    "x-kov-timestamp": timestamp,
    "x-kov-nonce": nonce,
    "x-kov-signature": createHmac("sha256", secret).update(canonical).digest("base64url"),
  };
}

async function internalApp() {
  const metadata: SkyMpServerMetadata = {
    id: serverId, environment: "test", status: "active", publicName: "Route Test",
    currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["admission"],
  };
  return buildApp({
    mode: "test",
    dependencies: { clock: { now: () => new Date(now) } },
    skyMpAuthentication: {
      serverKeys: { async getServerKeys(id) { return id === serverId ? { serverId, current: { version: "v1", secret } } : null; } },
      servers: { async findServerById(id) { return id === serverId ? metadata : null; } },
    },
    accountLinkAdmission: { service: service() },
  });
}

describe("account-link routes", () => {
  it("creates and polls challenges only through authenticated SkyMP requests", async () => {
    const app = await internalApp();
    const createTarget = "/internal/skymp/v1/admission-challenges";
    const createBody = Buffer.from(JSON.stringify({ schemaVersion: 1, connectionGuid: "76561198000000001" }));
    const created = await app.inject({
      method: "POST", url: createTarget,
      headers: authHeaders(createBody, createTarget, "account-link-route-create-0001"), payload: createBody,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ userCode: "KOV7-M2PX", deviceCode });
    expect(created.headers["cache-control"]).toBe("no-store");

    const redeemTarget = "/internal/skymp/v1/admission-challenges/redeem";
    const redeemBody = Buffer.from(JSON.stringify({
      schemaVersion: 1, deviceCode, connectionGuid: "76561198000000001", actorReference: "actor:route-test",
    }));
    const pending = await app.inject({
      method: "POST", url: redeemTarget,
      headers: authHeaders(redeemBody, redeemTarget, "account-link-route-redeem-0001"), payload: redeemBody,
    });
    expect(pending.statusCode).toBe(202);
    expect(pending.json()).toEqual({ schemaVersion: 1, status: "pending", retryAfterMs: 1_000 });
    expect((await app.inject({ method: "POST", url: createTarget, payload: createBody })).statusCode).toBe(401);
    const invalidBody = Buffer.from(JSON.stringify({
      schemaVersion: 1, connectionGuid: "76561198000000001", accountId,
    }));
    const invalid = await app.inject({
      method: "POST", url: createTarget,
      headers: authHeaders(invalidBody, createTarget, "account-link-route-invalid-0001"), payload: invalidBody,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ code: "request_invalid" });
    expect(invalid.body).not.toContain(accountId);
    await app.close();
  });

  it("requires the web session, exact origin, and CSRF token for approval", async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const allowedOrigins = await registerWebSecurity(app, { mode: "test", websiteOrigins: ["https://kingdomsofveloria.com"] });
    let approvedAccount: string | undefined;
    const accountLink = service();
    await registerWebSkyMpAdmissionApprovalRoute(app, {
      service: { ...accountLink, async approve(input) { approvedAccount = input.accountId; return accountLink.approve(input); } },
      sessions: {
        async authorizeMutation(sessionToken: string, csrf: string) {
          if (sessionToken !== "web-session" || csrf !== "csrf-token") throw new Error("invalid_test_session");
          return { accountId, account: {}, csrfDigest: Buffer.alloc(32), expiresAt: new Date() } as never;
        },
      } as never,
      allowedOrigins,
    });
    const response = await app.inject({
      method: "POST", url: "/auth/skymp/admission-challenges/approve",
      headers: {
        origin: "https://kingdomsofveloria.com", "content-type": "application/json",
        cookie: "veloria_session=web-session", "x-csrf-token": "csrf-token",
      },
      payload: { userCode: "KOV7-M2PX" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ schemaVersion: 1, status: "approved" });
    expect(approvedAccount).toBe(accountId);
    const csrfRejectedApp = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const csrfOrigins = await registerWebSecurity(csrfRejectedApp, { mode: "test", websiteOrigins: ["https://kingdomsofveloria.com"] });
    await registerWebSkyMpAdmissionApprovalRoute(csrfRejectedApp, {
      service: service(),
      sessions: { async authorizeMutation() { throw new WebSessionError("csrf_invalid"); } } as never,
      allowedOrigins: csrfOrigins,
    });
    const rejected = await csrfRejectedApp.inject({
      method: "POST", url: "/auth/skymp/admission-challenges/approve",
      headers: { origin: "https://kingdomsofveloria.com", cookie: "veloria_session=web-session", "x-csrf-token": "wrong" },
      payload: { userCode: "KOV7-M2PX" },
    });
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json()).toEqual({ error: "csrf_invalid" });
    await csrfRejectedApp.close();
    await app.close();
  });

  it("accepts launcher approval only after bearer-token authorization", async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    await registerLauncherSkyMpAdmissionApprovalRoute(app, {
      service: service(),
      access: { async authorize(token) { if (token !== accessToken) throw new Error("bad_token"); return accountId; } },
    });
    const unauthorized = await app.inject({
      method: "POST", url: "/auth/launcher/skymp-admission/approve", payload: { userCode: "KOV7-M2PX" },
    });
    expect(unauthorized.statusCode).toBe(401);
    const malformed = await app.inject({
      method: "POST", url: "/auth/launcher/skymp-admission/approve",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" }, payload: "{malformed",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: "request_invalid" });
    const approved = await app.inject({
      method: "POST", url: "/auth/launcher/skymp-admission/approve",
      headers: { authorization: `Bearer ${accessToken}` }, payload: { userCode: "KOV7-M2PX" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toEqual({ schemaVersion: 1, status: "approved" });
    const wrongTokenApp = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    await registerLauncherSkyMpAdmissionApprovalRoute(wrongTokenApp, {
      service: service(), access: { async authorize() { throw new AccountLinkError("challenge_denied"); } },
    });
    const wrong = await wrongTokenApp.inject({
      method: "POST", url: "/auth/launcher/skymp-admission/approve",
      headers: { authorization: `Bearer ${accessToken}` }, payload: { userCode: "KOV7-M2PX" },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: "authentication_failed" });
    await wrongTokenApp.close();
    await app.close();
  });

  it("fails closed when HMAC nonce storage is unavailable", async () => {
    const unavailable: RedisStore = {
      async setIfAbsent() { throw new Error("redis_unavailable"); }, async get() { return null; },
      async delete() {}, async ping() { return false; }, async close() {},
    };
    const metadata: SkyMpServerMetadata = {
      id: serverId, environment: "test", status: "active", publicName: "Route Test",
      currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["admission"],
    };
    const app = await buildApp({
      mode: "test", dependencies: { clock: { now: () => new Date(now) }, redis: unavailable },
      skyMpAuthentication: {
        serverKeys: { async getServerKeys() { return { serverId, current: { version: "v1", secret } }; } },
        servers: { async findServerById() { return metadata; } },
      },
      accountLinkAdmission: { service: service() },
    });
    const target = "/internal/skymp/v1/admission-challenges";
    const body = Buffer.from(JSON.stringify({ schemaVersion: 1, connectionGuid: "76561198000000001" }));
    const response = await app.inject({ method: "POST", url: target, headers: authHeaders(body, target, "redis-down-nonce-0001"), payload: body });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    await app.close();
  });
});
