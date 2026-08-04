import { createHash } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type {
  AccountRepository,
  AccountState,
  AccountWithPassword,
  NewAccount,
  NormalizedIdentity,
  PublicAccount,
} from "../src/repositories/accounts.js";
import type { DbTransaction } from "../src/db/transaction.js";
import type { PasswordService } from "../src/security/passwords.js";

const now = new Date("2026-08-03T12:00:00.000Z");
const allowedOrigin = "https://kingdomsofveloria.com";
const password = "synthetic player password";
const csrfKey = Buffer.alloc(32, 0x5a);

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function account(overrides: Partial<AccountWithPassword> = {}): AccountWithPassword {
  return {
    id: "01987056-0000-7000-8000-000000000601",
    emailDisplay: "Player@Example.com",
    characterNameDisplay: "Elara Snow",
    emailVerifiedAt: now,
    state: "active",
    gameReady: true,
    version: 1n,
    authVersion: 1n,
    passwordHash: "$argon2id$synthetic-player",
    createdAt: new Date("2026-08-01T12:00:00.000Z"),
    updatedAt: new Date("2026-08-01T12:00:00.000Z"),
    ...overrides,
  };
}

class MemoryAccounts implements AccountRepository {
  readonly lookups: NormalizedIdentity[] = [];
  constructor(readonly value: AccountWithPassword | null) {}

  async findForLogin(identity: NormalizedIdentity): Promise<AccountWithPassword | null> {
    this.lookups.push(structuredClone(identity));
    return this.value ? structuredClone(this.value) : null;
  }

  async create(_input: NewAccount, _tx: DbTransaction): Promise<PublicAccount> {
    throw new Error("unused");
  }

  async markEmailVerified(): Promise<boolean> { throw new Error("unused"); }
  async updatePasswordAndRevoke(): Promise<void> { throw new Error("unused"); }
}

interface StoredWebSession {
  id: string;
  accountId: string;
  sessionDigest: Buffer;
  csrfDigest: Buffer;
  expiresAt: Date;
  createdAt: Date;
  revokedAt: Date | null;
}

class MemorySessions {
  readonly rows: StoredWebSession[] = [];
  readonly accounts = new Map<string, AccountWithPassword>();
  createCount = 0;
  revokeCount = 0;
  beforeCreate: (() => void) | undefined;

  constructor(seed?: AccountWithPassword) {
    if (seed) this.accounts.set(seed.id, structuredClone(seed));
  }

  async createWebSession(input: {
    id: string;
    accountId: string;
    sessionToken: string;
    csrfToken: string;
    expiresAt: Date;
    createdAt: Date;
    expectedAuthVersion?: bigint;
  }): Promise<string | null> {
    const beforeCreate = this.beforeCreate;
    this.beforeCreate = undefined;
    beforeCreate?.();
    const current = this.accounts.get(input.accountId);
    if (
      beforeCreate && (
        !current ||
        input.expectedAuthVersion !== current.authVersion ||
        current.state !== "active" ||
        current.emailVerifiedAt === null
      )
    ) return null;
    this.createCount += 1;
    this.rows.push({
      id: input.id,
      accountId: input.accountId,
      sessionDigest: digest(input.sessionToken),
      csrfDigest: digest(input.csrfToken),
      expiresAt: input.expiresAt,
      createdAt: input.createdAt,
      revokedAt: null,
    });
    return input.sessionToken;
  }

  async findWebSession(sessionToken: string, at: Date) {
    const row = this.rows.find((candidate) => candidate.sessionDigest.equals(digest(sessionToken)));
    if (!row || row.revokedAt || row.expiresAt.getTime() <= at.getTime()) return null;
    const found = this.accounts.get(row.accountId);
    if (!found || found.state !== "active" || found.emailVerifiedAt === null) return null;
    return {
      accountId: found.id,
      account: structuredClone(found),
      csrfDigest: Buffer.from(row.csrfDigest),
      expiresAt: new Date(row.expiresAt),
    };
  }

