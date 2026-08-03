import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig(process.env);
const app = await buildApp({
  mode: config.nodeEnv === "production" ? "production" : "development",
});

await app.listen({ host: "127.0.0.1", port: config.port });
