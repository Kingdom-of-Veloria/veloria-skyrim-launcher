import { readFile } from "node:fs/promises";
import type { RowDataPacket } from "mysql2/promise";
import { loadConfig, type AppConfig } from "../../config.js";
import { createDatabasePool } from "../../db/pool.js";
import { uuidToBuffer } from "../../db/uuid.js";
import {
  CLOSED_ALPHA_CHECK_CODES,
  aggregateClosedAlphaReport,
  canonicalClosedAlphaReport,
  type ClosedAlphaReport,
} from "./closed-alpha-gate.js";
import {
  MySqlClosedAlphaPreflight,
  type ClosedAlphaPreflightOptions,
  type ClosedAlphaQueryExecutor,
} from "./mysql-closed-alpha-preflight.js";

export interface ClosedAlphaPreflightRuntime {
  evaluate(): Promise<ClosedAlphaReport>;
  close(): Promise<void>;
}

export interface ClosedAlphaRuntimeConfig {
  app: AppConfig;
  preflight: ClosedAlphaPreflightOptions;
}

export function loadClosedAlphaRuntime(env: NodeJS.ProcessEnv): ClosedAlphaRuntimeConfig {
  try {
    const app = loadConfig(env);
    const canaryServerId = requiredUuid(env, "CLOSED_ALPHA_CANARY_SERVER_ID");
    const canaryZoneId = requiredUuid(env, "CLOSED_ALPHA_CANARY_ZONE_ID");
    const rawCharacters = required(env, "CLOSED_ALPHA_CANARY_CHARACTER_IDS").split(",").map((value) => value.trim());
    if (rawCharacters.some((value) => value === "") || new Set(rawCharacters).size !== rawCharacters.length) throw new Error();
    rawCharacters.forEach(uuidToBuffer);
    return {
      app,
      preflight: {
        canaryServerId,
        canaryCharacterIds: Object.freeze(rawCharacters),
        canaryZoneId,
        cohortBound: boundedInteger(env, "CLOSED_ALPHA_COHORT_BOUND", 1, 100),
        maximumCohort: boundedInteger(env, "CLOSED_ALPHA_MAX_COHORT", 1, 100),
        maximumSnapshotBytes: boundedInteger(env, "CLOSED_ALPHA_MAX_SNAPSHOT_BYTES", 1, 16_777_216),
        maximumOutboxDepth: boundedInteger(env, "CLOSED_ALPHA_MAX_OUTBOX_DEPTH", 0, 1_000_000),
        maximumOutboxAgeSeconds: boundedInteger(env, "CLOSED_ALPHA_MAX_OUTBOX_AGE_SECONDS", 0, 86_400),
        productionLike: app.nodeEnv === "production",
        apiOrigin: app.publicOrigin,
        redisUrl: app.bridge.redisUrl,
      },
    };
  } catch {
    throw new Error("configuration_invalid");
  }
}

export async function runClosedAlphaPreflightCli(input: {
  env: NodeJS.ProcessEnv;
  stdout: { write(chunk: string): unknown };
  createRuntime?: (env: NodeJS.ProcessEnv) => Promise<ClosedAlphaPreflightRuntime>;
  clock?: () => Date;
}): Promise<number> {
  const clock = input.clock ?? (() => new Date());
  let runtime: ClosedAlphaPreflightRuntime | undefined;
  try {
    runtime = await (input.createRuntime ?? createDefaultRuntime)(input.env);
    const report = await runtime.evaluate();
    input.stdout.write(canonicalClosedAlphaReport(report));
    return report.status === "pass" ? 0 : 1;
  } catch {
    const report = aggregateClosedAlphaReport({
      generatedAt: clock().toISOString(),
      results: CLOSED_ALPHA_CHECK_CODES.map((code) => ({
        code,
        status: "fail" as const,
        detail: { reason: "preflight_unavailable" },
      })),
    });
    input.stdout.write(canonicalClosedAlphaReport(report));
    return 2;
  } finally {
    if (runtime) {
      try { await runtime.close(); } catch { /* The emitted report remains the sole sanitized output. */ }
    }
  }
}

async function createDefaultRuntime(env: NodeJS.ProcessEnv): Promise<ClosedAlphaPreflightRuntime> {
  const config = loadClosedAlphaRuntime(env);
  const ca = config.app.databaseCaCertPath ? await readFile(config.app.databaseCaCertPath, "utf8") : undefined;
  const pool = createDatabasePool({
    url: config.app.databaseUrl,
    environment: config.app.nodeEnv === "production" ? "production" : config.app.nodeEnv === "test" ? "test" : "development",
    ca,
    connectionLimit: 2,
    connectTimeoutMs: 5_000,
  });
  const executor: ClosedAlphaQueryExecutor = {
    execute: async (sql, values) => {
      const [rows, fields] = await pool.execute<RowDataPacket[]>({ sql, values });
      return [rows as Array<Record<string, unknown>>, fields];
    },
  };
  const evaluator = new MySqlClosedAlphaPreflight(executor);
  return {
    evaluate: () => evaluator.evaluate(config.preflight),
    close: () => pool.end(),
  };
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error();
  return value;
}

function requiredUuid(env: NodeJS.ProcessEnv, key: string): string {
  const value = required(env, key);
  uuidToBuffer(value);
  return value;
}

function boundedInteger(env: NodeJS.ProcessEnv, key: string, minimum: number, maximum: number): number {
  const value = required(env, key);
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) throw new Error();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw new Error();
  return parsed;
}
