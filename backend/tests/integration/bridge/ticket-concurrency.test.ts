import { createHash, createHmac } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../../src/app.js";
import { MySqlSkyMpServerMetadataProvider } from "../../../src/bridge/repositories/servers.js";
import type { ServerKeyProvider } from "../../../src/bridge/security/server-keys.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { bufferToUuid, uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1_000));
const audience = "skymp:test:veloria-one";
const ticketDigestKey = Buffer.alloc(32, 0x72);
const ticketDomain = "veloria:game-ticket:v1\0";
const servers = {
  first: {
    id: "01989c20-0000-7000-8000-000000000001",
    secret: Buffer.alloc(32, 0x31),
  },
  second: {
    id: "01989c20-0000-7000-8000-000000000002",
    secret: Buffer.alloc(32, 0x32),
  },
  noAdmission: {
    id: "01989c20-0000-7000-8000-000000000003",
    secret: Buffer.alloc(32, 0x33),
  },
  disabled: {
    id: "01989c20-0000-7000-8000-000000000004",
    secret: Buffer.alloc(32, 0x34),
  },
  wrongEnvironment: {
    id: "01989c20-0000-7000-8000-000000000005",
    secret: Buffer.alloc(32, 0x35),
  },
} as const;

let database: TestMariaDb;
let idCounter = 1_000;

function uuid(): string {
  return `01989c20-0000-7000-8000-${String(idCounter++).padStart(12, "0")}`;
}

function digestTicket(ticket: string): Buffer {
  return createHmac("sha256", ticketDigestKey).update(ticketDomain, "utf8").update(ticket, "utf8").digest();
}

function ticketValue(seed: number): string {
  return Buffer.alloc(32, seed).toString("base64url");
}

function signingSecret(serverId: string): Buffer {
  const match = Object.values(servers).find((server) => server.id === serverId);
  if (!match) throw new Error("synthetic_server_missing");
  return match.secret;
}

function authHeaders(body: Buffer, url: string, nonce: string, serverId: string) {
  const canonical = [
    "KOV-HMAC-V1",
    "POST",
    url,
    createHash("sha256").update(body).digest("hex"),
    timestamp,
    nonce,
    serverId,
    "v1",
  ].join("\n");
  return {
    "content-type": "application/json",
    "x-kov-server-id": serverId,
    "x-kov-key-version": "v1",
    "x-kov-timestamp": timestamp,
    "x-kov-nonce": nonce,
    "x-kov-signature": createHmac("sha256", signingSecret(serverId))
      .update(canonical, "utf8")
      .digest("base64url"),
  };
}

function serverKeyProvider(): ServerKeyProvider {
  return {
    async getServerKeys(serverId) {
      const match = Object.values(servers).find((server) => server.id === serverId);
      return match
        ? { serverId, current: { version: "v1", secret: match.secret } }
        : null;
    },
  };
}

async function createServer(options: {
  id: string;
  environment?: "development" | "test";
  status?: "active" | "disabled";
  capabilities?: readonly string[];
}) {
  await database.pool.execute(
    `INSERT INTO skymp_servers (
      id, environment, status, public_name, current_key_version, next_key_version,
      capabilities, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'v1', NULL, ?, ?, ?)`,
    [
      uuidToBuffer(options.id),
      options.environment ?? "test",
      options.status ?? "active",
      `Synthetic ${options.id.slice(-4)}`,
      JSON.stringify({ version: 1, allowed: options.capabilities ?? ["admission"] }),
      now,
      now,
    ],
  );
}

