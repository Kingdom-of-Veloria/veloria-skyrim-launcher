import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type {
  GameTicketIssue,
  GameTicketIssueResult,
  TicketClaims,
  TicketConsumption,
  TicketRepository,
} from "../src/repositories/tickets.js";
import { GameTicketService } from "../src/services/game-tickets.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const audience = "skymp:test:veloria-one";
const accountId = "01987056-0000-7000-8000-000000000811";
const ticketId = "01987056-0000-7000-8000-000000000812";
const accessToken = "A".repeat(43);
const accessDigestKey = Buffer.alloc(32, 0x41);
const ticketDigestKey = Buffer.alloc(32, 0x42);
const auditSourceDigestKey = Buffer.alloc(32, 0x43);

class MemoryTicketRepository implements TicketRepository {
  readonly issues: GameTicketIssue[] = [];
  readonly consumptions: TicketConsumption[] = [];
  issueResult: GameTicketIssueResult = "issued";
  consumeResult: TicketClaims | null = {
    ticketId,
    accountId,
    characterId: accountId,
    purpose: "admission",
    audience,
    environment: "test",
    expiresAt: new Date("2026-08-04T12:01:00.000Z"),
  };

  async issue(input: GameTicketIssue): Promise<GameTicketIssueResult> {
    this.issues.push(input);
    return this.issueResult;
  }

  async consume(input: TicketConsumption): Promise<TicketClaims | null> {
    this.consumptions.push(input);
    const result = this.consumeResult;
    this.consumeResult = null;
    return result;
  }
}

function deterministicDependencies() {
  let counter = 0;
  return {
    clock: { now: () => new Date(now) },
    random: {
      bytes: (length: number) => new Uint8Array(length).fill(++counter),
      uuidV7: () => `01987056-0000-7000-8000-${String(++counter).padStart(12, "0")}`,
    },
  };
}

function serviceFor(repository = new MemoryTicketRepository(), options: {
  lifetimeSeconds?: number;
  configuredAudience?: string;
  randomBytes?: (length: number) => Uint8Array;
} = {}) {
  const dependencies = deterministicDependencies();
  if (options.randomBytes) dependencies.random.bytes = options.randomBytes;
  const service = new GameTicketService({
    tickets: repository,
    ...dependencies,
    accessDigestKey,
    ticketDigestKey,
    auditSourceDigestKey,
    audience: options.configuredAudience ?? audience,
    environment: "test",
    lifetimeSeconds: options.lifetimeSeconds ?? 60,
  });
  return { service, repository };
}

async function appFor(repository = new MemoryTicketRepository()) {
  const dependencies = deterministicDependencies();
  const app = await buildApp({
    mode: "test",
    dependencies,
    gameTickets: {
      repository,
      accessDigestKey,
      ticketDigestKey,
      auditSourceDigestKey,
      audience,
      lifetimeSeconds: 60,
    },
  });
  return { app, repository };
}

