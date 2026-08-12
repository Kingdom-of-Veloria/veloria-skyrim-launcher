import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "mysql2/promise";
import { buildLocalStaffApp as buildAuthoritativeLocalApp } from "../app.js";
import { createDatabasePool } from "../db/pool.js";
import { MySqlAccountRepository } from "../repositories/accounts.js";
import { MySqlSessionRepository } from "../repositories/sessions.js";
import { MySqlTicketRepository } from "../repositories/tickets.js";
import { deriveAccountSecurityKeys } from "../security/account-keys.js";
import { createPasswordService } from "../security/passwords.js";
import type { LocalStaffConfig } from "./config.js";

export interface LocalStaffBootstrapDependencies {
  createPool(config: LocalStaffConfig): Pool;
  build(options: Parameters<typeof buildAuthoritativeLocalApp>[0]): Promise<FastifyInstance>;
}

const productionDependencies: LocalStaffBootstrapDependencies = {
  createPool: (config) => createDatabasePool({
    url: config.databaseUrl,
    environment: "development",
    connectionLimit: 8,
  }),
  build: buildAuthoritativeLocalApp,
};

function sameSecret(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const supplied = createHash("sha256").update(left, "utf8").digest();
  const expected = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(supplied, expected);
}

export async function buildLocalStaffApp(
  config: LocalStaffConfig,
  dependencies: LocalStaffBootstrapDependencies = productionDependencies,
): Promise<FastifyInstance> {
  const pool = dependencies.createPool(config);
  try {
    const keys = deriveAccountSecurityKeys(config.instanceNonce);
    const accounts = new MySqlAccountRepository(pool);
    const sessions = new MySqlSessionRepository(pool);
    return await dependencies.build({
      passwordService: createPasswordService(),
      launcherAuth: {
        accounts,
        sessions,
        accessDigestKey: keys.launcherAccessDigestKey,
        refreshDigestKey: keys.launcherRefreshDigestKey,
        accessLifetimeSeconds: 300,
        refreshLifetimeSeconds: 28_800,
      },
      gameTickets: {
        repository: new MySqlTicketRepository(pool),
        accessDigestKey: keys.launcherAccessDigestKey,
        ticketDigestKey: keys.gameTicketDigestKey,
        auditSourceDigestKey: keys.auditSourceDigestKey,
        audience: config.audience,
        lifetimeSeconds: 60,
      },
      authoritativeSkyMpAuthentication: {
        databasePool: pool,
        serverKeysFile: config.keyFiles.server,
        channelKeysFile: config.keyFiles.channel,
        redisUrl: config.redisUrl,
      },
      authoritativeSkyMpAdmission: {
        databasePool: pool,
        ticketDigestKey: keys.gameTicketDigestKey,
        audience: config.audience,
      },
      authoritativeBridgeOperations: {
        databasePool: pool,
        operatorKeysFile: config.keyFiles.operator,
      },
      registerRoutes: async (app) => {
        app.addHook("onRequest", async (request, reply) => {
          if (request.url.split("?", 1)[0] === "/readyz"
            && !sameSecret(request.headers["x-veloria-local-instance"] as string | undefined, config.instanceNonce)) {
            await reply.code(404).send({ error: "not_found" });
          }
        });
      },
    });
  } catch {
    await pool.end().catch(() => undefined);
    throw new Error("local_staff_bootstrap_failed");
  }
}
