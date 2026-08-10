#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createDatabasePool } from "../dist/db/pool.js";
import { runMigrations } from "../dist/db/migrate.js";

const databaseUrl = process.env.DATABASE_URL?.trim();
const environment = process.env.NODE_ENV?.trim();
const migrationsDirectory = fileURLToPath(new URL("../src/db/migrations", import.meta.url));
let pool;

try {
  if (!databaseUrl || !["development", "test", "production"].includes(environment)) {
    throw new Error("migration_failed");
  }
  const caPath = process.env.DATABASE_CA_CERT_PATH?.trim();
  const ca = caPath ? await readFile(caPath, "utf8") : undefined;
  pool = createDatabasePool({ url: databaseUrl, environment, ca });
  await runMigrations(pool, { migrationsDirectory });
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, status: "applied" })}\n`);
} catch {
  process.stderr.write("migration_failed\n");
  process.exitCode = 1;
} finally {
  if (pool) await pool.end();
}
