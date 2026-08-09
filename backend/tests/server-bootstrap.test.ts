import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolOptions } from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { buildConfiguredAppForTest } from "../src/bootstrap.js";
import {
  buildApp,
  createAuthoritativeAcknowledgements,
  createAuthoritativeActionRegistry,
  createAuthoritativeWorldCellService,
} from "../src/app.js";
import type { ChannelKeyProvider } from "../src/bridge/events/event-mac.js";
import { loadConfig } from "../src/config.js";
import { createDatabasePoolForTest, DatabaseConfigurationError } from "../src/db/pool.js";

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const externalDirectory = path.resolve(backendRoot, "..", "..", "task-2-external-secrets");

function productionConfig() {
  return loadConfig({
    NODE_ENV: "production",
    PORT: "3000",
    PUBLIC_ORIGIN: "https://api.kingdomsofveloria.com",
    WEBSITE_ORIGIN: "https://kingdomsofveloria.com",
    DATABASE_URL: "mysql://synthetic-user:synthetic-password@db.example.test/account_api",
    DATABASE_CA_CERT_PATH: path.join(externalDirectory, "database-ca.pem"),
    TOKEN_PEPPER: "synthetic-token-pepper-that-is-at-least-thirty-two-bytes",
    COOKIE_SECRET: "synthetic-cookie-secret",
    SMTP_URL: "smtps://smtp.example.test",
    SMTP_FROM: "no-reply@kingdomsofveloria.com",
    BREACHED_PASSWORD_API: "https://api.pwnedpasswords.com",
    SEVEN_EDICTS_VERSION: "seven-edicts-v1",
    TRUSTED_PROXY_CIDRS: "10.0.0.0/8",
    REDIS_URL: "rediss://cache.example.test:6380",
    SKYMP_SERVER_KEYS_FILE: path.join(externalDirectory, "server-keys.json"),
    SKYMP_CHANNEL_KEYS_FILE: path.join(externalDirectory, "channel-keys.json"),
    SKYMP_OPERATOR_KEYS_FILE: path.join(externalDirectory, "operator-capabilities.json"),
    SKYMP_HMAC_CLOCK_SKEW_SECONDS: "30",
    SKYMP_NONCE_TTL_SECONDS: "120",
    ARGON2_MEMORY_COST_KIB: "19456",
    ARGON2_TIME_COST: "2",
    ARGON2_PARALLELISM: "1",
    WEB_SESSION_TTL_SECONDS: "28800",
    LAUNCHER_ACCESS_TTL_SECONDS: "900",
    LAUNCHER_REFRESH_TTL_SECONDS: "2592000",
    GAME_TICKET_AUDIENCE: "skymp:production:veloria-one",
    GAME_TICKET_TTL_SECONDS: "60",
    PASSWORD_RECOVERY_QUEUE_CAPACITY: "1000",
    PASSWORD_RECOVERY_REQUEST_TTL_SECONDS: "900",
    PASSWORD_RECOVERY_GLOBAL_LIMIT: "200",
    PASSWORD_RECOVERY_GLOBAL_WINDOW_SECONDS: "60",
    PASSWORD_RECOVERY_BATCH_SIZE: "8",
    PASSWORD_RECOVERY_WORKER_CONCURRENCY: "2",
    PASSWORD_RECOVERY_DISPATCH_INTERVAL_MS: "1000",
  });
}

