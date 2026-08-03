import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";

const tableNames = ["accounts", "account_sessions", "characters", "game_tickets"];

function fail() {
  console.error("database_connectivity_preflight_failed");
  process.exitCode = 1;
}

export function verifyTlsConnection(connection) {
  const socket = connection?.connection?.stream;
  if (!socket?.encrypted || socket.authorized !== true) {
    throw new Error("tls_not_verified");
  }
}

async function connectionOptions(databaseUrl) {
  const url = new URL(databaseUrl);
  const port = url.port === "" ? 3306 : Number(url.port);
  const database = url.pathname.slice(1);

  if (
    url.protocol !== "mysql:" ||
    !url.hostname ||
    !database ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("invalid_database_url");
  }

  const ca = process.env.DATABASE_CA_CERT_PATH
    ? await readFile(process.env.DATABASE_CA_CERT_PATH, "utf8")
    : undefined;

  return {
    host: url.hostname,
    port,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    connectTimeout: 10_000,
    ssl: {
      ca,
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    },
  };
}

async function run() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    fail();
    return;
  }

  let connection;
  try {
    connection = await mysql.createConnection(await connectionOptions(databaseUrl));

    verifyTlsConnection(connection);

    const [[version]] = await connection.query("SELECT VERSION() AS serverVersion");
    const [[database]] = await connection.query("SELECT DATABASE() AS databaseName");
    const tableRowCounts = {};

    for (const tableName of tableNames) {
      const [[count]] = await connection.query(
        `SELECT COUNT(*) AS rowCount FROM \`${tableName}\``,
      );
      tableRowCounts[tableName] = Number(count.rowCount);
    }

    console.log(
      JSON.stringify({
        reachability: "reachable",
        tls: "verified",
        serverVersion: version.serverVersion,
        databaseName: database.databaseName,
        tableRowCounts,
      }),
    );

    if (Object.values(tableRowCounts).some((count) => count !== 0)) {
      process.exitCode = 1;
    }
  } catch {
    fail();
  } finally {
    try {
      await connection?.end();
    } catch {
      fail();
    }
  }
}

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(resolve(entryPoint)).href === import.meta.url) {
  await run();
}
