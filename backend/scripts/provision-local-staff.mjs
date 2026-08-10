import { createDatabasePool } from "../dist/db/pool.js";
import {
  provisionLocalStaff,
  validateLocalStaffDatabaseUrl,
} from "../dist/operations/local-staff-provisioning.js";
import { pathToFileURL } from "node:url";

export { provisionLocalStaff } from "../dist/operations/local-staff-provisioning.js";

const maximumInputBytes = 4_096;

async function readRecords() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > maximumInputBytes) throw new Error("local_staff_input_invalid");
    chunks.push(chunk);
  }
  const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/u).filter(Boolean);
  if (lines.length !== 2) throw new Error("local_staff_input_invalid");
  return lines.map((line) => JSON.parse(line));
}

async function main() {
  const pool = createDatabasePool({
    url: validateLocalStaffDatabaseUrl(process.env.DATABASE_URL),
    environment: "test",
    connectionLimit: 2,
  });
  try {
    const records = await readRecords();
    await provisionLocalStaff(pool, records);
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, status: "provisioned", updated: 2 })}\n`);
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const allowed = new Set([
      "local_staff_database_invalid",
      "local_staff_input_invalid",
      "local_staff_passwords_must_differ",
      "local_staff_accounts_invalid",
      "local_staff_sentinel_required",
      "password_invalid",
    ]);
    const code = error instanceof Error && allowed.has(error.message)
      ? error.message
      : "local_staff_provisioning_failed";
    process.stderr.write(`${JSON.stringify({ schemaVersion: 1, status: "failed", code })}\n`);
    process.exitCode = 1;
  });
}
