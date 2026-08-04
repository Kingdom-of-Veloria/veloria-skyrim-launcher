import { buildConfiguredApp } from "./bootstrap.js";
import { loadConfig } from "./config.js";

const config = loadConfig(process.env);
const app = await buildConfiguredApp(config);

await app.listen({ host: "127.0.0.1", port: config.port });
