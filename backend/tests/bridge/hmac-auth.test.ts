import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { RedisStore } from "../../src/redis/redis-store.js";
import {
  FileServerKeyProvider,
  type ServerKeyProvider,
} from "../../src/bridge/security/server-keys.js";
import {
  SkyMpAuthenticationError,
  type SkyMpServerMetadata,
  type SkyMpServerMetadataProvider,
  verifySkyMpRequest,
} from "../../src/bridge/security/hmac.js";
import { rawBodyDigestPlugin } from "../../src/plugins/raw-body-digest.js";
import { skyMpAuthPlugin } from "../../src/plugins/skymp-auth.js";
import { buildApp } from "../../src/app.js";

const serverId = "01989bf2-0000-7000-8000-000000000001";
const currentSecret = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const nextSecret = Buffer.from("fedcba9876543210fedcba9876543210", "utf8");
const fixedNow = new Date("2026-08-03T00:00:00.000Z");
const timestamp = String(Math.floor(fixedNow.getTime() / 1_000));
const rawBody = Buffer.from('{"message":"Velória ⚔","count":2}', "utf8");
const normalizedTarget = "/secure?a=1&b=2";
const tempDirectories: string[] = [];

class TestRedis implements RedisStore {
  readonly keys = new Set<string>();
  async setIfAbsent(key: string): Promise<boolean> {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    return true;
  }
  async get(key: string): Promise<string | null> { return this.keys.has(key) ? "used" : null; }
  async delete(key: string): Promise<void> { this.keys.delete(key); }
  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> { this.keys.clear(); }
}

const activeServer: SkyMpServerMetadata = {
  id: serverId,
  environment: "test",
  status: "active",
  publicName: "Synthetic SkyMP",
  currentKeyVersion: "v1",
  nextKeyVersion: "v2",
  capabilities: ["admission", "actions"],
};

const keys: ServerKeyProvider = {
  async getServerKeys(requestedServerId) {
    if (requestedServerId !== serverId) return null;
    return {
      serverId,
      current: { version: "v1", secret: currentSecret },
      next: { version: "v2", secret: nextSecret },
    };
  },
};

function servers(metadata: SkyMpServerMetadata | null = activeServer): SkyMpServerMetadataProvider {
  return { async findServerById(requestedServerId) {
    return metadata?.id === requestedServerId ? metadata : null;
  } };
}

function signatureFor(options: {
  method?: string;
  target?: string;
  body?: Buffer;
  requestTimestamp?: string;
  nonce?: string;
  requestedServerId?: string;
  keyVersion?: string;
  secret?: Buffer;
} = {}): string {
  const method = options.method ?? "POST";
  const target = options.target ?? normalizedTarget;
  const body = options.body ?? rawBody;
  const requestTimestamp = options.requestTimestamp ?? timestamp;
  const nonce = options.nonce ?? "nonce-0123456789abcdef";
  const requestedServerId = options.requestedServerId ?? serverId;
  const keyVersion = options.keyVersion ?? "v1";
  // The body SHA-256 is intentionally derived independently of production canonicalization.
  const bodySha256 = createHash("sha256").update(body).digest("hex");
  const canonical = [
    "KOV-HMAC-V1", method.toUpperCase(), target, bodySha256, requestTimestamp,
    nonce, requestedServerId, keyVersion,
  ].join("\n");
  return createHmac("sha256", options.secret ?? currentSecret)
    .update(canonical, "utf8")
    .digest("base64url");
}

