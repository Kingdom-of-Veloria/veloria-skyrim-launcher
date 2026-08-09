import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import {
  WorldCellAcquireAcceptedResponseV1Schema,
  WorldCellCommandV1Schema,
  WorldCellMutationAcceptedResponseV1Schema,
  WorldCellRejectedResponseV1Schema,
  WorldCellRenewAcceptedResponseV1Schema,
  isWorldCellCommandV1,
  parseStoredWorldCellResponse,
  worldCellResponseStatus,
} from "../../bridge/world-cells/world-cell-contract.js";
import type { SkyMpWorldCellService } from "../../bridge/world-cells/world-cell-service.js";

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function property(error: unknown, name: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && name in error ? (error as Record<string, unknown>)[name] : undefined;
}

export async function registerSkyMpWorldCellRoutes(app: FastifyInstance, service: SkyMpWorldCellService): Promise<void> {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = property(error, "code");
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ code: "request_too_large" });
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ code: "unsupported_media_type" });
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || property(error, "validation")) return reply.code(400).send({ code: "request_invalid" });
      return reply.code(503).send({ code: "temporarily_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });
    routes.post<{ Body: Static<typeof WorldCellCommandV1Schema> }>(
      "/internal/skymp/v1/world-cells/commands",
      {
        bodyLimit: 16 * 1024,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          body: WorldCellCommandV1Schema,
          response: {
            200: Type.Union([WorldCellAcquireAcceptedResponseV1Schema, WorldCellRenewAcceptedResponseV1Schema, WorldCellMutationAcceptedResponseV1Schema]),
            400: errorSchema("request_invalid"),
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("permission_denied"),
            409: Type.Union([errorSchema("conflict"), WorldCellRejectedResponseV1Schema]),
            413: errorSchema("request_too_large"),
            415: errorSchema("unsupported_media_type"),
            503: errorSchema("temporarily_unavailable"),
          },
        },
      },
      async (request, reply) => {
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        if (!isWorldCellCommandV1(request.body)) return reply.code(400).send({ code: "request_invalid" });
        try {
          const outcome = await service.execute({ command: request.body, server });
          const parsed = parseStoredWorldCellResponse(outcome.body);
          if (worldCellResponseStatus(parsed) !== outcome.statusCode) throw new Error("world_cell_response_invalid");
          return reply.code(outcome.statusCode).type("application/json; charset=utf-8").send(outcome.body);
        } catch (error) {
          const code = property(error, "code");
          if (code === "request_invalid") return reply.code(400).send({ code });
          if (code === "permission_denied") return reply.code(403).send({ code });
          if (code === "conflict") return reply.code(409).send({ code });
          return reply.code(503).send({ code: "temporarily_unavailable" });
        }
      },
    );
  });
}