  async revokeWebSession(sessionToken: string, at: Date): Promise<void> {
    this.revokeCount += 1;
    const row = this.rows.find((candidate) => candidate.sessionDigest.equals(digest(sessionToken)));
    if (row && !row.revokedAt) row.revokedAt = at;
  }
}

class RecordingPasswords implements PasswordService {
  readonly hashed: string[] = [];
  readonly verifications: Array<{ hash: string; password: string }> = [];

  readonly validate = () => {};
  readonly needsRehash = () => false;

  readonly hash = async (value: string) => {
    this.hashed.push(value);
    return "$argon2id$startup-generated-dummy";
  };

  readonly verify = async (hash: string, candidate: string) => {
    this.verifications.push({ hash, password: candidate });
    return hash === "$argon2id$synthetic-player" && candidate === password;
  };
}

function deterministicRandom() {
  let byteCall = 0;
  let uuidCall = 0;
  return {
    bytes(length: number) {
      byteCall += 1;
      return Buffer.alloc(length, byteCall + 10);
    },
    uuidV7() {
      uuidCall += 1;
      return `01987056-0000-7000-8000-${String(600 + uuidCall).padStart(12, "0")}`;
    },
  };
}

async function webApp(options: {
  account?: AccountWithPassword | null;
  accountState?: AccountState;
  sessionLifetimeSeconds?: number;
} = {}) {
  const seeded = options.account === undefined
    ? account(options.accountState ? { state: options.accountState } : {})
    : options.account;
  const accounts = new MemoryAccounts(seeded);
  const sessions = new MemorySessions(seeded ?? undefined);
  const passwords = new RecordingPasswords();
  const app = await buildApp({
    mode: "test",
    passwordService: passwords,
    dependencies: {
      clock: { now: () => new Date(now) },
      random: deterministicRandom(),
    },
    webAuth: {
      accounts,
      sessions,
      csrfKey,
      websiteOrigins: [allowedOrigin],
      sessionLifetimeSeconds: options.sessionLifetimeSeconds ?? 28_800,
    },
  } as never);
  return { app, accounts, sessions, passwords };
}

async function login(app: Awaited<ReturnType<typeof buildApp>>, identity = "Player@Example.com") {
  return app.inject({
    method: "POST",
    url: "/auth/web/login",
    headers: { origin: allowedOrigin },
    payload: { identity, password },
  });
}

function cookieFrom(response: Awaited<ReturnType<Awaited<ReturnType<typeof buildApp>>["inject"]>>): string {
  const header = response.headers["set-cookie"];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) throw new Error("missing test cookie");
  return value;
}

