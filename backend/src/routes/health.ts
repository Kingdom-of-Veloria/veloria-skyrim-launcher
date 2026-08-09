import { Type } from "@sinclair/typebox";
import type { FastifyPluginAsync } from "fastify";
import type { BridgeReadiness } from "../bridge/operations/bridge-readiness.js";

export const healthRoute: FastifyPluginAsync<{ readiness?: Pick<BridgeReadiness, "check"> }> = async (app, options) => {
  app.get(
    "/healthz",
    {
      schema: {
        response: {
          200: Type.Object({ status: Type.Literal("ok") }),
        },
      },
    },
    async () => ({ status: "ok" }),
  );
  app.get(
    "/readyz",
    {
      schema: {
        response: {
          200: Type.Object({ status: Type.Literal("ready") }, { additionalProperties: false }),
          503: Type.Object({ status: Type.Literal("unavailable") }, { additionalProperties: false }),
        },
      },
    },
    async (_request, reply) => {
      const ready = options.readiness ? await options.readiness.check().catch(() => false) : false;
      reply.header("Cache-Control", "no-store");
      return ready ? { status: "ready" as const } : reply.code(503).send({ status: "unavailable" as const });
    },
  );
};