describe("production server bootstrap", () => {
  it("injects the single production retry schedule into durable claim release", async () => {
    const executions: Array<{ sql: string; parameters: unknown[] }> = [];
    const connection = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      execute: async (sql: string, parameters: unknown[]) => {
        executions.push({ sql, parameters });
        return [{ affectedRows: 1 }, []];
      },
    };
    const attempts: number[] = [];
    const acknowledgements = createAuthoritativeAcknowledgements({
      pool: { getConnection: async () => connection } as never,
      retrySchedule: { delayMilliseconds: (attempt) => { attempts.push(attempt); return 1_234; } },
    });

    await acknowledgements.release([{
      event: { eventId: "01989c50-0000-7000-8000-000000000901" } as never,
      leaseOwner: "01989c50-0000-7000-8000-000000000902",
      leaseToken: "01989c50-0000-7000-8000-000000000903",
      leaseExpiresAt: new Date("2026-08-09T12:00:00.000Z"),
      deliveryAttempts: 4,
    }], "retry");

    expect(attempts).toEqual([4]);
    expect(executions).toHaveLength(1);
    expect(executions[0]?.sql).toContain("TIMESTAMPADD(MICROSECOND");
    expect(executions[0]?.parameters[0]).toBe(1_234_000);
  });

  it("constructs the dedicated authoritative world-cell service without Redis or character action dependencies", () => {
    const pool = { execute: async () => [[], []] } as never;
    const service = createAuthoritativeWorldCellService({ pool, random: {
      bytes: (length: number) => Buffer.alloc(length), uuidV7: () => "019b5000-0000-7000-8000-000000000099",
    } });
    expect(service).toBeInstanceOf(Object);
    expect(service).toHaveProperty("execute");
  });

  it("composes observation and economy registrations with their required capabilities", () => {
    const channelKeys: ChannelKeyProvider = {
      async getChannelKeys() {
        return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x51) } };
      },
    };
    const registry = createAuthoritativeActionRegistry({
      pool: { execute: async () => [[], []] },
      clock: { now: () => new Date("2026-08-05T12:00:00.000Z") },
      random: {
        bytes: (length: number) => Buffer.alloc(length, 0x52),
        uuidV7: () => "01989c50-0000-7000-8000-000000000501",
      },
      channelKeys,
    });

    expect(registry.resolve("bridge.observation.v1", 1).requiredCapabilities).toEqual(["actions"]);
    expect(registry.resolve("economy.transfer.v1", 1).requiredCapabilities)
      .toEqual(["actions", "economy.transfer"]);
  });

  it("keeps economy actions behind the signed internal route with no public transfer route", async () => {
    const app = await buildApp({
      mode: "test",
      skyMpAuthentication: {
        serverKeys: { async getServerKeys() { throw new Error("unsigned_request_reached_key_lookup"); } },
        servers: { async findServerById() { throw new Error("unsigned_request_reached_server_lookup"); } },
      },
      skyMpActions: { async execute() { throw new Error("unsigned_request_reached_semantics"); } },
    });
    const envelope = {
      contractVersion: 1,
      actionVersion: 1,
      bindingId: "01989c50-0000-7000-8000-000000000101",
      idempotencyKey: "01989c50-0000-7000-8000-000000000102",
      correlationId: "01989c50-0000-7000-8000-000000000103",
      actionType: "economy.transfer.v1",
      targets: [{ type: "actor", reference: "actor:target" }],
      observation: {
        actorReference: "actor:source",
        worldInstance: "world:veloria",
        observedAt: "2026-08-05T12:00:00.000Z",
      },
      intent: { amountMinor: "100" },
    };
    try {
      const unsigned = await app.inject({
        method: "POST", url: "/internal/skymp/v1/actions", payload: envelope,
      });
      expect(unsigned.statusCode).toBe(401);
      expect(unsigned.json()).toEqual({ code: "skymp_auth_failed" });

      const publicRequest = await app.inject({
        method: "POST", url: "/api/v1/economy/transfer", payload: envelope,
      });
      expect(publicRequest.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("binds all account dependencies and exposes every Task 4 through Task 6 route without production contact", async () => {
    const config = productionConfig();
    const pool = { end: async () => {} } as Pool;
    const syntheticMailer = { sendVerification: async () => {} };
    const syntheticBreachClient = {
      endpoint: "https://breaches.example.test/range",
      request: async () => { throw new Error("must not contact synthetic breach client at startup"); },
    };
    const app = await buildConfiguredAppForTest(config, {
      readUtf8File: async () => "synthetic-ca",
      createDatabasePool: () => pool,
      createMailer: () => syntheticMailer,
      createBreachedPasswordClient: () => syntheticBreachClient,
      buildApp: async (options) => {
        expect(options.accountApi).toEqual(expect.objectContaining({
          repository: expect.any(Object),
          outboxRepository: expect.any(Object),
          mailer: syntheticMailer,
          breachedPasswordClient: syntheticBreachClient,
          termsVersion: "seven-edicts-v1",
          tokenDigestKey: expect.any(Uint8Array),
          outboxEncryptionKey: expect.any(Uint8Array),
        }));
        expect(options.webAuth).toEqual(expect.objectContaining({
          accounts: expect.any(Object),
          sessions: expect.any(Object),
          csrfKey: expect.any(Uint8Array),
          websiteOrigins: ["https://kingdomsofveloria.com"],
          sessionLifetimeSeconds: 28_800,
        }));
        expect(options.launcherAuth).toEqual(expect.objectContaining({
          accounts: expect.any(Object),
          sessions: expect.any(Object),
          accessDigestKey: expect.any(Uint8Array),
          refreshDigestKey: expect.any(Uint8Array),
          accessLifetimeSeconds: 900,
          refreshLifetimeSeconds: 2_592_000,
        }));
        expect(options.gameTickets).toEqual(expect.objectContaining({
          repository: expect.any(Object),
          accessDigestKey: expect.any(Uint8Array),
          ticketDigestKey: expect.any(Uint8Array),
          auditSourceDigestKey: expect.any(Uint8Array),
          audience: "skymp:production:veloria-one",
          lifetimeSeconds: 60,
        }));
        expect(options.authoritativeSkyMpAdmission).toEqual(expect.objectContaining({
          databasePool: pool,
          ticketDigestKey: expect.any(Uint8Array),
          audience: "skymp:production:veloria-one",
        }));
        expect(options.recoveryApi).toEqual(expect.objectContaining({
          repository: expect.any(Object),
          accounts: expect.any(Object),
          breachedPasswordClient: syntheticBreachClient,
          resetDigestKey: expect.any(Uint8Array),
          emailChangeDigestKey: expect.any(Uint8Array),
          emailChangeEncryptionKey: expect.any(Uint8Array),
          recoveryRequestEncryptionKey: expect.any(Uint8Array),
          outboxEncryptionKey: expect.any(Uint8Array),
          rateLimitKey: expect.any(Uint8Array),
          globalAdmissionLimit: 200,
          globalAdmissionWindowSeconds: 60,
          requestLifetimeSeconds: 900,
          queueCapacity: 1_000,
          requestBatchSize: 8,
          requestConcurrency: 2,
          requestDispatchIntervalMs: 1_000,
        }));
        expect(options.trustedProxyCidrs).toEqual(["10.0.0.0/8"]);
        return buildApp({
          mode: "test",
          passwordService: options.passwordService,
          trustedProxyCidrs: options.trustedProxyCidrs,
          accountApi: {
            ...options.accountApi!,
            rateLimiter: { consume: async () => "allowed" },
            outboxDispatchIntervalMs: undefined,
          },
          webAuth: options.webAuth,
          launcherAuth: options.launcherAuth,
          gameTickets: { ...options.gameTickets!, audience: "skymp:test:veloria-one" },
          recoveryApi: { ...options.recoveryApi!, rateLimiter: { consume: async () => "allowed" },
            admission: { admit: async () => "allowed" as const }, requestDispatchIntervalMs: undefined },
        });
      },
    });

    for (const url of [
      "/auth/register",
      "/auth/verification/resend",
      "/auth/verification/consume",
    ]) {
      const response = await app.inject({ method: "POST", url, payload: {} });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "request_invalid" });
    }
    const login = await app.inject({
      method: "POST",
      url: "/auth/web/login",
      headers: { origin: "https://kingdomsofveloria.com" },
      payload: {},
    });
    expect(login.statusCode).toBe(400);
    expect(login.json()).toEqual({ error: "request_invalid" });
    const session = await app.inject({ method: "GET", url: "/auth/web/session" });
    expect(session.statusCode).toBe(401);
    expect(session.json()).toEqual({ error: "authentication_required" });
    const launcherRefresh = await app.inject({
      method: "POST",
      url: "/auth/launcher/refresh",
      payload: {},
    });
    expect(launcherRefresh.statusCode).toBe(400);
    expect(launcherRefresh.json()).toEqual({ error: "request_invalid" });
    const gameTicket = await app.inject({ method: "POST", url: "/auth/game-ticket" });
    expect(gameTicket.statusCode).toBe(401);
    expect(gameTicket.json()).toEqual({ error: "authentication_failed" });
    for (const url of [
      "/auth/password/request", "/auth/password/reset",
      "/auth/account/email/request", "/auth/account/email/verify",
    ]) {
      const response = await app.inject({
        method: "POST", url, headers: { origin: "https://kingdomsofveloria.com" }, payload: {},
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "request_invalid" });
    }
    await app.close();
  });

  it("loads the external CA and constructs only the hardened production pool", async () => {
    const config = productionConfig();
    const syntheticCa = "-----BEGIN CERTIFICATE-----\nsynthetic-ca\n-----END CERTIFICATE-----";
    const pool = { end: async () => {} } as Pool;
    const reads: string[] = [];
    const poolConfigs: unknown[] = [];
    const appOptions: unknown[] = [];
    const app = { listen: async () => {} };

    await expect(buildConfiguredAppForTest(config, {
      readUtf8File: async (filePath) => {
        reads.push(filePath);
        return syntheticCa;
      },
      createDatabasePool: (poolConfig) => {
        poolConfigs.push(poolConfig);
        return pool;
      },
      buildApp: async (options) => {
        appOptions.push(options);
        return app as never;
      },
    })).resolves.toBe(app);

    expect(reads).toEqual([config.databaseCaCertPath]);
    expect(poolConfigs).toEqual([{
      url: config.databaseUrl,
      environment: "production",
      ca: syntheticCa,
    }]);
    expect(appOptions).toEqual([expect.objectContaining({
      mode: "production",
      passwordService: expect.objectContaining({
        hash: expect.any(Function),
        verify: expect.any(Function),
        needsRehash: expect.any(Function),
      }),
      authoritativeSkyMpAuthentication: expect.objectContaining({
        databasePool: pool,
        serverKeysFile: config.bridge.serverKeysFile,
        redisUrl: config.bridge.redisUrl,
      }),
      authoritativeBridgeOperations: expect.objectContaining({
        databasePool: pool,
        operatorKeysFile: config.bridge.operatorKeysFile,
      }),
    })]);
    const passwordService = (appOptions[0] as { passwordService: {
      hash(password: string): Promise<string>;
      needsRehash(hash: string): boolean;
    } }).passwordService;
    const hash = await passwordService.hash("startup-bound synthetic password");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,p=1,t=2\$/);
    expect(passwordService.needsRehash(hash)).toBe(false);
  });

  it("closes an owned pool and returns only a generic startup failure", async () => {
    const config = productionConfig();
    let closeCount = 0;
    const privateMessage = `${config.databaseCaCertPath} PRIVATE-CA-CONTENT mysql://private:secret@db/veloria`;
    const pool = { end: async () => { closeCount += 1; } } as Pool;
    const failure = await buildConfiguredAppForTest(config, {
      readUtf8File: async () => "synthetic-ca",
      createDatabasePool: () => pool,
      buildApp: async () => { throw new Error(privateMessage); },
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "server_bootstrap_failed" });
    expect(JSON.stringify(failure)).not.toContain(privateMessage);
    expect(JSON.stringify(failure)).not.toContain(config.databaseCaCertPath);
    expect(closeCount).toBe(1);
  });

  it("redacts CA read failures before a pool can be created", async () => {
    const config = productionConfig();
    let poolCreated = false;
    const failure = await buildConfiguredAppForTest(config, {
      readUtf8File: async () => { throw new Error(`private path: ${config.databaseCaCertPath}`); },
      createDatabasePool: () => { poolCreated = true; throw new Error("must not run"); },
      buildApp: async () => { throw new Error("must not run"); },
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "server_bootstrap_failed" });
    expect(JSON.stringify(failure)).not.toContain(config.databaseCaCertPath);
    expect(poolCreated).toBe(false);
  });
});