async function createTicket(options: {
  seed: number;
  state?: "active" | "locked" | "disabled";
  verified?: boolean;
  gameReady?: boolean;
  whitelistState?: "approved" | "pending" | "denied";
  accountAuthVersion?: number;
  ticketAuthVersion?: number;
  ticketAudience?: string;
  ticketEnvironment?: "development" | "test" | "production";
  createdAt?: Date;
  expiresAt?: Date;
  consumedAt?: Date | null;
}) {
  const accountId = uuid();
  const gameTicketId = uuid();
  const ticket = ticketValue(options.seed);
  const accountAuthVersion = options.accountAuthVersion ?? 1;
  const displayName = `Task Four Hero ${options.seed}`;
  const email = `task4-${options.seed}@example.test`;
  await database.pool.execute(
    `INSERT INTO accounts (
      id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
      whitelist_state, version, auth_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, ?, ?, ?, 1, ?, ?, ?)`,
    [
      uuidToBuffer(accountId), email, Buffer.from(email), displayName, Buffer.from(displayName.toLowerCase()),
      options.verified === false ? null : now, now, options.state ?? "active",
      options.gameReady === false ? 0 : 1, options.whitelistState ?? "approved",
      accountAuthVersion, now, now,
    ],
  );
  await database.pool.execute(
    `INSERT INTO game_tickets (
      id, ticket_digest, account_id, auth_version, purpose, audience, environment,
      expires_at, consumed_at, created_at
    ) VALUES (?, ?, ?, ?, 'admission', ?, ?, ?, ?, ?)`,
    [
      uuidToBuffer(gameTicketId), digestTicket(ticket), uuidToBuffer(accountId),
      options.ticketAuthVersion ?? accountAuthVersion,
      Buffer.from(options.ticketAudience ?? audience), options.ticketEnvironment ?? "test",
      options.expiresAt ?? new Date("2026-08-04T12:00:50.000Z"),
      options.consumedAt ?? null,
      options.createdAt ?? new Date("2026-08-04T11:59:50.000Z"),
    ],
  );
  return { accountId, gameTicketId, ticket, displayName };
}

function signal() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return { reached, release };
}

async function buildIntegrationApp(options: {
  clock?: () => Date;
  admissionPool?: Pool;
} = {}) {
  return buildApp({
    mode: "test",
    dependencies: {
      clock: { now: options.clock ?? (() => new Date(now)) },
      random: {
        bytes: (length: number) => Buffer.alloc(length, 0x55),
        uuidV7: uuid,
      },
    },
    skyMpAuthentication: {
      serverKeys: serverKeyProvider(),
      servers: new MySqlSkyMpServerMetadataProvider(database.pool),
    },
    authoritativeSkyMpAdmission: {
      databasePool: options.admissionPool ?? database.pool,
      ticketDigestKey,
      audience,
    },
  } as never);
}

