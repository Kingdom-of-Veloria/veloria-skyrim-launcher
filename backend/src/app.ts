import Fastify, { type FastifyInstance } from "fastify";
import { healthRoute } from "./routes/health.js";

export interface BuildAppOptions {
  mode: "development" | "production" | "test";
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: options.mode !== "test" });
  await app.register(healthRoute);
  await app.ready();
  return app;
}
