import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { SkyMpAdmissionService } from "../../bridge/admission/consume-ticket.js";
import type { BridgeTelemetry } from "../../bridge/observability/metrics.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const ticket = Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" });
const actorReference = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
});
const admissionBody = Type.Object({ ticket, actorReference }, { additionalProperties: false });
const closeBody = Type.Object({}, { additionalProperties: false });
const bindingParams = Type.Object({
  bindingId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
}, { additionalProperties: false });
const admissionResponse = Type.Object({
  bindingId: Type.String({ pattern: uuidPattern }),
  character: Type.Object({
    id: Type.String({ pattern: uuidPattern }),
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
  }, { additionalProperties: false }),
  expiresAt: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$" }),
  eventStreamId: Type.String({ pattern: uuidPattern }),
}, { additionalProperties: false });
const closedResponse = Type.Object({ closed: Type.Literal(true) }, { additionalProperties: false });

function codeProperty(error: unknown, property: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && property in error
    ? (error as Record<string, unknown>)[property]
    : undefined;
}

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

export async function registerSkyMpAdmissionRoutes(
  app: FastifyInstance,
  service: SkyMpAdmissionService,
  instrumentation?: { telemetry: BridgeTelemetry; environment: "development" | "test" | "production" },
): Promise<void> {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = codeProperty(error, "code");
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return reply.code(413).send({ code: "request_too_large" });
      }
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
        return reply.code(415).send({ code: "unsupported_media_type" });
      }
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || codeProperty(error, "validation")) {
        return reply.code(400).send({ code: "request_invalid" });
      }
      return reply.code(503).send({ code: "admission_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    routes.post<{ Body: Static<typeof admissionBody> }>(
      "/internal/skymp/v1/admissions/consume",
      {
        bodyLimit: 8_192,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          body: admissionBody,
          response: {
            200: admissionResponse,
            400: Type.Union([errorSchema("request_invalid"), errorSchema("invalid_body")]),
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("admission_denied"),
            413: errorSchema("request_too_large"),
            415: errorSchema("unsupported_media_type"),
            503: Type.Union([errorSchema("admission_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        const server = request.skyMpServer;
        if (!server || !server.capabilities.includes("admission")) {
          instrumentation?.telemetry.observe("admission_rejection_total", 1, { outcomeCode: "rejected", environment: instrumentation.environment });
          return reply.code(403).send({ code: "admission_denied" });
        }
        try {
          return reply.code(200).send(await service.consume({ ...request.body, server }));
        } catch (error) {
          if (codeProperty(error, "code") === "admission_denied") {
            instrumentation?.telemetry.observe("admission_rejection_total", 1, { outcomeCode: "rejected", environment: instrumentation.environment });
            return reply.code(403).send({ code: "admission_denied" });
          }
          return reply.code(503).send({ code: "admission_unavailable" });
        }
      },
    );

    routes.post<{ Params: Static<typeof bindingParams>; Body: Static<typeof closeBody> }>(
      "/internal/skymp/v1/connections/:bindingId/close",
      {
        bodyLimit: 128,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          params: bindingParams,
          body: closeBody,
          response: {
            200: closedResponse,
            400: Type.Union([errorSchema("request_invalid"), errorSchema("invalid_body")]),
            401: errorSchema("skymp_auth_failed"),
            404: errorSchema("connection_not_found"),
            413: errorSchema("request_too_large"),
            415: errorSchema("unsupported_media_type"),
            503: Type.Union([errorSchema("admission_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        try {
          await service.close({ bindingId: request.params.bindingId, server });
          return reply.code(200).send({ closed: true });
        } catch (error) {
          if (codeProperty(error, "code") === "connection_not_found") {
            return reply.code(404).send({ code: "connection_not_found" });
          }
          return reply.code(503).send({ code: "admission_unavailable" });
        }
      },
    );
  });
}
