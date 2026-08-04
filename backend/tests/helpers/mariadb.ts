import { randomUUID } from "node:crypto";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";

const rootPassword = "synthetic-task-2-root-password";

function connectionOptions(databaseUrl: string, database?: string) {
  const parsed = new URL(databaseUrl);
  if (parsed.protocol !== "mysql:") {
    throw new Error("test_database_url_invalid");
  }
  return {
    host: parsed.hostname,
    port: parsed.port === "" ? 3306 : Number(parsed.port),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database,
    timezone: "Z",
    supportBigNumbers: true,
    bigNumberStrings: true,
  };
}

export interface TestMariaDb {
  pool: Pool;
  databaseName: string;
  databaseUrl: string;
  tableNames(): Promise<string[]>;
  stop(): Promise<void>;
}

export async function startMariaDb(): Promise<TestMariaDb> {
  let container: StartedTestContainer | undefined;
  let databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) {
    container = await new GenericContainer("mariadb:11.4")
      .withEnvironment({
        MARIADB_ROOT_PASSWORD: rootPassword,
        MARIADB_ROOT_HOST: "%",
      })
      .withExposedPorts(3306)
      .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2))
      .start();
    databaseUrl = `mysql://root:${rootPassword}@${container.getHost()}:${container.getMappedPort(3306)}/mysql`;
  }

  const databaseName = `veloria_task_2_${randomUUID().replaceAll("-", "")}`;
  const admin = await mysql.createConnection(connectionOptions(databaseUrl));
  await admin.query(
    `CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  const pool = mysql.createPool({
    ...connectionOptions(databaseUrl, databaseName),
    connectionLimit: 8,
  });

  return {
    pool,
    databaseName,
    databaseUrl: (() => {
      const parsed = new URL(databaseUrl);
      parsed.pathname = `/${databaseName}`;
      return parsed.toString();
    })(),
    async tableNames() {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
        [databaseName],
      );
      return rows.map((row) => String(row.table_name));
    },
    async stop() {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
      await admin.end();
      await container?.stop();
    },
  };
}