function request(options: {
  method?: string;
  target?: string;
  body?: Buffer;
  requestTimestamp?: string;
  nonce?: string;
  requestedServerId?: string;
  keyVersion?: string;
  signature?: string | string[];
  omittedHeader?: string;
  metadata?: SkyMpServerMetadata | null;
  keyProvider?: ServerKeyProvider;
  redis?: RedisStore;
} = {}) {
  const nonce = options.nonce ?? "nonce-0123456789abcdef";
  const requestTimestamp = options.requestTimestamp ?? timestamp;
  const requestedServerId = options.requestedServerId ?? serverId;
  const keyVersion = options.keyVersion ?? "v1";
  const headers: Record<string, string | string[] | undefined> = {
    "x-kov-server-id": requestedServerId,
    "x-kov-key-version": keyVersion,
    "x-kov-timestamp": requestTimestamp,
    "x-kov-nonce": nonce,
    "x-kov-signature": options.signature ?? signatureFor({
      method: options.method,
      target: options.target,
      body: options.body,
      requestTimestamp,
      nonce,
      requestedServerId,
      keyVersion,
      secret: keyVersion === "v2" ? nextSecret : currentSecret,
    }),
  };
  if (options.omittedHeader) delete headers[options.omittedHeader];
  return {
    method: options.method ?? "POST",
    target: options.target ?? normalizedTarget,
    rawBody: options.body ?? rawBody,
    headers,
    clock: { now: () => fixedNow },
    redis: options.redis ?? new TestRedis(),
    serverKeys: options.keyProvider ?? keys,
    servers: servers(options.metadata === undefined ? activeServer : options.metadata),
    expectedEnvironment: "test" as const,
  };
}

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("SkyMP HMAC authentication", () => {
  it("accepts the current key and returns a frozen safe server identity", async () => {
    const authenticated = await verifySkyMpRequest(request());
    expect(authenticated).toEqual({
      id: serverId,
      environment: "test",
      publicName: "Synthetic SkyMP",
      capabilities: ["admission", "actions"],
      keyVersion: "v1",
    });
    expect(Object.isFrozen(authenticated)).toBe(true);
    expect(Object.isFrozen(authenticated.capabilities)).toBe(true);
  });

  it("accepts the next key only during the metadata overlap", async () => {
    await expect(verifySkyMpRequest(request({ keyVersion: "v2" }))).resolves.toMatchObject({
      keyVersion: "v2",
    });
    await expect(verifySkyMpRequest(request({
      keyVersion: "v2",
      metadata: { ...activeServer, nextKeyVersion: null },
    }))).rejects.toMatchObject({ code: "key_version_rejected" });
  });

  it("rejects key-file roles that do not match current and next metadata roles", async () => {
    const swappedKeys: ServerKeyProvider = {
      async getServerKeys() {
        return {
          serverId,
          current: { version: "v2", secret: nextSecret },
          next: { version: "v1", secret: currentSecret },
        };
      },
    };
    await expect(verifySkyMpRequest(request({ keyProvider: swappedKeys }))).rejects.toMatchObject({
      code: "key_version_rejected",
    });
  });

  it.each([
    ["unknown server", { requestedServerId: "01989bf2-0000-7000-8000-000000000099", metadata: null }, "unknown_server"],
    ["disabled server", { metadata: { ...activeServer, status: "disabled" as const } }, "server_disabled"],
    ["draining server", { metadata: { ...activeServer, status: "draining" as const } }, "server_disabled"],
    ["wrong environment", { metadata: { ...activeServer, environment: "production" as const } }, "server_disabled"],
    ["wrong version", { keyVersion: "v9" }, "key_version_rejected"],
  ])("rejects %s before granting file-based trust", async (_name, options, code) => {
    await expect(verifySkyMpRequest(request(options))).rejects.toMatchObject({ code });
  });

  it.each([
    ["body", { body: Buffer.from('{"message":"altered"}', "utf8") }],
    ["method", { method: "PUT" }],
    ["path", { target: "/other?a=1&b=2" }],
    ["query", { target: "/secure?a=1&b=3" }],
  ])("rejects an altered %s under the original signature", async (_name, mutation) => {
    const signature = signatureFor();
    await expect(verifySkyMpRequest(request({ ...mutation, signature }))).rejects.toMatchObject({
      code: "signature_rejected",
    });
  });

  it.each([
    "x-kov-server-id", "x-kov-key-version", "x-kov-timestamp", "x-kov-nonce", "x-kov-signature",
  ])("rejects a missing %s signing header", async (omittedHeader) => {
    await expect(verifySkyMpRequest(request({ omittedHeader }))).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it("rejects duplicate signing headers", async () => {
    const signature = signatureFor();
    await expect(verifySkyMpRequest(request({ signature: [signature, signature] }))).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it.each([
    [String(Number(timestamp) - 31), "expired"],
    [String(Number(timestamp) + 31), "future"],
    ["2026-08-03T00:00:00Z", "malformed"],
  ])("rejects a %s timestamp", async (requestTimestamp) => {
    await expect(verifySkyMpRequest(request({ requestTimestamp }))).rejects.toMatchObject({
      code: "timestamp_rejected",
    });
  });

  it("accepts both exact 30-second clock boundaries", async () => {
    await expect(verifySkyMpRequest(request({ requestTimestamp: String(Number(timestamp) - 30) }))).resolves.toBeDefined();
    await expect(verifySkyMpRequest(request({ requestTimestamp: String(Number(timestamp) + 30) }))).resolves.toBeDefined();
  });

  it("rejects a reused nonce only after a valid signature", async () => {
    const redis = new TestRedis();
    await verifySkyMpRequest(request({ redis }));
    await expect(verifySkyMpRequest(request({ redis }))).rejects.toMatchObject({ code: "nonce_reused" });
  });

  it("rejects malformed base64url before cryptographic verification", async () => {
    await expect(verifySkyMpRequest(request({ signature: "***" }))).rejects.toMatchObject({
      code: "invalid_request",
    });
  });

  it.each(["abcd", "A".repeat(44)])("safely rejects a decoded signature length mismatch %s", async (signature) => {
    await expect(verifySkyMpRequest(request({ signature }))).rejects.toMatchObject({
      code: "signature_rejected",
    });
  });

  it("rejects a wrong fixed-length key without exposing cryptographic detail", async () => {
    const wrong = signatureFor({ secret: Buffer.from("wrong-secret-00000000000000000000", "utf8") });
    const failure = await verifySkyMpRequest(request({ signature: wrong })).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SkyMpAuthenticationError);
    expect(failure).toMatchObject({ code: "signature_rejected", message: "skymp_auth_failed" });
    expect(JSON.stringify(failure)).not.toContain(currentSecret.toString("base64url"));
  });
});

describe("external SkyMP server key file", () => {
  async function providerFor(document: unknown): Promise<FileServerKeyProvider> {
    const directory = await mkdtemp(path.join(tmpdir(), "kov-skymp-keys-"));
    tempDirectories.push(directory);
    const file = path.join(directory, "server-keys.json");
    await writeFile(file, typeof document === "string" ? document : JSON.stringify(document), "utf8");
    return new FileServerKeyProvider(file);
  }

  const validDocument = {
    schemaVersion: 1,
    servers: [{
      serverId,
      current: { version: "v1", secret: currentSecret.toString("base64url") },
      next: { version: "v2", secret: nextSecret.toString("base64url") },
    }],
  };

  it("loads validated current and next secrets from an external absolute file", async () => {
    const provider = await providerFor(validDocument);
    const loaded = await provider.getServerKeys(serverId);
    expect(loaded).toMatchObject({ serverId, current: { version: "v1" }, next: { version: "v2" } });
    expect(Buffer.from(loaded!.current.secret)).toEqual(currentSecret);
    expect(Buffer.from(loaded!.next!.secret)).toEqual(nextSecret);
    await expect(provider.getServerKeys("01989bf2-0000-7000-8000-000000000099")).resolves.toBeNull();
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["unsupported schema", { ...validDocument, schemaVersion: 0 }],
    ["duplicate server", { ...validDocument, servers: [validDocument.servers[0], validDocument.servers[0]] }],
    ["duplicate version", { ...validDocument, servers: [{ ...validDocument.servers[0], next: { version: "v1", secret: nextSecret.toString("base64url") } }] }],
    ["short decoded key", { ...validDocument, servers: [{ ...validDocument.servers[0], current: { version: "v1", secret: Buffer.from("short").toString("base64url") } }] }],
    ["padded base64url", { ...validDocument, servers: [{ ...validDocument.servers[0], current: { version: "v1", secret: `${currentSecret.toString("base64url") }=` } }] }],
    ["unknown document field", { ...validDocument, privateValue: currentSecret.toString("base64url") }],
    ["unknown server field", { ...validDocument, servers: [{ ...validDocument.servers[0], privateValue: currentSecret.toString("base64url") }] }],
    ["unknown key field", { ...validDocument, servers: [{ ...validDocument.servers[0], current: { ...validDocument.servers[0].current, privateValue: currentSecret.toString("base64url") } }] }],
  ])("returns one safe error for %s", async (_name, document) => {
    const provider = await providerFor(document);
    const failure = await provider.getServerKeys(serverId).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "server_key_file_invalid" });
    expect(JSON.stringify(failure)).not.toContain(currentSecret.toString("base64url"));
  });

  it("rejects a key file located inside the repository", async () => {
    const repositoryFixture = path.resolve("tests/fixtures/skymp-hmac-v1.json");
    await expect(new FileServerKeyProvider(repositoryFixture).getServerKeys(serverId)).rejects.toThrow(
      "server_key_file_invalid",
    );
  });
});

describe("Fastify SkyMP authentication plugins", () => {
  async function buildPayloadApp() {
    const app = Fastify({ logger: false });
    await app.register(rawBodyDigestPlugin);
    await app.register(skyMpAuthPlugin, {
      serverKeys: keys,
      servers: servers(),
      redis: new TestRedis(),
      clock: { now: () => fixedNow },
      expectedEnvironment: "test",
    });
    app.post("/payload", {
      config: { skyMpAuthenticated: true },
      schema: {
        body: {
          anyOf: [
            { type: "object" },
            { type: "string" },
          ],
        },
      },
    }, async (request) => ({
      kind: Buffer.isBuffer(request.body) ? "buffer" : typeof request.body,
      value: Buffer.isBuffer(request.body) ? request.body.toString("base64") : request.body,
      digest: request.rawBodySha256,
    }));
    await app.ready();
    return app;
  }

  function authHeaders(body: Buffer, nonce: string) {
    return {
      "x-kov-server-id": serverId,
      "x-kov-key-version": "v1",
      "x-kov-timestamp": timestamp,
      "x-kov-nonce": nonce,
      "x-kov-signature": signatureFor({ body, target: "/payload", nonce }),
    };
  }

  it("registers injected authentication plugins through the application boundary", async () => {
    const app = await buildApp({
      mode: "test",
      skyMpAuthentication: { serverKeys: keys, servers: servers() },
    });
    expect(app.hasPlugin("kov-raw-body-digest")).toBe(true);
    expect(app.hasPlugin("kov-skymp-auth")).toBe(true);
    await app.close();
  });

  it("rejects arbitrary metadata providers in production mode", async () => {
    await expect(buildApp({
      mode: "production",
      skyMpAuthentication: { serverKeys: keys, servers: servers() },
    })).rejects.toThrow("bridge_dependencies_required");
  });

  it("constructs the authoritative MySQL metadata adapter for production", async () => {
    let poolClosed = false;
    let redisClosed = false;
    const databasePool = {
      getConnection: async () => { throw new Error("not queried during registration"); },
      end: async () => { poolClosed = true; },
    };
    const authority = {
      databasePool: databasePool as never,
      serverKeysFile: path.join(tmpdir(), "synthetic-skymp-server-keys.json"),
      channelKeysFile: path.join(tmpdir(), "synthetic-skymp-channel-keys.json"),
      redisUrl: "rediss://synthetic.invalid:6380",
      redisClientFactory: () => ({
        set: async () => "OK" as const,
        get: async () => null,
        del: async () => 0,
        ping: async () => "PONG" as const,
        quit: async () => { redisClosed = true; return "OK"; },
      }),
    };
    await expect(buildApp({
      mode: "production",
      authoritativeSkyMpAuthentication: authority,
    })).rejects.toThrow("bridge_dependencies_required");
    const app = await buildApp({
      mode: "production",
      authoritativeSkyMpAuthentication: authority,
      authoritativeSkyMpAdmission: {
        databasePool: databasePool as never,
        ticketDigestKey: Buffer.alloc(32, 0x61),
        audience: "skymp:production:veloria-one",
      },
      authoritativeBridgeOperations: {
        databasePool: databasePool as never,
        operatorKeysFile: path.join(tmpdir(), "synthetic-skymp-operator-keys.json"),
      },
    });
    expect(app.hasPlugin("kov-skymp-auth")).toBe(true);
    await app.close();
    expect(poolClosed).toBe(true);
    expect(redisClosed).toBe(true);
  });

  it("wires signed production authentication through its owned Redis adapter", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "kov-production-wiring-"));
    tempDirectories.push(directory);
    const keyFile = path.join(directory, "server-keys.json");
    await writeFile(keyFile, JSON.stringify({
      schemaVersion: 1,
      servers: [{
        serverId,
        current: { version: "v1", secret: currentSecret.toString("base64url") },
      }],
    }), "utf8");

    const nonce = "production-nonce-0123456789";
    const target = "/production-secure";
    const reservations: unknown[][] = [];
    let redisAvailable = true;
    let redisCloseCount = 0;
    let poolCloseCount = 0;
    const connection = {
      execute: async () => [[{
        id: Buffer.from(serverId.replaceAll("-", ""), "hex"),
        environment: "production",
        status: "active",
        public_name: "Synthetic production SkyMP",
        current_key_version: "v1",
        next_key_version: null,
        capabilities: JSON.stringify({ version: 1, allowed: ["admission"] }),
        created_at: fixedNow,
        updated_at: fixedNow,
      }], []],
      release: () => {},
    };
    const databasePool = {
      getConnection: async () => connection,
      end: async () => { poolCloseCount += 1; },
    };

    const app = await buildApp({
      mode: "production",
      dependencies: { clock: { now: () => fixedNow } },
      authoritativeSkyMpAuthentication: {
        databasePool: databasePool as never,
        serverKeysFile: keyFile,
        channelKeysFile: path.join(directory, "channel-keys.json"),
        redisUrl: "rediss://synthetic.invalid:6380",
        redisClientFactory: () => ({
          set: async (...args: unknown[]) => {
            if (!redisAvailable) throw new Error("rediss://user:secret@synthetic.invalid:6380");
            reservations.push(args);
            return "OK";
          },
          get: async () => null,
          del: async () => 0,
          ping: async () => "PONG",
          quit: async () => { redisCloseCount += 1; return "OK"; },
        }),
      },
      authoritativeSkyMpAdmission: {
        databasePool: databasePool as never,
        ticketDigestKey: Buffer.alloc(32, 0x62),
        audience: "skymp:production:veloria-one",
      },
      authoritativeBridgeOperations: {
        databasePool: databasePool as never,
        operatorKeysFile: path.join(directory, "operator-capabilities.json"),
      },
      registerRoutes: async (instance) => {
        instance.post(target, { config: { skyMpAuthenticated: true } }, async (request) => ({
          serverId: request.skyMpServer?.id,
        }));
      },
    });

    const response = await app.inject({
      method: "POST",
      url: target,
      headers: {
        "content-type": "application/json",
        "x-kov-server-id": serverId,
        "x-kov-key-version": "v1",
        "x-kov-timestamp": timestamp,
        "x-kov-nonce": nonce,
        "x-kov-signature": signatureFor({ body: rawBody, target, nonce }),
      },
      payload: rawBody.toString("utf8"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ serverId });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toEqual([
      expect.stringMatching(`^nonce:${serverId}:[a-f0-9]{64}$`),
      "used",
      "EX",
      120,
      "NX",
    ]);

    redisAvailable = false;
    const unavailableNonce = "production-nonce-unavailable-01";
    const unavailable = await app.inject({
      method: "POST",
      url: target,
      headers: {
        "content-type": "application/json",
        "x-kov-server-id": serverId,
        "x-kov-key-version": "v1",
        "x-kov-timestamp": timestamp,
        "x-kov-nonce": unavailableNonce,
        "x-kov-signature": signatureFor({ body: rawBody, target, nonce: unavailableNonce }),
      },
      payload: rawBody.toString("utf8"),
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({ code: "skymp_auth_failed" });
    expect(unavailable.body).not.toContain("secret");
    expect(unavailable.body).not.toContain("synthetic.invalid");
    expect(app.bridgeMetrics.snapshot().find(({ name }) => name === "hmac_rejection_total")?.value).toBeUndefined();

    await app.close();
    await app.close();
    expect(redisCloseCount).toBe(1);
    expect(poolCloseCount).toBe(1);
  });

  it("rejects arbitrary production RedisStore injection and missing production Redis configuration", async () => {
    const authority = {
      databasePool: { getConnection: async () => { throw new Error("unused"); }, end: async () => {} } as never,
      serverKeysFile: path.join(tmpdir(), "synthetic-skymp-server-keys.json"),
      channelKeysFile: path.join(tmpdir(), "synthetic-skymp-channel-keys.json"),
    };
    await expect(buildApp({
      mode: "production",
      dependencies: { redis: new TestRedis() },
      authoritativeSkyMpAuthentication: { ...authority, redisUrl: "rediss://synthetic.invalid:6380" },
    })).rejects.toThrow("bridge_dependencies_required");
    await expect(buildApp({
      mode: "production",
      authoritativeSkyMpAuthentication: authority,
    })).rejects.toThrow("bridge_dependencies_required");
  });

  it("authenticates the digest of exact JSON bytes and installs immutable identity", async () => {
    const app = Fastify({ logger: false });
    await app.register(rawBodyDigestPlugin);
    await app.register(skyMpAuthPlugin, {
      serverKeys: keys, servers: servers(), redis: new TestRedis(), clock: { now: () => fixedNow },
      expectedEnvironment: "test",
    });
    app.post("/secure", { config: { skyMpAuthenticated: true } }, async (request) => ({
      server: request.skyMpServer,
      raw: request.rawBody?.toString("base64"),
      digest: request.rawBodySha256,
    }));
    await app.ready();

    const nonce = "plugin-nonce-0123456789abcdef";
    const signature = signatureFor({ nonce });
    const response = await app.inject({
      method: "POST",
      url: "/secure?b=2&a=1",
      headers: {
        "content-type": "application/json",
        "x-kov-server-id": serverId,
        "x-kov-key-version": "v1",
        "x-kov-timestamp": timestamp,
        "x-kov-nonce": nonce,
        "x-kov-signature": signature,
      },
      payload: rawBody.toString("utf8"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      server: { id: serverId, capabilities: ["admission", "actions"] },
      raw: rawBody.toString("base64"),
    });
    await app.close();
  });

  it("leaves identity absent and returns only a stable safe code on failure", async () => {
    const app = Fastify({ logger: false });
    await app.register(rawBodyDigestPlugin);
    await app.register(skyMpAuthPlugin, {
      serverKeys: keys, servers: servers(), redis: new TestRedis(), clock: { now: () => fixedNow },
      expectedEnvironment: "test",
    });
    app.post("/secure", {
      config: { skyMpAuthenticated: true },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["requiredField"],
          properties: { requiredField: { type: "string" } },
        },
      },
    }, async (request) => ({ decorated: Object.hasOwn(request, "skyMpServer") }));
    await app.ready();
    const response = await app.inject({
      method: "POST", url: "/secure", headers: { "content-type": "application/json" }, payload: "{}",
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: "skymp_auth_failed" });
    expect(response.body).not.toContain("signature");
    expect(response.body).not.toContain(currentSecret.toString("base64url"));
    await app.close();
  });

  it.each([
    ["text/plain", Buffer.from("exact text bytes", "utf8"), "string", "exact text bytes"],
    ["application/octet-stream", Buffer.from([0, 1, 2, 127, 128, 255]), "buffer", "AAECf4D/"],
  ])("authenticates exact non-JSON %s bytes", async (contentType, body, kind, value) => {
    const app = await buildPayloadApp();
    const nonce = `non-json-${kind}-0123456789abcdef`;
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: { "content-type": contentType, ...authHeaders(body, nonce) },
      payload: body,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ kind, value });
    await app.close();
  });

  it("does not authenticate altered text bytes as an empty payload", async () => {
    const app = await buildPayloadApp();
    const nonce = "altered-text-0123456789abcdef";
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: {
        "content-type": "text/plain",
        ...authHeaders(Buffer.alloc(0), nonce),
      },
      payload: "altered",
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it("authenticates a definitively empty payload without inventing bytes", async () => {
    const app = await buildPayloadApp();
    const body = Buffer.alloc(0);
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: authHeaders(body, "empty-payload-0123456789abcdef"),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ kind: "undefined" });
    await app.close();
  });

  it("captures a non-empty chunked payload without relying on content-length", async () => {
    const app = await buildPayloadApp();
    const body = Buffer.from("chunked exact bytes", "utf8");
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: {
        "content-type": "text/plain",
        "transfer-encoding": "chunked",
        ...authHeaders(body, "chunked-payload-0123456789abcdef"),
      },
      payload: body,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ value: "chunked exact bytes" });
    await app.close();
  });

  it("fails closed on a lying content-length without reaching the handler", async () => {
    const app = await buildPayloadApp();
    const body = Buffer.from("short", "utf8");
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: {
        "content-type": "text/plain",
        "content-length": "99",
        ...authHeaders(body, "lying-length-0123456789abcdef"),
      },
      payload: body,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_CONTENT_LENGTH" });
    await app.close();
  });

  it("authenticates malformed JSON before applying JSON semantics", async () => {
    const app = await buildPayloadApp();
    const body = Buffer.from("{malformed", "utf8");
    const unauthenticated = await app.inject({
      method: "POST", url: "/payload", headers: { "content-type": "application/json" }, payload: body,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const nonce = "malformed-json-0123456789abcdef";
    const headers = { "content-type": "application/json", ...authHeaders(body, nonce) };
    const authenticated = await app.inject({ method: "POST", url: "/payload", headers, payload: body });
    expect(authenticated.statusCode).toBe(400);
    expect(authenticated.json()).toEqual({ code: "invalid_body" });
    const replay = await app.inject({ method: "POST", url: "/payload", headers, payload: body });
    expect(replay.statusCode).toBe(401);
    await app.close();
  });

  it("authenticates before rejecting an unsupported content type", async () => {
    const app = await buildPayloadApp();
    const body = Buffer.from("unsupported", "utf8");
    const unauthenticated = await app.inject({
      method: "POST", url: "/payload", headers: { "content-type": "image/png" }, payload: body,
    });
    expect(unauthenticated.statusCode).toBe(401);

    const nonce = "unsupported-type-0123456789abcdef";
    const headers = { "content-type": "image/png", ...authHeaders(body, nonce) };
    const authenticated = await app.inject({ method: "POST", url: "/payload", headers, payload: body });
    expect(authenticated.statusCode).toBe(415);
    expect(authenticated.json()).toEqual({ code: "unsupported_media_type" });
    const replay = await app.inject({ method: "POST", url: "/payload", headers, payload: body });
    expect(replay.statusCode).toBe(401);
    await app.close();
  });

  it.each([false, true])("rejects an oversized octet body before semantic parsing (authenticated=%s)", async (authenticated) => {
    const app = await buildPayloadApp();
    const body = Buffer.alloc(65_537, 0x61);
    const response = await app.inject({
      method: "POST",
      url: "/payload",
      headers: {
        "content-type": "application/octet-stream",
        ...(authenticated ? authHeaders(body, "oversized-body-0123456789abcdef") : {}),
      },
      payload: body,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_BODY_TOO_LARGE" });
    await app.close();
  });
});