describe("game-ticket service", () => {
  it("issues 256-bit opaque tickets while passing only purpose-bound digests to storage", async () => {
    const { service, repository } = serviceFor();
    const response = await service.issue(accessToken, "203.0.113.20");

    expect(response).toEqual({ ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), expiresIn: 60 });
    expect(repository.issues).toHaveLength(1);
    expect(repository.issues[0]).toMatchObject({
      purpose: "admission",
      audience,
      environment: "test",
      expiresAt: new Date("2026-08-04T12:01:00.000Z"),
      createdAt: now,
    });
    expect(repository.issues[0]?.accessDigest).toEqual(
      createHmac("sha256", accessDigestKey)
        .update("veloria:launcher-access:v1\0", "utf8")
        .update(accessToken, "utf8")
        .digest(),
    );
    expect(repository.issues[0]?.ticketDigest).toEqual(
      createHmac("sha256", ticketDigestKey)
        .update("veloria:game-ticket:v1\0", "utf8")
        .update(response.ticket, "utf8")
        .digest(),
    );
    expect(repository.issues[0]?.ticketDigest).not.toEqual(
      createHash("sha256").update(response.ticket).digest(),
    );
    const storedBoundary = JSON.stringify(repository.issues);
    expect(storedBoundary).not.toContain(accessToken);
    expect(storedBoundary).not.toContain(response.ticket);
    expect(storedBoundary).not.toContain("203.0.113.20");
  });

  it.each([
    ["expired or missing access", "invalid_access", "authentication_failed"],
    ["unverified, disabled, unwhitelisted, or unapproved account", "not_ready", "account_not_ready"],
  ] as const)("fails closed for %s", async (_label, repositoryResult, errorCode) => {
    const repository = new MemoryTicketRepository();
    repository.issueResult = repositoryResult;
    const { service } = serviceFor(repository);
    await expect(service.issue(accessToken, "203.0.113.20")).rejects.toMatchObject({ code: errorCode });
  });

  it("rejects malformed launcher access credentials before repository contact", async () => {
    const { service, repository } = serviceFor();
    await expect(service.issue("not-an-access-token", "203.0.113.20"))
      .rejects.toMatchObject({ code: "authentication_failed" });
    expect(repository.issues).toEqual([]);
  });

  it("consumes only a well-formed ticket for the exact configured audience", async () => {
    const { service, repository } = serviceFor();
    const ticket = "T".repeat(43);
    await expect(service.consumeGameTicket(ticket, "wrong-audience", now)).resolves.toBeNull();
    await expect(service.consumeGameTicket("malformed", audience, now)).resolves.toBeNull();
    expect(repository.consumptions).toEqual([]);

    await expect(service.consumeGameTicket(ticket, audience, now)).resolves.toMatchObject({
      ticketId,
      accountId,
      characterId: accountId,
      audience,
    });
    expect(repository.consumptions).toHaveLength(1);
    expect(repository.consumptions[0]?.environment).toBe("test");
    expect(repository.consumptions[0]?.ticketDigest).toEqual(
      createHmac("sha256", ticketDigestKey)
        .update("veloria:game-ticket:v1\0", "utf8")
        .update(ticket, "utf8")
        .digest(),
    );
    expect(JSON.stringify(repository.consumptions)).not.toContain(ticket);
  });

  it.each([0, 61])("rejects an unsafe %i-second ticket lifetime", (lifetimeSeconds) => {
    expect(() => serviceFor(new MemoryTicketRepository(), { lifetimeSeconds }))
      .toThrow("game_ticket_configuration_invalid");
  });

  it.each([
    "skymp:test:veloria-one,skymp:test:other",
    "skymp:test:other",
    "SKYMP:test",
    "",
    "x".repeat(129),
  ])(
    "rejects unsafe or ambiguous audience configuration %j",
    (configuredAudience) => {
      expect(() => serviceFor(new MemoryTicketRepository(), { configuredAudience }))
        .toThrow("game_ticket_configuration_invalid");
    },
  );

  it("fails closed when random output is shorter than 256 bits", async () => {
    const { service, repository } = serviceFor(new MemoryTicketRepository(), {
      randomBytes: (length) => new Uint8Array(length - 1),
    });
    await expect(service.issue(accessToken, "203.0.113.20"))
      .rejects.toMatchObject({ code: "ticket_unavailable" });
    expect(repository.issues).toEqual([]);
  });
});