async function consume(app: Awaited<ReturnType<typeof buildIntegrationApp>>, options: {
  ticket: string;
  actorReference: string;
  nonce: string;
  serverId: string;
}) {
  const url = "/internal/skymp/v1/admissions/consume";
  const body = Buffer.from(JSON.stringify({
    ticket: options.ticket,
    actorReference: options.actorReference,
  }), "utf8");
  return app.inject({
    method: "POST",
    url,
    headers: authHeaders(body, url, options.nonce, options.serverId),
    payload: body,
  });
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  await createServer(servers.first);
  await createServer(servers.second);
  await createServer({ ...servers.noAdmission, capabilities: ["actions"] });
  await createServer({ ...servers.disabled, status: "disabled" });
  await createServer({ ...servers.wrongEnvironment, environment: "development" });
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("MariaDB SkyMP ticket admission", () => {
  it("admits exactly one of twenty concurrent requests across two servers in one durable transaction", async () => {
    const issued = await createTicket({ seed: 31 });
    const app = await buildIntegrationApp();
    const responses = await Promise.all(Array.from({ length: 20 }, (_unused, index) => consume(app, {
      ticket: issued.ticket,
      actorReference: `actor:concurrent-${index}`,
      nonce: `task4-concurrent-nonce-${String(index).padStart(4, "0")}`,
      serverId: index % 2 === 0 ? servers.first.id : servers.second.id,
    })));

    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.statusCode === 403)).toHaveLength(19);
    expect(responses.filter((response) => response.statusCode === 403)
      .every((response) => response.body === '{"code":"admission_denied"}')).toBe(true);
    expect(responses.every((response) => response.headers["cache-control"] === "no-store")).toBe(true);

    const success = responses.find((response) => response.statusCode === 200)!;
    expect(success.json()).toEqual({
      bindingId: expect.any(String),
      character: { id: issued.accountId, displayName: issued.displayName },
      expiresAt: "2026-08-04T12:00:50.000Z",
      eventStreamId: expect.any(String),
    });
    const responseBody = success.body;
    expect(responseBody).not.toContain(issued.ticket);
    expect(responseBody).not.toContain("ticketDigest");
    expect(responseBody).not.toContain("nonce");
    expect(responseBody).not.toContain("email");

    const [ticketRows] = await database.pool.query<RowDataPacket[]>(
      `SELECT consumed_at, consumed_by_server_id, consumed_actor_reference
       FROM game_tickets WHERE id = ?`,
      [uuidToBuffer(issued.gameTicketId)],
    );
    expect(ticketRows).toHaveLength(1);
    expect(ticketRows[0]?.consumed_at).toEqual(now);
    expect([servers.first.id, servers.second.id]).toContain(bufferToUuid(ticketRows[0]?.consumed_by_server_id));
    expect(ticketRows[0]?.consumed_actor_reference).toMatch(/^actor:concurrent-[0-9]+$/u);

    const [bindings] = await database.pool.query<RowDataPacket[]>(
      `SELECT id, account_id, character_id, game_ticket_id, state, version
       FROM game_connections WHERE game_ticket_id = ?`,
      [uuidToBuffer(issued.gameTicketId)],
    );
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      account_id: uuidToBuffer(issued.accountId),
      character_id: uuidToBuffer(issued.accountId),
      game_ticket_id: uuidToBuffer(issued.gameTicketId),
      state: "active",
      version: "1",
    });
    expect(bufferToUuid(bindings[0]?.id)).toBe(success.json().bindingId);

    const [streams] = await database.pool.query<RowDataPacket[]>(
      "SELECT id, character_id, stream_kind, next_sequence FROM character_event_streams WHERE character_id = ?",
      [uuidToBuffer(issued.accountId)],
    );
    expect(streams).toHaveLength(1);
    expect(streams[0]).toMatchObject({
      character_id: uuidToBuffer(issued.accountId),
      stream_kind: "character",
      next_sequence: "1",
    });
    expect(bufferToUuid(streams[0]?.id)).toBe(success.json().eventStreamId);

    const [nonces] = await database.pool.query<RowDataPacket[]>(
      "SELECT server_id, nonce_digest FROM security_nonces",
    );
    expect(nonces).toHaveLength(1);
    expect(nonces[0]?.nonce_digest).toHaveLength(32);
    const [audits] = await database.pool.query<RowDataPacket[]>(
      `SELECT category, result, account_id FROM auth_audit
       WHERE category = 'ticket_consumed' AND account_id = ?`,
      [uuidToBuffer(issued.accountId)],
    );
    expect(audits).toEqual([{
      category: "ticket_consumed",
      result: "succeeded",
      account_id: uuidToBuffer(issued.accountId),
    }]);
    await app.close();
  });

  it("rechecks ticket and durable nonce freshness after waiting on the account lock", async () => {
    const issued = await createTicket({
      seed: 45,
      expiresAt: new Date("2026-08-04T12:00:01.000Z"),
      createdAt: new Date("2026-08-04T11:59:01.000Z"),
    });
    let currentTime = new Date(now);
    const accountLockReached = signal();
    const admissionPool = {
      getConnection: async () => {
        const connection = await database.pool.getConnection();
        return {
          beginTransaction: () => connection.beginTransaction(),
          commit: () => connection.commit(),
          rollback: () => connection.rollback(),
          release: () => connection.release(),
          execute(sql: string, values: unknown[]) {
            if (sql.includes("FROM accounts WHERE id")) accountLockReached.release();
            return connection.execute(sql, values);
          },
        } as unknown as PoolConnection;
      },
    } as unknown as Pool;
    const blocker = await database.pool.getConnection();
    const app = await buildIntegrationApp({
      clock: () => new Date(currentTime),
      admissionPool,
    });
    let committed = false;
    try {
      await blocker.beginTransaction();
      await blocker.execute("SELECT id FROM accounts WHERE id = ? FOR UPDATE", [uuidToBuffer(issued.accountId)]);
      const pending = consume(app, {
        ticket: issued.ticket,
        actorReference: "actor:lock-delayed",
        nonce: "task4-lock-delay-nonce-0001",
        serverId: servers.first.id,
      });
      await accountLockReached.reached;
      currentTime = new Date("2026-08-04T12:02:01.000Z");
      await blocker.commit();
      committed = true;

      const response = await pending;
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ code: "admission_denied" });
      const [tickets] = await database.pool.query<RowDataPacket[]>(
        "SELECT consumed_at FROM game_tickets WHERE id = ?",
        [uuidToBuffer(issued.gameTicketId)],
      );
      expect(tickets).toEqual([{ consumed_at: null }]);
      const [nonces] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM security_nonces WHERE server_id = ? AND nonce_digest = ?",
        [
          uuidToBuffer(servers.first.id),
          createHash("sha256").update("task4-lock-delay-nonce-0001").digest(),
        ],
      );
      expect(nonces).toEqual([]);
      const [bindings] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM game_connections WHERE game_ticket_id = ?",
        [uuidToBuffer(issued.gameTicketId)],
      );
      expect(bindings).toEqual([]);
    } finally {
      if (!committed) await blocker.rollback();
      blocker.release();
      await app.close();
    }
  });

  it.each([
    ["wrong audience", { ticketAudience: "skymp:test:other" }],
    ["wrong environment", { ticketEnvironment: "development" as const }],
    ["expired ticket", { expiresAt: now }],
    ["already consumed ticket", { consumedAt: new Date("2026-08-04T11:59:59.000Z") }],
    ["disabled account", { state: "disabled" as const }],
    ["unverified account", { verified: false }],
    ["unready account", { gameReady: false }],
    ["pending whitelist", { whitelistState: "pending" as const }],
    ["stale ticket auth version", { accountAuthVersion: 2, ticketAuthVersion: 1 }],
  ])("denies %s without durable partial writes", async (_label, overrides) => {
    const seed = idCounter % 200;
    const issued = await createTicket({ seed, ...overrides });
    const app = await buildIntegrationApp();
    const response = await consume(app, {
      ticket: issued.ticket,
      actorReference: `actor:denied-${seed}`,
      nonce: `task4-gate-${seed}-nonce-00000001`,
      serverId: servers.first.id,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ code: "admission_denied" });
    const [bindings] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM game_connections WHERE game_ticket_id = ?",
      [uuidToBuffer(issued.gameTicketId)],
    );
    expect(bindings).toEqual([]);
    const [streams] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM character_event_streams WHERE character_id = ?",
      [uuidToBuffer(issued.accountId)],
    );
    expect(streams).toEqual([]);
    await app.close();
  });

  it("enforces current server capability, status, and environment", async () => {
    const app = await buildIntegrationApp();
    for (const [index, server] of [servers.noAdmission, servers.disabled, servers.wrongEnvironment].entries()) {
      const issued = await createTicket({ seed: 80 + index });
      const response = await consume(app, {
        ticket: issued.ticket,
        actorReference: `actor:server-gate-${index}`,
        nonce: `task4-server-gate-${index}-nonce-0001`,
        serverId: server.id,
      });
      expect(response.statusCode).toBe(index === 0 ? 403 : 401);
      expect(response.json()).toEqual({ code: index === 0 ? "admission_denied" : "skymp_auth_failed" });
    }
    await app.close();
  });

  it("closes only the owning server binding and repeats owned close without another version advance", async () => {
    const issued = await createTicket({ seed: 94 });
    const app = await buildIntegrationApp();
    const admitted = await consume(app, {
      ticket: issued.ticket,
      actorReference: "actor:close-owned",
      nonce: "task4-close-admit-nonce-0001",
      serverId: servers.first.id,
    });
    expect(admitted.statusCode).toBe(200);
    const bindingId = admitted.json().bindingId as string;
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = Buffer.from("{}", "utf8");

    const foreign = await app.inject({
      method: "POST",
      url,
      headers: authHeaders(requestBody, url, "task4-foreign-close-nonce-0001", servers.second.id),
      payload: requestBody,
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual({ code: "connection_not_found" });
    expect(foreign.body).not.toContain(bindingId);

    const closeResponses = [];
    for (const nonce of ["task4-owned-close-nonce-0001", "task4-owned-close-nonce-0002"]) {
      closeResponses.push(await app.inject({
        method: "POST",
        url,
        headers: authHeaders(requestBody, url, nonce, servers.first.id),
        payload: requestBody,
      }));
    }
    expect(closeResponses.map((response) => [response.statusCode, response.json()])).toEqual([
      [200, { closed: true }],
      [200, { closed: true }],
    ]);

    const [bindings] = await database.pool.query<RowDataPacket[]>(
      "SELECT server_id, state, version, closed_at FROM game_connections WHERE id = ?",
      [uuidToBuffer(bindingId)],
    );
    expect(bindings).toEqual([{
      server_id: uuidToBuffer(servers.first.id),
      state: "closed",
      version: "2",
      closed_at: now,
    }]);
    await app.close();
  });

  it("rechecks durable nonce freshness after waiting on the binding lock", async () => {
    const issued = await createTicket({ seed: 108 });
    const admissionApp = await buildIntegrationApp();
    const admitted = await consume(admissionApp, {
      ticket: issued.ticket,
      actorReference: "actor:close-lock-delayed",
      nonce: "task4-close-lock-admit-nonce-0001",
      serverId: servers.first.id,
    });
    expect(admitted.statusCode).toBe(200);
    const bindingId = admitted.json().bindingId as string;
    await admissionApp.close();

    let currentTime = new Date(now);
    const bindingLockReached = signal();
    const admissionPool = {
      getConnection: async () => {
        const connection = await database.pool.getConnection();
        return {
          beginTransaction: () => connection.beginTransaction(),
          commit: () => connection.commit(),
          rollback: () => connection.rollback(),
          release: () => connection.release(),
          execute(sql: string, values: unknown[]) {
            if (sql.includes("FROM game_connections")) bindingLockReached.release();
            return connection.execute(sql, values);
          },
        } as unknown as PoolConnection;
      },
    } as unknown as Pool;
    const blocker = await database.pool.getConnection();
    const closeApp = await buildIntegrationApp({
      clock: () => new Date(currentTime),
      admissionPool,
    });
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = Buffer.from("{}", "utf8");
    let committed = false;
    try {
      await blocker.beginTransaction();
      await blocker.execute("SELECT id FROM game_connections WHERE id = ? FOR UPDATE", [uuidToBuffer(bindingId)]);
      const pending = closeApp.inject({
        method: "POST",
        url,
        headers: authHeaders(requestBody, url, "task4-close-lock-delay-nonce-0001", servers.first.id),
        payload: requestBody,
      });
      await bindingLockReached.reached;
      currentTime = new Date("2026-08-04T12:02:01.000Z");
      await blocker.commit();
      committed = true;

      const response = await pending;
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ code: "admission_unavailable" });
      const [bindings] = await database.pool.query<RowDataPacket[]>(
        "SELECT state, version, closed_at FROM game_connections WHERE id = ?",
        [uuidToBuffer(bindingId)],
      );
      expect(bindings).toEqual([{ state: "active", version: "1", closed_at: null }]);
      const [nonces] = await database.pool.query<RowDataPacket[]>(
        "SELECT id FROM security_nonces WHERE server_id = ? AND nonce_digest = ?",
        [
          uuidToBuffer(servers.first.id),
          createHash("sha256").update("task4-close-lock-delay-nonce-0001").digest(),
        ],
      );
      expect(nonces).toEqual([]);
    } finally {
      if (!committed) await blocker.rollback();
      blocker.release();
      await closeApp.close();
    }
  });

  it("rechecks durable nonce freshness after waiting on the server foreign-key lock", async () => {
    const issued = await createTicket({ seed: 119 });
    const admissionApp = await buildIntegrationApp();
    const admitted = await consume(admissionApp, {
      ticket: issued.ticket,
      actorReference: "actor:close-server-lock-delayed",
      nonce: "task4-close-server-admit-nonce-0001",
      serverId: servers.first.id,
    });
    expect(admitted.statusCode).toBe(200);
    const bindingId = admitted.json().bindingId as string;
    await admissionApp.close();

    let currentTime = new Date(now);
    const serverLockReached = signal();
    const admissionPool = {
      getConnection: async () => {
        const connection = await database.pool.getConnection();
        return {
          beginTransaction: () => connection.beginTransaction(),
          commit: () => connection.commit(),
          rollback: () => connection.rollback(),
          release: () => connection.release(),
          execute(sql: string, values: unknown[]) {
            if (sql.includes("FROM skymp_servers") || sql.includes("INSERT INTO security_nonces")) {
              serverLockReached.release();
            }
            return connection.execute(sql, values);
          },
        } as unknown as PoolConnection;
      },
    } as unknown as Pool;
    const blocker = await database.pool.getConnection();
    const closeApp = await buildIntegrationApp({
      clock: () => new Date(currentTime),
      admissionPool,
    });
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = Buffer.from("{}", "utf8");
    let committed = false;
    try {
      await blocker.beginTransaction();
      await blocker.execute("SELECT id FROM skymp_servers WHERE id = ? FOR UPDATE", [uuidToBuffer(servers.first.id)]);
      const pending = closeApp.inject({
        method: "POST",
        url,
        headers: authHeaders(requestBody, url, "task4-close-server-lock-nonce-0001", servers.first.id),
        payload: requestBody,
      });
      await serverLockReached.reached;
      currentTime = new Date("2026-08-04T12:02:01.000Z");
      await blocker.commit();
      committed = true;

      const response = await pending;
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ code: "admission_unavailable" });
      const [bindings] = await database.pool.query<RowDataPacket[]>(
        "SELECT state, version, closed_at FROM game_connections WHERE id = ?",
        [uuidToBuffer(bindingId)],
      );
      expect(bindings).toEqual([{ state: "active", version: "1", closed_at: null }]);
    } finally {
      if (!committed) await blocker.rollback();
      blocker.release();
      await closeApp.close();
    }
  });

  it("rejects a foreign close without waiting on the locked primary row while the owner still waits", async () => {
    const issued = await createTicket({ seed: 127 });
    const app = await buildIntegrationApp();
    const admitted = await consume(app, {
      ticket: issued.ticket,
      actorReference: "actor:ownership-index",
      nonce: "task4-ownership-index-admit-0001",
      serverId: servers.first.id,
    });
    expect(admitted.statusCode).toBe(200);
    const bindingId = admitted.json().bindingId as string;
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = Buffer.from("{}", "utf8");
    const blocker = await database.pool.getConnection();
    let committed = false;
    try {
      await blocker.beginTransaction();
      await blocker.execute(
        "SELECT id FROM game_connections WHERE id = ? FOR UPDATE",
        [uuidToBuffer(bindingId)],
      );

      const foreignPending = app.inject({
        method: "POST",
        url,
        headers: authHeaders(requestBody, url, "task4-ownership-index-foreign-0001", servers.second.id),
        payload: requestBody,
      });
      const foreignResult = await Promise.race([
        foreignPending.then((response) => ({ kind: "response" as const, response })),
        new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 750)),
      ]);
      expect(foreignResult.kind).toBe("response");
      if (foreignResult.kind !== "response") throw new Error("foreign_close_waited_on_primary_row");
      expect(foreignResult.response.statusCode).toBe(404);
      expect(foreignResult.response.json()).toEqual({ code: "connection_not_found" });

      const ownedPending = app.inject({
        method: "POST",
        url,
        headers: authHeaders(requestBody, url, "task4-ownership-index-owned-0001", servers.first.id),
        payload: requestBody,
      });
      const ownedEarly = await Promise.race([
        ownedPending.then(() => "settled" as const),
        new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 250)),
      ]);
      expect(ownedEarly).toBe("waiting");

      await blocker.commit();
      committed = true;
      const owned = await ownedPending;
      expect(owned.statusCode).toBe(200);
      expect(owned.json()).toEqual({ closed: true });
    } finally {
      if (!committed) await blocker.rollback();
      blocker.release();
      await app.close();
    }
  });

  it("locks the server before the owned binding to preserve admission lock order", async () => {
    const issued = await createTicket({ seed: 130 });
    const admissionApp = await buildIntegrationApp();
    const admitted = await consume(admissionApp, {
      ticket: issued.ticket,
      actorReference: "actor:close-lock-order",
      nonce: "task4-close-order-admit-nonce-0001",
      serverId: servers.first.id,
    });
    expect(admitted.statusCode).toBe(200);
    const bindingId = admitted.json().bindingId as string;
    await admissionApp.close();

    const lockOrder: string[] = [];
    const admissionPool = {
      getConnection: async () => {
        const connection = await database.pool.getConnection();
        return {
          beginTransaction: () => connection.beginTransaction(),
          commit: () => connection.commit(),
          rollback: () => connection.rollback(),
          release: () => connection.release(),
          execute(sql: string, values: unknown[]) {
            if (sql.includes("FOR UPDATE") && sql.includes("skymp_servers")) lockOrder.push("server");
            if (sql.includes("FOR UPDATE") && sql.includes("game_connections")) lockOrder.push("binding");
            return connection.execute(sql, values);
          },
        } as unknown as PoolConnection;
      },
    } as unknown as Pool;
    const closeApp = await buildIntegrationApp({ admissionPool });
    const url = `/internal/skymp/v1/connections/${bindingId}/close`;
    const requestBody = Buffer.from("{}", "utf8");
    const response = await closeApp.inject({
      method: "POST",
      url,
      headers: authHeaders(requestBody, url, "task4-close-order-nonce-0001", servers.first.id),
      payload: requestBody,
    });
    expect(response.statusCode).toBe(200);
    expect(lockOrder).toEqual(["server", "binding"]);
    await closeApp.close();
  });

  it("rolls back the nonce, ticket, stream, and binding when the authoritative consume audit fails", async () => {
    const issued = await createTicket({ seed: 201 });
    const app = await buildIntegrationApp();
    await database.pool.query(
      `CREATE TRIGGER task4_fail_consume_audit BEFORE INSERT ON auth_audit
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic admission audit failure'`,
    );
    try {
      const response = await consume(app, {
        ticket: issued.ticket,
        actorReference: "actor:audit-rollback",
        nonce: "task4-audit-rollback-nonce-0001",
        serverId: servers.first.id,
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ code: "admission_unavailable" });
    } finally {
      await database.pool.query("DROP TRIGGER task4_fail_consume_audit");
      await app.close();
    }

    const [tickets] = await database.pool.query<RowDataPacket[]>(
      `SELECT consumed_at, consumed_by_server_id, consumed_actor_reference
       FROM game_tickets WHERE id = ?`,
      [uuidToBuffer(issued.gameTicketId)],
    );
    expect(tickets).toEqual([{
      consumed_at: null,
      consumed_by_server_id: null,
      consumed_actor_reference: null,
    }]);
    const [nonces] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM security_nonces WHERE nonce_digest = ?",
      [createHash("sha256").update("task4-audit-rollback-nonce-0001").digest()],
    );
    expect(nonces).toEqual([]);
    const [streams] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM character_event_streams WHERE character_id = ?",
      [uuidToBuffer(issued.accountId)],
    );
    expect(streams).toEqual([]);
    const [bindings] = await database.pool.query<RowDataPacket[]>(
      "SELECT id FROM game_connections WHERE game_ticket_id = ?",
      [uuidToBuffer(issued.gameTicketId)],
    );
    expect(bindings).toEqual([]);
  });
});
