import { buildLocalStaffApp } from "./bootstrap.js";
import { loadLocalStaffConfig } from "./config.js";

async function start(): Promise<void> {
  const config = loadLocalStaffConfig(process.env);
  const app = await buildLocalStaffApp(config);
  await app.listen({ host: "127.0.0.1", port: config.port });
}

void start().catch(() => {
  process.exitCode = 1;
});
