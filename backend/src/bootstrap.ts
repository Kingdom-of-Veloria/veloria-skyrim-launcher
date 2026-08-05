import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { Pool } from "mysql2/promise";
import { buildApp, type BuildAppOptions } from "./app.js";
import type { AppConfig } from "./config.js";
import { createDatabasePool, type DatabasePoolConfig } from "./db/pool.js";
import { createPasswordService } from "./security/passwords.js";
import type { Mailer } from "./mail/mailer.js";
import { createSmtpMailer } from "./mail/smtp-mailer.js";
import type { BreachedPasswordClient } from "./security/breached-passwords.js";
import { createFetchBreachedPasswordClient } from "./security/fetch-breached-password-client.js";
import { deriveAccountSecurityKeys } from "./security/account-keys.js";
import { MySqlRegistrationRepository } from "./repositories/registration.js";
import { MySqlEmailOutboxRepository } from "./repositories/email-outbox.js";
import { MySqlAccountRepository } from "./repositories/accounts.js";
import { MySqlSessionRepository } from "./repositories/sessions.js";
import { MySqlRecoveryRepository } from "./repositories/recovery.js";
import { MySqlTicketRepository } from "./repositories/tickets.js";

export class ServerBootstrapError extends Error {
  constructor() {
    super("server_bootstrap_failed");
    this.name = "ServerBootstrapError";
  }
}

interface BootstrapDependencies {
  readUtf8File(filePath: string): Promise<string>;
  createDatabasePool(config: DatabasePoolConfig): Pool;
  buildApp(options: BuildAppOptions): Promise<FastifyInstance>;
  createMailer?(smtpUrl: string, from: string): Mailer;
  createBreachedPasswordClient?(endpoint: string): BreachedPasswordClient;
}

const productionDependencies: BootstrapDependencies = {
  readUtf8File: (filePath) => readFile(filePath, "utf8"),
  createDatabasePool,
  buildApp,
  createMailer: createSmtpMailer,
  createBreachedPasswordClient: createFetchBreachedPasswordClient,
};

async function composeConfiguredApp(
  config: AppConfig,
  dependencies: BootstrapDependencies,
): Promise<FastifyInstance> {
  let passwordService;
  try {
    passwordService = createPasswordService(config.passwordHashing);
  } catch {
    throw new ServerBootstrapError();
  }

  if (config.nodeEnv !== "production") {
    try {
      return await dependencies.buildApp({ mode: "development", passwordService });
    } catch {
      throw new ServerBootstrapError();
    }
  }

  let pool: Pool | undefined;
  try {
    if (!config.databaseCaCertPath || !config.bridge.serverKeysFile || !config.bridge.channelKeysFile
      || !config.bridge.operatorKeysFile || !config.bridge.redisUrl) {
      throw new ServerBootstrapError();
    }
    const ca = await dependencies.readUtf8File(config.databaseCaCertPath);
    pool = dependencies.createDatabasePool({
      url: config.databaseUrl,
      environment: "production",
      ca,
    });
    const keys = deriveAccountSecurityKeys(config.tokenPepper);
    const mailer = (dependencies.createMailer ?? createSmtpMailer)(config.smtpUrl, config.smtpFrom);
    const breachedPasswordClient = (dependencies.createBreachedPasswordClient
      ?? createFetchBreachedPasswordClient)(config.breachedPasswordApi);
    const accounts = new MySqlAccountRepository(pool);
    const sessions = new MySqlSessionRepository(pool);
    return await dependencies.buildApp({
      mode: "production",
      passwordService,
      trustedProxyCidrs: config.trustedProxyCidrs,
      accountApi: {
        repository: new MySqlRegistrationRepository(pool),
        outboxRepository: new MySqlEmailOutboxRepository(pool),
        mailer,
        breachedPasswordClient,
        tokenDigestKey: keys.verificationDigestKey,
        outboxEncryptionKey: keys.outboxEncryptionKey,
        rateLimitKey: keys.rateLimitKey,
        termsVersion: config.termsVersion,
      },
      webAuth: {
        accounts,
        sessions,
        csrfKey: keys.webSessionCsrfKey,
        websiteOrigins: [config.websiteOrigin],
        sessionLifetimeSeconds: config.webSessionLifetimeSeconds,
      },
      launcherAuth: {
        accounts,
        sessions,
        accessDigestKey: keys.launcherAccessDigestKey,
        refreshDigestKey: keys.launcherRefreshDigestKey,
        accessLifetimeSeconds: config.launcherAccessLifetimeSeconds,
        refreshLifetimeSeconds: config.launcherRefreshLifetimeSeconds,
      },
      gameTickets: {
        repository: new MySqlTicketRepository(pool),
        accessDigestKey: keys.launcherAccessDigestKey,
        ticketDigestKey: keys.gameTicketDigestKey,
        auditSourceDigestKey: keys.auditSourceDigestKey,
        audience: config.gameTickets.audience,
        lifetimeSeconds: config.gameTickets.lifetimeSeconds,
      },
      recoveryApi: {
        repository: new MySqlRecoveryRepository(pool),
        accounts,
        breachedPasswordClient,
        resetDigestKey: keys.passwordResetDigestKey,
        emailChangeDigestKey: keys.emailChangeDigestKey,
        emailChangeEncryptionKey: keys.emailChangeEncryptionKey,
        recoveryRequestEncryptionKey: keys.recoveryRequestEncryptionKey,
        outboxEncryptionKey: keys.outboxEncryptionKey,
        rateLimitKey: keys.rateLimitKey,
        globalAdmissionLimit: config.accountRecovery.globalAdmissionLimit,
        globalAdmissionWindowSeconds: config.accountRecovery.globalAdmissionWindowSeconds,
        requestLifetimeSeconds: config.accountRecovery.requestLifetimeSeconds,
        queueCapacity: config.accountRecovery.queueCapacity,
        requestBatchSize: config.accountRecovery.batchSize,
        requestConcurrency: config.accountRecovery.concurrency,
        requestDispatchIntervalMs: config.accountRecovery.dispatchIntervalMs,
      },
      authoritativeSkyMpAuthentication: {
        databasePool: pool,
        serverKeysFile: config.bridge.serverKeysFile,
        channelKeysFile: config.bridge.channelKeysFile,
        redisUrl: config.bridge.redisUrl,
      },
      authoritativeSkyMpAdmission: {
        databasePool: pool,
        ticketDigestKey: keys.gameTicketDigestKey,
        audience: config.gameTickets.audience,
      },
      authoritativeBridgeOperations: {
        databasePool: pool,
        operatorKeysFile: config.bridge.operatorKeysFile,
      },
    });
  } catch {
    if (pool) {
      try {
        await pool.end();
      } catch {
        // Preserve the generic startup error; adapters do not escape this boundary.
      }
    }
    throw new ServerBootstrapError();
  }
}

export function buildConfiguredApp(config: AppConfig): Promise<FastifyInstance> {
  return composeConfiguredApp(config, productionDependencies);
}

/** Explicit dependency seam for unit tests; server.ts always uses buildConfiguredApp. */
export function buildConfiguredAppForTest(
  config: AppConfig,
  dependencies: BootstrapDependencies,
): Promise<FastifyInstance> {
  return composeConfiguredApp(config, dependencies);
}
