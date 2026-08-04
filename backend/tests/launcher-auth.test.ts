import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type { AccountRepository, AccountWithPassword } from "../src/repositories/accounts.js";
import type {
  NewLauncherSession,
  RefreshRotation,
  RotatedSession,
  SessionRepository,
} from "../src/repositories/sessions.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const accountId = "01987056-0000-7000-8000-000000000701";
const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturePath = path.resolve(backendRoot, "..", "launcher", "tests", "fixtures", "launcher-auth-contract.json");

const activeAccount: AccountWithPassword = {
  id: accountId,
  emailDisplay: "Player@Example.test",
  characterNameDisplay: "FixturePlayer",
  passwordHash: "$argon2id$synthetic",
  emailVerifiedAt: now,
  state: "active",
  gameReady: true,
  whitelistState: "approved",
  version: 1n,
  authVersion: 1n,
  createdAt: now,
  updatedAt: now,
};

class MemoryLauncherSessions implements Partial<SessionRepository> {
  readonly issued: NewLauncherSession[] = [];
  readonly families = new Map<string, {
    account: AccountWithPassword;
    familyId: string;
    used: boolean;
    revoked: boolean;
  }>();

  constructor(private readonly account = activeAccount) {}

  async createLauncherSession(input: NewLauncherSession): Promise<string | null> {
    if (input.expectedAuthVersion !== this.account.authVersion) return null;
    this.issued.push(input);
    this.families.set(Buffer.from(input.refreshDigest).toString("hex"), {
      account: this.account,
      familyId: input.familyId,
      used: false,
      revoked: false,
    });
    return true;
  }

  async rotateRefresh(input: RefreshRotation): Promise<RotatedSession | "replay" | "invalid"> {
    const current = this.families.get(Buffer.from(input.refreshDigest).toString("hex"));
    if (!current || current.revoked) return "invalid";
    if (current.used) {
      for (const member of this.families.values()) {
        if (member.familyId === current.familyId) member.revoked = true;
      }
      return "replay";
    }
    current.used = true;
    this.families.set(Buffer.from(input.replacement.refreshDigest).toString("hex"), {
      account: current.account,
      familyId: current.familyId,
      used: false,
      revoked: false,
    });
    return {
      account: current.account,
    };
  }

  async revokeRefreshFamily(refreshDigest: Uint8Array): Promise<void> {
    const current = this.families.get(Buffer.from(refreshDigest).toString("hex"));
    if (!current) return;
    for (const member of this.families.values()) {
      if (member.familyId === current.familyId) member.revoked = true;
    }
  }
}

function accountRepository(account: AccountWithPassword | null = activeAccount): AccountRepository {
  return {
    create: async () => { throw new Error("unused"); },
    findForLogin: async () => account,
    markEmailVerified: async () => false,
    updatePasswordAndRevoke: async () => {},
  };
}

let randomCounter = 0;
function dependencies() {
  randomCounter = 0;
  return {
    clock: { now: () => new Date(now) },
    random: {
      bytes: (length: number) => new Uint8Array(length).fill(++randomCounter),
      uuidV7: () => `01987056-0000-7000-8000-${String(++randomCounter).padStart(12, "0")}`,
    },
  };
}

async function appFor(options: {
  account?: AccountWithPassword | null;
  sessions?: MemoryLauncherSessions;
  passwordValid?: boolean;
  accessLifetimeSeconds?: number;
  refreshLifetimeSeconds?: number;
} = {}) {
  const sessions = options.sessions ?? new MemoryLauncherSessions(options.account ?? activeAccount);
  const app = await buildApp({
    mode: "test",
    dependencies: dependencies(),
    passwordService: {
      hash: async () => "$argon2id$dummy",
      verify: async () => options.passwordValid ?? true,
      assertAcceptable: async () => {},
      needsRehash: () => false,
    },
    launcherAuth: {
      accounts: accountRepository(options.account === undefined ? activeAccount : options.account),
      sessions: sessions as SessionRepository,
      accessDigestKey: new Uint8Array(32).fill(41),
      refreshDigestKey: new Uint8Array(32).fill(42),
      accessLifetimeSeconds: options.accessLifetimeSeconds ?? 900,
      refreshLifetimeSeconds: options.refreshLifetimeSeconds ?? 2_592_000,
    },
  } as never);
  return { app, sessions };
}

