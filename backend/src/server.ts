import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import mysql from "mysql2/promise";

const config = loadConfig(process.env);
const authoritativeSkyMpAuthentication = config.databaseUrl && config.bridge.serverKeysFile
  ? {
      databasePool: mysql.createPool(config.databaseUrl),
      serverKeysFile: config.bridge.serverKeysFile,
      ...(config.bridge.redisUrl ? { redisUrl: config.bridge.redisUrl } : {}),
    }
  : undefined;
const app = await buildApp({
  mode: config.nodeEnv === "production" ? "production" : "development",
  ...(authoritativeSkyMpAuthentication ? { authoritativeSkyMpAuthentication } : {}),
});

await app.listen({ host: "127.0.0.1", port: config.port });
