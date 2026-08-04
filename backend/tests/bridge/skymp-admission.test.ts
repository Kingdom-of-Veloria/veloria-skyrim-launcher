import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type {
  AuthenticatedSkyMpServer,
  SkyMpServerMetadata,
  SkyMpServerMetadataProvider,
} from "../../src/bridge/security/hmac.js";
import type { ServerKeyProvider } from "../../src/bridge/security/server-keys.js";
import type { RedisStore } from "../../src/redis/redis-store.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1_000));
const serverId = "01989c10-0000-7000-8000-000000000001";
const otherServerId = "01989c10-0000-7000-8000-000000000002";
const bindingId = "01989c10-0000-7000-8000-000000000101";
const characterId = "01989c10-0000-7000-8000-000000000201";
const eventStreamId = "01989c10-0000-7000-8000-000000000301";
const secret = Buffer.from("task4-route-secret-32-bytes-long!", "utf8");
const ticket = Buffer.alloc(32, 0x41).toString("base64url");

type AdmissionResult = {
  bindingId: string;
  character: { id: string; displayName: string };
  expiresAt: string;
  eventStreamId: string;
};

type AdmissionInput = {
  ticket: string;
  actorReference: string;
  server: AuthenticatedSkyMpServer;
};

type CloseInput = {
  bindingId: string;
  server: AuthenticatedSkyMpServer;
};

class SyntheticAdmissionError extends Error {
  constructor(readonly code: "admission_denied" | "admission_unavailable" | "connection_not_found") {
    super(code);
  }
}

function metadata(options: Partial<SkyMpServerMetadata> = {}): SkyMpServerMetadata {
  return {
    id: serverId,
    environment: "test",
    status: "active",
    publicName: "Synthetic SkyMP",
    currentKeyVersion: "v1",
    nextKeyVersion: null,
    capabilities: ["admission"],
    ...options,
  };
}

function providers(server: SkyMpServerMetadata): {
  serverKeys: ServerKeyProvider;
  servers: SkyMpServerMetadataProvider;
} {
  return {
    serverKeys: {
      async getServerKeys(requestedServerId) {
        return requestedServerId === server.id
          ? { serverId: server.id, current: { version: "v1", secret } }
          : null;
      },
    },
    servers: {
      async findServerById(requestedServerId) {
        return requestedServerId === server.id ? server : null;
      },
    },
  };
}

function authHeaders(body: Buffer, url: string, nonce: string, requestedServerId = serverId) {
  const bodyDigest = createHash("sha256").update(body).digest("hex");
  const canonical = [
    "KOV-HMAC-V1", "POST", url, bodyDigest, timestamp, nonce, requestedServerId, "v1",
  ].join("\n");
  return {
    "content-type": "application/json",
    "x-kov-server-id": requestedServerId,
    "x-kov-key-version": "v1",
    "x-kov-timestamp": timestamp,
    "x-kov-nonce": nonce,
    "x-kov-signature": createHmac("sha256", secret).update(canonical, "utf8").digest("base64url"),
  };
}

