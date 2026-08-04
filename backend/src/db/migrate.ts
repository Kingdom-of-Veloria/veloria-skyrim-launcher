import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";

export type MigrationErrorCode =
  | "migration_checksum_mismatch"
  | "migration_duplicate_version"
  | "migration_lock_unavailable"
  | "migration_missing_earlier"
  | "migration_unknown_version"
  | "migration_database_unavailable";

export class MigrationError extends Error {
  constructor(readonly code: MigrationErrorCode) {
    super(code);
    this.name = "MigrationError";
  }
}

interface Migration {
  version: number;
  name: string;
  bytes: Buffer;
  checksum: Buffer;
}

interface MigrationRow extends RowDataPacket {
  version: number;
  name: string;
  checksum: Buffer;
}

const defaultMigrationsDirectory = fileURLToPath(new URL("./migrations", import.meta.url));
const migrationLockName = "veloria_account_api_schema_migrations";

async function loadMigrations(directory: string): Promise<Migration[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  const migrations: Migration[] = [];
  const versions = new Set<number>();
  for (const name of names) {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);
    if (!match) {
      throw new MigrationError("migration_missing_earlier");
    }
    const version = Number(match[1]);
    if (versions.has(version)) {
      throw new MigrationError("migration_duplicate_version");
    }
    versions.add(version);
    const bytes = await readFile(join(directory, name));
    migrations.push({
      version,
      name,
      bytes,
      checksum: createHash("sha256").update(bytes).digest(),
    });
  }
  migrations.sort((left, right) => left.version - right.version);
  if (migrations.some((migration, index) => migration.version !== index + 1)) {
    throw new MigrationError("migration_missing_earlier");
  }
  return migrations;
}

function splitSql(source: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: "'" | '"' | "`" | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] as string;
    const next = source[index + 1];
    if (lineComment) {
      current += character;
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      current += character;
      if (character === "*" && next === "/") {
        current += next;
        index += 1;
        blockComment = false;
      }
      continue;
    }
    if (quote !== null) {
      current += character;
      if (character === "\\" && next !== undefined) {
        current += next;
        index += 1;
      } else if (character === quote) {
        if (next === quote) {
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if ((character === "-" && next === "-") || character === "#") {
      lineComment = true;
      current += character;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      current += character + next;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      current += character;
      continue;
    }
    if (character === ";") {
      if (current.trim() !== "") statements.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim() !== "") statements.push(current.trim());
  return statements;
}

function validateLedger(rows: MigrationRow[], migrations: Migration[]): void {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] as MigrationRow;
    const expected = migrations[index];
    if (!expected || row.version !== expected.version) {
      throw new MigrationError(expected ? "migration_missing_earlier" : "migration_unknown_version");
    }
    if (row.name !== expected.name || !Buffer.isBuffer(row.checksum) || !row.checksum.equals(expected.checksum)) {
      throw new MigrationError("migration_checksum_mismatch");
    }
  }
}

async function applyMigration(connection: PoolConnection, migration: Migration): Promise<void> {
  for (const statement of splitSql(migration.bytes.toString("utf8"))) {
    await connection.query({ sql: statement, timeout: 30_000 });
  }
  await connection.execute(
    "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, UTC_TIMESTAMP(6))",
    [migration.version, migration.name, migration.checksum],
  );
}

export async function runMigrations(
  pool: Pool,
  options: { migrationsDirectory?: string; lockTimeoutSeconds?: number } = {},
): Promise<void> {
  const migrations = await loadMigrations(options.migrationsDirectory ?? defaultMigrationsDirectory);
  const lockTimeoutSeconds = options.lockTimeoutSeconds ?? 10;
  if (!Number.isSafeInteger(lockTimeoutSeconds) || lockTimeoutSeconds < 0 || lockTimeoutSeconds > 30) {
    throw new MigrationError("migration_lock_unavailable");
  }

  let connection: PoolConnection | undefined;
  let locked = false;
  try {
    connection = await pool.getConnection();
    await connection.query("SET time_zone = '+00:00'");
    const [lockRows] = await connection.execute<RowDataPacket[]>(
      "SELECT GET_LOCK(?, ?) AS acquired",
      [migrationLockName, lockTimeoutSeconds],
    );
    locked = lockRows[0]?.acquired === 1;
    if (!locked) {
      throw new MigrationError("migration_lock_unavailable");
    }
    await connection.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INT UNSIGNED NOT NULL,
        name VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        checksum BINARY(32) NOT NULL,
        applied_at DATETIME(6) NOT NULL,
        PRIMARY KEY (version),
        UNIQUE KEY uq_schema_migrations_name (name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    const [rows] = await connection.query<MigrationRow[]>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    );
    validateLedger(rows, migrations);
    for (const migration of migrations.slice(rows.length)) {
      await applyMigration(connection, migration);
    }
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError("migration_database_unavailable");
  } finally {
    if (connection) {
      if (locked) {
        try {
          await connection.execute("SELECT RELEASE_LOCK(?)", [migrationLockName]);
        } catch {
          // The connection release below is the final lock-release fallback.
        }
      }
      connection.release();
    }
  }
}
