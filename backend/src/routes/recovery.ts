import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RecoveryError, type RecoveryService } from "../services/recovery.js";

const requestBody = Type.Object({
  identity: Type.String({ minLength: 1, maxLength: 320 }),
}, { additionalProperties: false });
const resetBody = Type.Object({
  token: Type.String({ minLength: 43, maxLength: 43 }),
  password: Type.String({ minLength: 1, maxLength: 1_024 }),
}, { additionalProperties: false });

function property(error: unknown, name: "code" | "validation") {
  return typeof error === "object" && error !== null && name in error
    ? (error as Record<string, unknown>)[name] : undefined;
}

async function requireJson(request: FastifyRequest, reply: FastifyReply) {
  if (typeof request.headers["content-type"] !== "string"
    || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers["content-type"])) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

export async function registerRecoveryRoutes(app: FastifyInstance, service: RecoveryService) {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      if (property(error, "code") === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return reply.code(413).send({ error: "request_too_large" });
      }
      if (property(error, "code") === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
        return reply.code(415).send({ error: "unsupported_media_type" });
      }
      if (property(error, "code") === "FST_ERR_CTP_INVALID_JSON_BODY" || property(error, "validation")) {
        return reply.code(400).send({ error: "request_invalid" });
      }
      return reply.code(503).send({ error: "recovery_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });

    routes.post<{ Body: Static<typeof requestBody> }>("/auth/password/request", {
      bodyLimit: 1_024, onRequest: [requireJson], schema: { body: requestBody },
    }, async (request, reply) => {
      try {
        await service.requestPassword(request.body.identity, request.ip);
        return reply.code(202).send({ status: "accepted" });
      } catch (error) {
        if (error instanceof RecoveryError && error.code === "protection_unavailable") {
          return reply.code(503).send({ error: "protection_unavailable" });
        }
        if (error instanceof RecoveryError && error.code === "recovery_unavailable") {
          return reply.code(503).send({ error: "recovery_unavailable" });
        }
        if (error instanceof RecoveryError && error.code === "rate_limited") {
          return reply.code(429).send({ error: "rate_limited" });
        }
        return reply.code(202).send({ status: "accepted" });
      }
    });

    routes.post<{ Body: Static<typeof resetBody> }>("/auth/password/reset", {
      bodyLimit: 2_048, onRequest: [requireJson], schema: { body: resetBody },
    }, async (request, reply) => {
      try {
        await service.resetPassword(request.body.token, request.body.password, request.ip);
        return reply.code(200).send({ status: "password_reset" });
      } catch (error) {
        if (error instanceof RecoveryError) {
          if (["password_reset_invalid", "password_invalid", "password_breached"].includes(error.code)) {
            return reply.code(400).send({ error: error.code });
          }
          if (error.code === "rate_limited") return reply.code(429).send({ error: "rate_limited" });
          if (error.code === "breach_check_unavailable") {
            return reply.code(503).send({ error: "breach_check_unavailable" });
          }
        }
        return reply.code(503).send({ error: "recovery_unavailable" });
      }
    });
  });
}
