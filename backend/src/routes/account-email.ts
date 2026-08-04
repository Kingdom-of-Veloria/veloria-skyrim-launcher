import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RecoveryError, type RecoveryService } from "../services/recovery.js";

const requestBody = Type.Object({
  email: Type.String({ minLength: 1, maxLength: 320 }),
  password: Type.String({ minLength: 1, maxLength: 1_024 }),
}, { additionalProperties: false });
const verifyBody = Type.Object({ token: Type.String({ minLength: 43, maxLength: 43 }) }, {
  additionalProperties: false,
});
const cookieName = "veloria_session";

async function requireJson(request: FastifyRequest, reply: FastifyReply) {
  if (typeof request.headers["content-type"] !== "string"
    || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers["content-type"])) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

function exactOrigin(allowed: ReadonlySet<string>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (typeof request.headers.origin !== "string" || !allowed.has(request.headers.origin)) {
      await reply.code(403).send({ error: "origin_invalid" });
    }
  };
}

function errorReply(error: unknown, reply: FastifyReply) {
  if (!(error instanceof RecoveryError)) return reply.code(503).send({ error: "recovery_unavailable" });
  if (error.code === "authentication_required") return reply.code(401).send({ error: error.code });
  if (error.code === "csrf_invalid") return reply.code(403).send({ error: error.code });
  if (error.code === "rate_limited") return reply.code(429).send({ error: error.code });
  if (error.code === "email_unavailable") return reply.code(409).send({ error: error.code });
  if (error.code === "email_invalid" || error.code === "recent_password_required") {
    return reply.code(400).send({ error: error.code });
  }
  return reply.code(503).send({ error: "recovery_unavailable" });
}

export async function registerAccountEmailRoutes(app: FastifyInstance, options: {
  service: RecoveryService;
  allowedOrigins: ReadonlySet<string>;
}) {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ error: "request_too_large" });
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ error: "unsupported_media_type" });
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY"
        || (typeof error === "object" && error !== null && "validation" in error && error.validation)) {
        return reply.code(400).send({ error: "request_invalid" });
      }
      return reply.code(503).send({ error: "recovery_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });
    const origin = exactOrigin(options.allowedOrigins);

    routes.post<{ Body: Static<typeof requestBody> }>("/auth/account/email/request", {
      bodyLimit: 2_048, onRequest: [origin, requireJson], schema: { body: requestBody },
    }, async (request, reply) => {
      try {
        await options.service.requestEmailChange({
          sessionToken: request.cookies[cookieName] ?? "",
          csrfToken: typeof request.headers["x-csrf-token"] === "string" ? request.headers["x-csrf-token"] : "",
          email: request.body.email, password: request.body.password, source: request.ip,
        });
        return reply.code(202).send({ status: "verification_required" });
      } catch (error) { return errorReply(error, reply); }
    });

    routes.post<{ Body: Static<typeof verifyBody> }>("/auth/account/email/verify", {
      bodyLimit: 512, onRequest: [origin, requireJson], schema: { body: verifyBody },
    }, async (request, reply) => {
      try {
        await options.service.verifyEmailChange({
          sessionToken: request.cookies[cookieName] ?? "",
          csrfToken: typeof request.headers["x-csrf-token"] === "string" ? request.headers["x-csrf-token"] : "",
          token: request.body.token, source: request.ip,
        });
        reply.clearCookie(cookieName, { path: "/auth", httpOnly: true, secure: true, sameSite: "lax" });
        return reply.code(200).send({ status: "email_changed" });
      } catch (error) { return errorReply(error, reply); }
    });
  });
}