describe("POST /auth/game-ticket", () => {
  it("accepts only a launcher bearer access credential and returns the exact no-store response", async () => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u), expiresIn: 60 });
    expect(Object.keys(response.json()).sort()).toEqual(["expiresIn", "ticket"]);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers.pragma).toBe("no-cache");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(repository.issues[0]?.audience).toBe(audience);
    await app.close();
  });

  it.each([
    ["missing credential", {}],
    ["web cookie", { cookie: `veloria_session=${"W".repeat(43)}` }],
    ["refresh bearer", { authorization: `Refresh ${"R".repeat(43)}` }],
    ["malformed bearer", { authorization: "Bearer malformed" }],
  ])("rejects %s without repository contact", async (_label, headers) => {
    const { app, repository } = await appFor();
    const response = await app.inject({ method: "POST", url: "/auth/game-ticket", headers });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "authentication_failed" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers.pragma).toBe("no-cache");
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it.each([
    ["invalid or expired access", "invalid_access", 401, "authentication_failed"],
    ["account readiness", "not_ready", 403, "account_not_ready"],
  ] as const)("returns a safe response for %s", async (_label, result, status, error) => {
    const repository = new MemoryTicketRepository();
    repository.issueResult = result;
    const { app } = await appFor(repository);
    const response = await app.inject({
      method: "POST", url: "/auth/game-ticket", headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ error });
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });

  it.each([
    ["empty object", JSON.stringify({}), { "content-type": "application/json" }],
    ["secret object", JSON.stringify({ password: "do-not-reflect-this-secret" }), { "content-type": "application/json" }],
    ["malformed JSON", "{\"password\":", { "content-type": "application/json" }],
    ["chunked body", JSON.stringify({}), { "content-type": "application/json", "transfer-encoding": "chunked" }],
  ])("rejects the %s body with one fixed response before ticket issuance", async (_label, payload, headers) => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}`, ...headers },
      payload,
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({ error: "request_invalid" });
    expect(Object.keys(response.json())).toEqual(["error"]);
    expect(response.body).not.toContain("do-not-reflect-this-secret");
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it("rejects an oversized body with one fixed response before ticket issuance", async () => {
    const { app, repository } = await appFor();
    const secret = "do-not-reflect-this-secret".repeat(8);
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      payload: JSON.stringify({ secret }),
    });
    expect(response.statusCode, response.body).toBe(413);
    expect(response.json()).toEqual({ error: "request_too_large" });
    expect(response.body).not.toContain(secret);
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it("accepts reqwest-style Content-Length 0 as the canonical bodyless request", async () => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}`, "content-length": "0" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      expiresIn: 60,
    });
    expect(repository.issues).toHaveLength(1);
    await app.close();
  });

  it.each([
    ["empty chunked framing", { "transfer-encoding": "chunked", "content-type": "application/json" }],
    ["non-canonical zero length", { "content-length": "00" }],
    ["multiple zero lengths", { "content-length": "0, 0" }],
    ["nonzero length", { "content-length": "1" }],
    ["overflow length", { "content-length": "18446744073709551616" }],
    ["length plus transfer encoding", { "content-length": "0", "transfer-encoding": "chunked" }],
  ])("rejects %s before authentication or ticket issuance", async (_label, framingHeaders) => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}`, ...framingHeaders },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({ error: "request_invalid" });
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it("rejects a body with an unsupported media type before ticket issuance", async () => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "text/plain" },
      payload: "do-not-reflect-this-secret",
    });
    expect(response.statusCode, response.body).toBe(415);
    expect(response.json()).toEqual({ error: "unsupported_media_type" });
    expect(response.body).not.toContain("do-not-reflect-this-secret");
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it("rejects an oversized Authorization header through the bounded request schema", async () => {
    const { app, repository } = await appFor();
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${"A".repeat(256)}` },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({ error: "request_invalid" });
    expect(repository.issues).toEqual([]);
    await app.close();
  });

  it("returns one exact 503 shape without reflecting repository failures", async () => {
    const repository = new MemoryTicketRepository();
    repository.issue = async () => { throw new Error("do-not-reflect-this-secret"); };
    const { app } = await appFor(repository);
    const response = await app.inject({
      method: "POST",
      url: "/auth/game-ticket",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toEqual({ error: "ticket_unavailable" });
    expect(Object.keys(response.json())).toEqual(["error"]);
    expect(response.body).not.toContain("do-not-reflect-this-secret");
    await app.close();
  });
});
