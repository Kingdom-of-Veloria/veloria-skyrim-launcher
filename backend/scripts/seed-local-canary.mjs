import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import mysql from "mysql2/promise";

const databaseName = "veloria_staff_alpha";

export function validateLocalCanaryDatabaseUrl(raw) {
  if (typeof raw !== "string") throw new Error("local_canary_database_invalid");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("local_canary_database_invalid");
  }
  if (
    parsed.protocol !== "mysql:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.port !== "33306" ||
    parsed.pathname !== `/${databaseName}`
  ) {
    throw new Error("local_canary_database_invalid");
  }
  return raw;
}

export async function seedLocalCanary({ databaseUrl, sqlPath, connect = mysql.createConnection }) {
  const url = validateLocalCanaryDatabaseUrl(databaseUrl);
  const sql = await readFile(sqlPath, "utf8");
  if (!sql.includes("StaffAlice") || !sql.includes("StaffBob")) {
    throw new Error("local_canary_seed_invalid");
  }
  const connection = await connect({ uri: url, multipleStatements: true, bigNumberStrings: true });
  try {
    await connection.query(sql);
  } finally {
    await connection.end();
  }
  return { schemaVersion: 1, status: "seeded", accounts: 2 };
}

async function main() {
  const sqlPath = fileURLToPath(new URL("../src/local-staff/local-canary.sql", import.meta.url));
  const result = await seedLocalCanary({ databaseUrl: process.env.DATABASE_URL, sqlPath });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const allowed = new Set(["local_canary_database_invalid", "local_canary_seed_invalid"]);
    const code = error instanceof Error && allowed.has(error.message)
      ? error.message
      : "local_canary_seed_failed";
    process.stderr.write(`${JSON.stringify({ schemaVersion: 1, status: "failed", code })}\n`);
    process.exitCode = 1;
  });
}
