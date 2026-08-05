import { buildConfiguredApp } from "./bootstrap.js";
import { loadConfig } from "./config.js";
import { installBridgeSignalHandlers } from "./plugins/bridge-lifecycle.js";

const config = loadConfig(process.env);
const app = await buildConfiguredApp(config);

installBridgeSignalHandlers({
  signals: process,
  beginShutdown: async () => { await app.bridgeLifecycle?.beginShutdown(); },
  close: async () => { await app.close(); },
  exit: (code) => { process.exit(code); },
});

await app.listen({ host: "127.0.0.1", port: config.port });
