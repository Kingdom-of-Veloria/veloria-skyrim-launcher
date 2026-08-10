import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AccountLinkError, type AccountLinkService } from "../../bridge/admission/account-link-service.js";
import { WebSessionError, type WebSessionService } from "../../services/web-sessions.js";

const bodySchema = Type.Object({
  userCode: Type.String({ minLength: 9, maxLength: 9, pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
}, { additionalProperties: false });

function approvalRouteError(error: unknown, _request: unknown, reply: { code(status: number): { send(body: object): unknown } }) {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ error: "request_too_large" });
  if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ error: "unsupported_media_type" });
  if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || (typeof error === "object" && error !== null && "validation" in error)) {
    return reply.code(400).send({ error: "request_invalid" });
  }
  return reply.code(503).send({ error: "challenge_unavailable" });
}

async function requireJson(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (typeof request.headers["content-type"] !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers["content-type"])) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

export async function registerWebSkyMpAdmissionApprovalRoute(app: FastifyInstance, options: {
  service: AccountLinkService;
  sessions: WebSessionService;
  allowedOrigins: ReadonlySet<string>;
}): Promise<void> {
  app.post<{ Body: Static<typeof bodySchema> }>("/auth/skymp/admission-challenges/approve", {
    bodyLimit: 512,
    errorHandler: approvalRouteError,
    onRequest: [async (request, reply) => {
      if (typeof request.headers.origin !== "string" || !options.allowedOrigins.has(request.headers.origin)) {
        await reply.code(403).send({ error: "origin_invalid" });
      }
    }, requireJson],
    schema: { body: bodySchema },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const session = await options.sessions.authorizeMutation(
        request.cookies.veloria_session ?? "",
        typeof request.headers["x-csrf-token"] === "string" ? request.headers["x-csrf-token"] : "",
      );
      return reply.code(200).send(await options.service.approve({ userCode: request.body.userCode, accountId: session.accountId }));
    } catch (error) {
      if (error instanceof WebSessionError) {
        return reply.code(error.code === "csrf_invalid" ? 403 : 401).send({ error: error.code });
      }
      if (error instanceof AccountLinkError && error.code !== "temporarily_unavailable") {
        return reply.code(error.code === "account_not_ready" ? 403 : 404).send({ error: error.code });
      }
      return reply.code(503).send({ error: "challenge_unavailable" });
    }
  });
}