describe("launcher authentication contract", () => {
  it.each(["fixture-player", "player@example.test"])(
    "logs in by character name or email with the exact fixture response keys (%s)",
    async (identity) => {
      const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
        login: { request: Record<string, unknown>; response: Record<string, unknown> };
      };
      const { app, sessions } = await appFor();
      const response = await app.inject({
        method: "POST",
        url: "/auth/launcher/login",
        payload: { ...fixture.login.request, identity },
      });

      expect(response.statusCode, `${response.body}; issued=${sessions.issued.length}`).toBe(200);
      expect(Object.keys(response.json()).sort()).toEqual(Object.keys(fixture.login.response).sort());
      expect(Object.keys(response.json().account).sort()).toEqual(
        Object.keys((fixture.login.response.account as Record<string, unknown>)).sort(),
      );
      expect(response.json()).toMatchObject({
        accessExpiresIn: 900,
        refreshExpiresIn: 2_592_000,
        account: {
          username: "FixturePlayer",
          role: "player",
          whitelisted: true,
          approvedCharacter: true,
        },
      });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["set-cookie"]).toBeUndefined();
      await app.close();
    },
  );

  it.each([
    ["wrong password", activeAccount, false],
    ["missing account", null, true],
    ["unverified account", { ...activeAccount, emailVerifiedAt: null }, true],
    ["disabled account", { ...activeAccount, state: "disabled" as const }, true],
  ])("returns one generic failure for %s", async (_label, account, passwordValid) => {
    const { app } = await appFor({ account, passwordValid });
    const response = await app.inject({
      method: "POST",
      url: "/auth/launcher/login",
      payload: { identity: "fixture-player", password: "not-a-real-password" },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_failed" });
    expect(JSON.stringify(response.json())).not.toContain("not-a-real-password");
    await app.close();
  });

  it.each(["pending", "denied"] as const)(
    "keeps a ready %s account playable-ready but not whitelisted without leaking the state",
    async (whitelistState) => {
      const account = { ...activeAccount, whitelistState };
      const { app } = await appFor({ account, sessions: new MemoryLauncherSessions(account) });
      const response = await app.inject({
        method: "POST",
        url: "/auth/launcher/login",
        payload: { identity: "fixture-player", password: "synthetic-password" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().account).toEqual({
        username: "FixturePlayer",
        role: "player",
        whitelisted: false,
        approvedCharacter: true,
      });
      expect(response.body).not.toContain(whitelistState);
      await app.close();
    },
  );

  it("issues independent credentials at the configured maximum lifetimes", async () => {
    const { app, sessions } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/launcher/login",
      payload: { identity: "fixture-player", password: "synthetic-password" },
    });
    const body = response.json();
    expect(response.statusCode, response.body).toBe(200);
    expect(body.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(body.accessToken).not.toBe(body.refreshToken);
    const stored = JSON.stringify(sessions.issued, (_key, value) => typeof value === "bigint" ? value.toString() : value);
    expect(stored).not.toContain(body.accessToken);
    expect(stored).not.toContain(body.refreshToken);
    expect(sessions.issued[0]?.accessDigest).toHaveLength(32);
    expect(sessions.issued[0]?.refreshDigest).toHaveLength(32);
    expect(sessions.issued[0]?.accessExpiresAt).toEqual(new Date("2026-08-04T12:15:00.000Z"));
    expect(sessions.issued[0]?.expiresAt).toEqual(new Date("2026-09-03T12:00:00.000Z"));
    await app.close();
  });

  it("rotates a refresh credential and revokes the complete family on replay", async () => {
    const { app, sessions } = await appFor();
    const login = await app.inject({
      method: "POST", url: "/auth/launcher/login",
      payload: { identity: "fixture-player", password: "synthetic-password" },
    });
    expect(login.statusCode, login.body).toBe(200);
    const first = login.json();
    const rotated = await app.inject({
      method: "POST", url: "/auth/launcher/refresh",
      payload: { refreshToken: first.refreshToken },
    });
    expect(rotated.statusCode).toBe(200);
    expect(Object.keys(rotated.json()).sort()).toEqual(Object.keys(first).sort());
    expect(Object.keys(rotated.json().account).sort()).toEqual(Object.keys(first.account).sort());
    expect(rotated.json().refreshToken).not.toBe(first.refreshToken);
    expect(rotated.json().accessToken).not.toBe(first.accessToken);

    const replay = await app.inject({
      method: "POST", url: "/auth/launcher/refresh",
      payload: { refreshToken: first.refreshToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toEqual({ error: "authentication_failed" });
    const revokedReplacement = await app.inject({
      method: "POST", url: "/auth/launcher/refresh",
      payload: { refreshToken: rotated.json().refreshToken },
    });
    expect(revokedReplacement.statusCode).toBe(401);
    await app.close();
  });

  it("logs out idempotently without revealing whether a credential exists", async () => {
    const { app } = await appFor();
    for (const refreshToken of ["A".repeat(43), "A".repeat(43), "B".repeat(43)]) {
      const response = await app.inject({
        method: "POST", url: "/auth/launcher/logout", payload: { refreshToken },
      });
      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    await app.close();
  });

  it("returns stable errors for malformed, non-JSON, and oversized input", async () => {
    const { app } = await appFor();
    const malformed = await app.inject({
      method: "POST", url: "/auth/launcher/refresh",
      headers: { "content-type": "application/json" }, payload: "{",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toEqual({ error: "request_invalid" });
    const unsupported = await app.inject({
      method: "POST", url: "/auth/launcher/login",
      headers: { "content-type": "text/plain" }, payload: "secret",
    });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json()).toEqual({ error: "unsupported_media_type" });
    const oversized = await app.inject({
      method: "POST", url: "/auth/launcher/refresh",
      payload: { refreshToken: "x".repeat(5_000) },
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: "request_too_large" });
    await app.close();
  });

  it.each([[901, 2_592_000], [900, 2_592_001]])(
    "fails closed for unsafe access/refresh lifetimes (%i, %i)",
    async (accessLifetimeSeconds, refreshLifetimeSeconds) => {
      await expect(appFor({ accessLifetimeSeconds, refreshLifetimeSeconds }))
        .rejects.toThrow("launcher_auth_dependencies_required");
    },
  );

  it.each([
    ["short output", (length: number) => new Uint8Array(Math.max(1, length - 1)).fill(9)],
    ["repeated output", (length: number) => new Uint8Array(length).fill(9)],
  ])("fails closed when the credential generator produces %s", async (_label, bytes) => {
    const sessions = new MemoryLauncherSessions();
    const app = await buildApp({
      mode: "test",
      dependencies: {
        clock: { now: () => new Date(now) },
        random: {
          bytes,
          uuidV7: () => "01987056-0000-7000-8000-000000000798",
        },
      },
      passwordService: {
        hash: async () => "$argon2id$dummy",
        verify: async () => true,
        assertAcceptable: async () => {},
        needsRehash: () => false,
      },
      launcherAuth: {
        accounts: accountRepository(),
        sessions: sessions as SessionRepository,
        accessDigestKey: new Uint8Array(32).fill(41),
        refreshDigestKey: new Uint8Array(32).fill(42),
        accessLifetimeSeconds: 900,
        refreshLifetimeSeconds: 2_592_000,
      },
    });
    const response = await app.inject({
      method: "POST", url: "/auth/launcher/login",
      payload: { identity: "fixture-player", password: "synthetic-password" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: "authentication_unavailable" });
    expect(sessions.issued).toEqual([]);
    await app.close();
  });
});
