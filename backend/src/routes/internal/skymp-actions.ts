import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { SkyMpActionService } from "../../bridge/actions/execute-action.js";
import { ActionEnvelopeV1Schema } from "../../bridge/protocol/action-envelope.js";
import {
  actionResultStatusV1Bytes,
  BridgeObservationActionResultV1Schema,
  EconomyTransferAcceptedActionResultV1Schema,
  EconomyTransferRejectedActionResultV1Schema,
  InventoryDropAcceptedActionResultV1Schema,
  InventoryDropRejectedActionResultV1Schema,
  InventoryClaimDropAcceptedActionResultV1Schema,
  InventoryClaimDropRejectedActionResultV1Schema,
} from "../../bridge/protocol/action-result.js";
import type { BridgeTelemetry } from "../../bridge/observability/metrics.js";

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function property(error: unknown, name: "code" | "retryAfterSeconds" | "validation"): unknown {
  return typeof error === "object" && error !== null && name in error
    ? (error as Record<string, unknown>)[name] : undefined;
}

export async function registerSkyMpActionRoutes(app: FastifyInstance, service: SkyMpActionService,
  instrumentation?: { telemetry: BridgeTelemetry; environment: "development" | "test" | "production"; now?: () => number }): Promise<void> {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = property(error, "code");
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ code: "request_too_large" });
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ code: "unsupported_media_type" });
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || property(error, "validation")) {
        return reply.code(400).send({ code: "request_invalid" });
      }
      return reply.code(503).send({ code: "temporarily_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    routes.post<{ Body: Static<typeof ActionEnvelopeV1Schema> }>(
      "/internal/skymp/v1/actions",
      {
        bodyLimit: 8_192,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          body: ActionEnvelopeV1Schema,
          response: {
            200: Type.Union([BridgeObservationActionResultV1Schema, EconomyTransferAcceptedActionResultV1Schema, InventoryDropAcceptedActionResultV1Schema, InventoryClaimDropAcceptedActionResultV1Schema]),
            400: Type.Union([errorSchema("request_invalid"), errorSchema("invalid_body"), errorSchema("invalid_action")]),
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("permission_denied"),
            409: Type.Union([errorSchema("conflict"), EconomyTransferRejectedActionResultV1Schema, InventoryDropRejectedActionResultV1Schema, InventoryClaimDropRejectedActionResultV1Schema]),
            413: errorSchema("request_too_large"),
            415: errorSchema("unsupported_media_type"),
            429: errorSchema("rate_limited"),
            503: Type.Union([errorSchema("temporarily_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        const started = instrumentation?.now?.() ?? performance.now();
        const actionType = request.body.actionType;
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        try {
          const outcome = await service.execute({ envelope: request.body, server });
          const durableResponseStatus = actionResultStatusV1Bytes(outcome.body);
          const statusCode = outcome.statusCode ?? durableResponseStatus;
          if (durableResponseStatus === null || statusCode !== durableResponseStatus) {
            throw new Error("action_result_invalid");
          }
          return reply.code(statusCode).type("application/json; charset=utf-8").send(outcome.body);
        } catch (error) {
          const code = property(error, "code");
          if (code === "request_invalid" || code === "invalid_action") return reply.code(400).send({ code });
          if (code === "permission_denied") return reply.code(403).send({ code });
          if (code === "conflict") {
            instrumentation?.telemetry.observe("idempotency_conflict_total", 1, {
              actionType, outcomeCode: "conflict", environment: instrumentation.environment,
            });
            return reply.code(409).send({ code });
          }
          if (code === "rate_limited") {
            const retryAfter = property(error, "retryAfterSeconds");
            if (typeof retryAfter === "number" && Number.isSafeInteger(retryAfter) && retryAfter > 0) {
              reply.header("Retry-After", String(retryAfter));
            }
            return reply.code(429).send({ code });
          }
          return reply.code(503).send({ code: "temporarily_unavailable" });
        } finally {
          instrumentation?.telemetry.observe("action_latency_ms", Math.max(0, (instrumentation.now?.() ?? performance.now()) - started), {
            actionType, environment: instrumentation.environment,
          });
        }
      },
    );
  });
}
