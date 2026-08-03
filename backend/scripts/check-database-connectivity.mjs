import mysql from "mysql2/promise";

const tableNames = ["accounts", "account_sessions", "characters", "game_tickets"];

function fail() {
  console.error("database_connectivity_preflight_failed");
  process.exitCode = 1;
}

async function run() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    fail();
    return;
  }

  let connection;
  try {
    new URL(databaseUrl);
    connection = await mysql.createConnection({
      uri: databaseUrl,
      ssl: {
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
    });

    if (!connection.stream.encrypted || connection.stream.authorized !== true) {
      throw new Error("tls_not_verified");
    }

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

await run();