function body(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

async function appFor(service: {
  consume(input: AdmissionInput): Promise<AdmissionResult>;
  close(input: CloseInput): Promise<void>;
}, server = metadata()) {
  return buildApp({
    mode: "test",
    dependencies: { clock: { now: () => new Date(now) } },
    skyMpAuthentication: providers(server),
    skyMpAdmission: service,
  } as never);
}

function successfulService(overrides: Partial<{
  consume(input: AdmissionInput): Promise<AdmissionResult>;
  close(input: CloseInput): Promise<void>;
}> = {}) {
  return {
    async consume(): Promise<AdmissionResult> {
      return {
        bindingId,
        character: { id: characterId, displayName: "River of Ash" },
        expiresAt: "2026-08-04T12:01:00.000Z",
        eventStreamId,
      };
    },
    async close(): Promise<void> {},
    ...overrides,
  };
}

describe("SkyMP admission routes", () => {
  it("returns only the exact safe admission response and trusted HMAC context", async () => {
    let observed: AdmissionInput | undefined;
    const app = await appFor(successfulService({
      async consume(input) {
        observed = input;
        return successfulService().consume(input);
      },
    }));
    const requestBody = body({ ticket, actorReference: "actor:river-01" });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "task4-success-nonce-0001"),
      payload: requestBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      bindingId,
      character: { id: characterId, displayName: "River of Ash" },
      expiresAt: "2026-08-04T12:01:00.000Z",
      eventStreamId,
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers.location).toBeUndefined();
    expect(observed).toMatchObject({
      ticket,
      actorReference: "actor:river-01",
      server: {
        id: serverId,
        environment: "test",
        capabilities: ["admission"],
        keyVersion: "v1",
        requestTimestamp: now,
      },
    });
    expect(observed?.server.nonceDigest).toEqual(createHash("sha256").update("task4-success-nonce-0001").digest());
    expect(observed?.server.requestDigest).toEqual(createHash("sha256").update(requestBody).digest());
    expect(JSON.stringify(observed?.server)).not.toContain("nonceDigest");
    expect(JSON.stringify(observed?.server)).not.toContain("requestDigest");
    await app.close();
  });

  it.each([
    ["unknown field", { ticket, actorReference: "actor:river-01", audience: "skymp:test:veloria-one" }],
    ["missing ticket", { actorReference: "actor:river-01" }],
    ["malformed ticket", { ticket: "not-an-opaque-ticket", actorReference: "actor:river-01" }],
    ["missing actor reference", { ticket }],
    ["unsafe actor reference", { ticket, actorReference: "actor\nreference" }],
  ])("rejects an exact-schema violation: %s", async (_label, payload) => {
    let calls = 0;
    const app = await appFor(successfulService({ async consume(input) { calls += 1; return successfulService().consume(input); } }));
    const requestBody = body(payload);
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", `schema-nonce-${calls}-${String(_label).replaceAll(" ", "-")}-0001`),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ code: "request_invalid" });
    expect(response.body).not.toContain(ticket);
    expect(calls).toBe(0);
    await app.close();
  });

  it("enforces an 8 KiB body limit without reflecting the ticket", async () => {
    const app = await appFor(successfulService());
    const requestBody = body({ ticket, actorReference: `actor:${"a".repeat(8_192)}` });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "oversized-admission-nonce-0001"),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ code: "request_too_large" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).not.toContain(ticket);
    await app.close();
  });

  it("preserves Task 3 authentication-unavailable semantics when Redis fails", async () => {
    const unavailableRedis: RedisStore = {
      async setIfAbsent() { throw new Error("synthetic_redis_unavailable"); },
      async get() { return null; },
      async delete() {},
      async ping() { return false; },
      async close() {},
    };
    const service = successfulService();
    const app = await buildApp({
      mode: "test",
      dependencies: { clock: { now: () => new Date(now) }, redis: unavailableRedis },
      skyMpAuthentication: providers(metadata()),
      skyMpAdmission: service,
    });
    const requestBody = body({ ticket, actorReference: "actor:redis-unavailable" });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "redis-unavailable-nonce-0001"),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("preserves Task 3 invalid-body semantics after authenticating exact malformed JSON bytes", async () => {
    const app = await appFor(successfulService());
    const requestBody = Buffer.from("{malformed", "utf8");
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "malformed-json-nonce-0001"),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ code: "invalid_body" });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it.each([
    ["unsigned", {}],
    ["bad signature", { signed: true, badSignature: true }],
  ])("authenticates %s unsupported media before applying JSON semantics", async (_label, options) => {
    const app = await appFor(successfulService());
    const requestBody = Buffer.from("synthetic-image-bytes", "utf8");
    const signedHeaders = options.signed
      ? authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", `unsupported-${_label.replaceAll(" ", "-")}-nonce-0001`)
      : {};
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: {
        ...signedHeaders,
        "content-type": "image/png",
        ...(options.badSignature ? { "x-kov-signature": Buffer.alloc(32, 0x7f).toString("base64url") } : {}),
      },
      payload: requestBody,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    await app.close();
  });

  it("returns unsupported_media_type only after valid HMAC authentication", async () => {
    const app = await appFor(successfulService());
    const requestBody = Buffer.from("synthetic-image-bytes", "utf8");
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: {
        ...authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "unsupported-signed-nonce-0001"),
        "content-type": "image/png",
      },
      payload: requestBody,
    });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ code: "unsupported_media_type" });
    await app.close();
  });

  it.each(["application/problem+json", "application/json; charset=utf-16"])(
    "rejects validly signed non-canonical JSON media %s",
    async (contentType) => {
      const app = await appFor(successfulService());
      const requestBody = body({ ticket, actorReference: "actor:media-type" });
      const response = await app.inject({
        method: "POST",
        url: "/internal/skymp/v1/admissions/consume",
        headers: {
          ...authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", `media-${contentType.length}-nonce-0001`),
          "content-type": contentType,
        },
        payload: requestBody,
      });
      expect(response.statusCode).toBe(415);
      expect(response.json()).toEqual({ code: "unsupported_media_type" });
      await app.close();
    },
  );

  it.each([
    "wrong_audience",
    "wrong_environment",
    "wrong_server",
    "disabled_character",
    "unverified_character",
    "unready_character",
    "expired_ticket",
    "consumed_ticket",
  ])("returns one redacted denial for %s", async (reason) => {
    const reasonTicket = createHash("sha256").update(reason).digest().toString("base64url");
    const app = await appFor(successfulService({
      async consume() { throw new SyntheticAdmissionError("admission_denied"); },
    }));
    const requestBody = body({ ticket: reasonTicket, actorReference: "actor:denied-01" });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", `denied-${reason}-nonce-0001`),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "admission_denied" });
    expect(response.body).not.toContain(reasonTicket);
    expect(response.body).not.toContain(reason);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("denies a server without the admission capability before service execution", async () => {
    let calls = 0;
    const app = await appFor(successfulService({ async consume(input) { calls += 1; return successfulService().consume(input); } }), metadata({ capabilities: ["actions"] }));
    const requestBody = body({ ticket, actorReference: "actor:no-capability" });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", "capability-denial-nonce-0001"),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "admission_denied" });
    expect(calls).toBe(0);
    await app.close();
  });

  it.each([
    metadata({ environment: "development" }),
    metadata({ status: "disabled" }),
  ])("fails HMAC authentication for a disabled or wrong-environment server", async (server) => {
    const app = await appFor(successfulService(), server);
    const requestBody = body({ ticket, actorReference: "actor:unauthenticated" });
    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/admissions/consume",
      headers: authHeaders(requestBody, "/internal/skymp/v1/admissions/consume", `server-auth-${server.environment}-${server.status}-0001`),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("closes an owned binding idempotently with the same response", async () => {
    const closes: CloseInput[] = [];
    const app = await appFor(successfulService({ async close(input) { closes.push(input); } }));
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = body({});
    const responses = [];
    for (const nonce of ["close-idempotent-nonce-0001", "close-idempotent-nonce-0002"]) {
      responses.push(await app.inject({
        method: "POST", url, headers: authHeaders(requestBody, url, nonce), payload: requestBody,
      }));
    }
    expect(responses.map((response) => [response.statusCode, response.json()])).toEqual([
      [200, { closed: true }],
      [200, { closed: true }],
    ]);
    expect(responses.every((response) => response.headers["cache-control"] === "no-store")).toBe(true);
    expect(closes).toHaveLength(2);
    expect(closes[0]).toMatchObject({ bindingId, server: { id: serverId } });
    await app.close();
  });

  it("does not reveal a binding owned by another server", async () => {
    const app = await appFor(successfulService({
      async close() { throw new SyntheticAdmissionError("connection_not_found"); },
    }));
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = body({});
    const response = await app.inject({
      method: "POST",
      url,
      headers: authHeaders(requestBody, url, "foreign-close-nonce-0001", otherServerId),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    expect(response.body).not.toContain(bindingId);
    await app.close();
  });
});
