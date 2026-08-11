import { createHash, timingSafeEqual } from "node:crypto";
import { buildLocalStaffApp } from "./bootstrap.js";
import { loadLocalStaffConfig } from "./config.js";

function sameSecret(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const supplied = createHash("sha256").update(left, "utf8").digest();
  const expected = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(supplied, expected);
}

async function start(): Promise<void> {
  const config = loadLocalStaffConfig(process.env);
  const app = await buildLocalStaffApp(config);
  app.addHook("onRequest", async (request, reply) => {
    if (request.url.split("?", 1)[0] === "/readyz"
      && !sameSecret(request.headers["x-veloria-local-instance"] as string | undefined, config.instanceNonce)) {
      await reply.code(404).send({ error: "not_found" });
    }
  });
  await app.listen({ host: "127.0.0.1", port: config.port });
}

void start().catch(() => {
  process.exitCode = 1;
});