describe("web authentication", () => {
  it("logs in by normalized email and emits only a safe account plus CSRF bootstrap", async () => {
    const { app, accounts, sessions, passwords } = await webApp();
    const response = await login(app, " PLAYER@Example.COM ");

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "authenticated",
      account: {
        email: "Player@Example.com",
        characterName: "Elara Snow",
        emailVerified: true,
        gameReady: true,
      },
      csrfToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(accounts.lookups).toEqual([{ kind: "email", value: "player@example.com" }]);
    expect(passwords.hashed).toHaveLength(1);
    expect(passwords.verifications).toEqual([{ hash: "$argon2id$synthetic-player", password }]);
    expect(sessions.createCount).toBe(1);
    expect(JSON.stringify(sessions.rows)).not.toContain(password);
    expect(response.body).not.toContain(password);
    await app.close();
  });

  it("logs in by normalized character name", async () => {
    const { app, accounts } = await webApp();
    const response = await login(app, "  ELARA   SNOW ");
    expect(response.statusCode).toBe(200);
    expect(accounts.lookups).toEqual([{ kind: "character_name", value: "elara snow" }]);
    await app.close();
  });

  it("denies a stale login when credentials change after verification but before session insertion", async () => {
    const { app, sessions } = await webApp();
    sessions.beforeCreate = () => {
      const current = sessions.accounts.values().next().value as AccountWithPassword;
      current.passwordHash = "$argon2id$synthetic-replaced";
      current.authVersion += 1n;
      for (const row of sessions.rows) row.revokedAt = now;
    };

    const response = await login(app);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_failed" });
    expect(sessions.createCount).toBe(0);
    expect(response.headers["set-cookie"]).toBeUndefined();
    await app.close();
  });

  it("does startup Argon2 work and a real dummy verification for a missing identity", async () => {
    const { app, passwords, sessions } = await webApp({ account: null });
    const response = await login(app, "missing@example.com");
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_failed" });
    expect(passwords.hashed).toHaveLength(1);
    expect(passwords.hashed[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(passwords.verifications).toEqual([
      { hash: "$argon2id$startup-generated-dummy", password },
    ]);
    expect(sessions.createCount).toBe(0);
    expect(response.body).not.toContain("missing@example.com");
    await app.close();
  });

  it.each([
    ["wrong password", account(), "not the password"],
    ["unverified account", account({ emailVerifiedAt: null }), password],
    ["disabled account", account({ state: "disabled" }), password],
    ["locked account", account({ state: "locked" }), password],
  ])("uses one generic denial for %s", async (_label, seeded, candidate) => {
    const { app, sessions } = await webApp({ account: seeded });
    const response = await app.inject({
      method: "POST",
      url: "/auth/web/login",
      headers: { origin: allowedOrigin },
      payload: { identity: "player@example.com", password: candidate },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_failed" });
    expect(sessions.createCount).toBe(0);
    expect(response.body).not.toContain(candidate);
    await app.close();
  });

  it("sets the exact host-only secure cookie with its configured lifetime", async () => {
    const { app, sessions } = await webApp({ sessionLifetimeSeconds: 7_200 });
    const response = await login(app);
    const setCookie = cookieFrom(response);
    expect(setCookie).toMatch(/^veloria_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toContain("Max-Age=7200");
    expect(setCookie).toContain("Path=/auth");
    expect(setCookie).not.toContain("Path=/auth/web");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).not.toMatch(/Domain=/i);
    expect(response.body).not.toContain(setCookie.split(";")[0]!.split("=")[1]);
    expect(sessions.rows[0]?.expiresAt).toEqual(new Date("2026-08-03T14:00:00.000Z"));
    await app.close();
  });

  it.each([undefined, "null", "https://evil.example", "not an origin"])(
    "rejects missing, opaque, unapproved, or malformed mutation origin %s",
    async (origin) => {
      const { app, sessions } = await webApp();
      const headers = origin === undefined ? {} : { origin };
      const response = await app.inject({
        method: "POST",
        url: "/auth/web/login",
        headers,
        payload: { identity: "player@example.com", password },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "origin_invalid" });
      expect(response.headers["access-control-allow-origin"]).toBeUndefined();
      expect(sessions.createCount).toBe(0);
      await app.close();
    },
  );

  it("returns the active session and a session-bound CSRF token without exposing the cookie", async () => {
    const { app } = await webApp();
    const created = await login(app);
    const cookie = cookieFrom(created).split(";")[0]!;
    const response = await app.inject({ method: "GET", url: "/auth/web/session", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "authenticated",
      account: {
        email: "Player@Example.com",
        characterName: "Elara Snow",
        emailVerified: true,
        gameReady: true,
      },
      csrfToken: created.json().csrfToken,
    });
    expect(response.body).not.toContain(cookie.split("=")[1]);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it("rejects a session after its account loses email verification", async () => {
    const { app, sessions } = await webApp();
    const created = await login(app);
    const cookie = cookieFrom(created).split(";")[0]!;
    const current = sessions.accounts.values().next().value as AccountWithPassword;
    current.emailVerifiedAt = null;

    const response = await app.inject({ method: "GET", url: "/auth/web/session", headers: { cookie } });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_required" });
    expect(cookieFrom(response)).toContain("Max-Age=0");
    await app.close();
  });

  it("requires the bound CSRF value, then revokes and clears idempotently", async () => {
    const { app, sessions } = await webApp();
    const created = await login(app);
    const cookie = cookieFrom(created).split(";")[0]!;
    const csrfToken = created.json().csrfToken as string;

    for (const supplied of [undefined, "A".repeat(43)]) {
      const response = await app.inject({
        method: "POST",
        url: "/auth/web/logout",
        headers: {
          origin: allowedOrigin,
          cookie,
          ...(supplied ? { "x-csrf-token": supplied } : {}),
        },
        payload: {},
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "csrf_invalid" });
    }
    expect(sessions.revokeCount).toBe(0);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/auth/web/logout",
        headers: { origin: allowedOrigin, cookie, "x-csrf-token": csrfToken },
        payload: {},
      });
      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");
      const cleared = cookieFrom(response);
      expect(cleared).toContain("veloria_session=");
      expect(cleared).toContain("Max-Age=0");
      expect(cleared).toContain("Path=/auth");
      expect(cleared).not.toContain("Path=/auth/web");
      expect(cleared).toContain("HttpOnly");
      expect(cleared).toContain("Secure");
      expect(cleared).toContain("SameSite=Lax");
      expect(cleared).not.toMatch(/Domain=/i);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(sessions.revokeCount).toBe(2);
    await app.close();
  });

  it("expires sessions server-side and always prevents auth response caching", async () => {
    const { app, sessions } = await webApp();
    const created = await login(app);
    const cookie = cookieFrom(created).split(";")[0]!;
    sessions.rows[0]!.expiresAt = new Date(now.getTime());
    const response = await app.inject({ method: "GET", url: "/auth/web/session", headers: { cookie } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_required" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(cookieFrom(response)).toContain("Max-Age=0");
    for (const authResponse of [created, response]) {
      expect(authResponse.headers["cache-control"]).toBe("no-store");
    }
    await app.close();
  });

  it("rejects unexpected, malformed, non-JSON, and oversized login bodies without reflection", async () => {
    const { app, accounts } = await webApp();
    const extra = await app.inject({
      method: "POST", url: "/auth/web/login", headers: { origin: allowedOrigin },
      payload: { identity: "player@example.com", password, session: "private-extra" },
    });
    const malformed = await app.inject({
      method: "POST", url: "/auth/web/login",
      headers: { origin: allowedOrigin, "content-type": "application/json" }, body: "{",
    });
    const nonJson = await app.inject({
      method: "POST", url: "/auth/web/login",
      headers: { origin: allowedOrigin, "content-type": "text/plain" }, body: "private-plain-text",
    });
    const oversizedSecret = "private-" + "x".repeat(3_000);
    const oversized = await app.inject({
      method: "POST", url: "/auth/web/login", headers: { origin: allowedOrigin },
      payload: { identity: "player@example.com", password: oversizedSecret },
    });
    const overByteLimit = await app.inject({
      method: "POST", url: "/auth/web/login", headers: { origin: allowedOrigin },
      payload: { identity: "player@example.com", password: "é".repeat(513) },
    });
    expect([
      extra.statusCode,
      malformed.statusCode,
      nonJson.statusCode,
      oversized.statusCode,
      overByteLimit.statusCode,
    ]).toEqual([400, 400, 415, 413, 400]);
    expect([
      extra.json(),
      malformed.json(),
      nonJson.json(),
      oversized.json(),
      overByteLimit.json(),
    ]).toEqual([
      { error: "request_invalid" },
      { error: "request_invalid" },
      { error: "unsupported_media_type" },
      { error: "request_too_large" },
      { error: "request_invalid" },
    ]);
    expect(oversized.body).not.toContain(oversizedSecret);
    expect(accounts.lookups).toHaveLength(0);
    await app.close();
  });

  it("allows credentialed CORS only for the exact origin and applies restrictive API headers", async () => {
    const { app } = await webApp();
    const response = await login(app);
    expect(response.headers["access-control-allow-origin"]).toBe(allowedOrigin);
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
    expect(response.headers.vary).toContain("Origin");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    await app.close();
  });
});

describe("production web security", () => {
  it("adds HSTS in production", async () => {
    const { registerWebSecurity } = await import("../src/plugins/web-security.js");
    const app = Fastify();
    await registerWebSecurity(app, {
      mode: "production",
      websiteOrigins: [allowedOrigin],
    });
    app.get("/test", async () => ({ ok: true }));
    await app.ready();
    const response = await app.inject({ method: "GET", url: "/test" });
    expect(response.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
    await app.close();
  });
});