describe("hardened database pool construction", () => {
  it("passes verified TLS and bounded settings and initializes every connection", () => {
    let options: PoolOptions | undefined;
    let connectionInitializer: ((connection: { query(sql: string): void }) => void) | undefined;
    const pool = {
      on(event: string, callback: (connection: { query(sql: string): void }) => void) {
        expect(event).toBe("connection");
        connectionInitializer = callback;
      },
    } as unknown as Pool;
    const result = createDatabasePoolForTest({
      url: "mysql://synthetic-user:synthetic-password@db.example.test/account_api",
      environment: "production",
      ca: "synthetic-ca",
    }, (poolOptions) => {
      options = poolOptions;
      return pool;
    });
    expect(result).toBe(pool);
    expect(options).toEqual(expect.objectContaining({
      host: "db.example.test",
      port: 3306,
      user: "synthetic-user",
      database: "account_api",
      connectionLimit: 10,
      maxIdle: 10,
      queueLimit: 64,
      connectTimeout: 10_000,
      ssl: { ca: "synthetic-ca", rejectUnauthorized: true, verifyIdentity: true },
    }));
    const queries: string[] = [];
    connectionInitializer?.({ query: (sql) => { queries.push(sql); } });
    expect(queries).toEqual(["SET time_zone = '+00:00', max_statement_time = 10"]);
  });

  it("redacts pool factory failures", () => {
    const privateMessage = "mysql://private-user:private-password@db.example.test/veloria";
    expect(() => createDatabasePoolForTest({
      url: "mysql://synthetic-user:synthetic-password@db.example.test/account_api",
      environment: "production",
      ca: "synthetic-ca",
    }, () => { throw new Error(privateMessage); })).toThrow(DatabaseConfigurationError);
    expect(() => createDatabasePoolForTest({
      url: "mysql://synthetic-user:synthetic-password@db.example.test/account_api",
      environment: "production",
      ca: "synthetic-ca",
    }, () => { throw new Error(privateMessage); })).not.toThrow(privateMessage);
  });
});
