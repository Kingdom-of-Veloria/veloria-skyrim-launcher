import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AccountLinkError,
  type AccountLinkService,
  type LauncherAccessAuthorizer,
} from "../../bridge/admission/account-link-service.js";

const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/u;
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
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

export async function registerLauncherSkyMpAdmissionApprovalRoute(app: FastifyInstance, options: {
  service: AccountLinkService;
  access: LauncherAccessAuthorizer;
}): Promise<void> {
  app.post<{ Body: Static<typeof bodySchema> }>("/auth/launcher/skymp-admission/approve", {
    bodyLimit: 512,
    errorHandler: approvalRouteError,
    onRequest: requireJson,
    schema: { body: bodySchema },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const match = typeof request.headers.authorization === "string"
      ? bearerPattern.exec(request.headers.authorization)
      : null;
    if (!match) return reply.code(401).send({ error: "authentication_failed" });
    try {
      const accountId = await options.access.authorize(match[1]!);
      return reply.code(200).send(await options.service.approve({ userCode: request.body.userCode, accountId }));
    } catch (error) {
      if (error instanceof AccountLinkError && error.code === "challenge_denied") {
        return reply.code(401).send({ error: "authentication_failed" });
      }
      if (error instanceof AccountLinkError && error.code !== "temporarily_unavailable") {
        return reply.code(error.code === "account_not_ready" ? 403 : 404).send({ error: error.code });
      }
      return reply.code(503).send({ error: "challenge_unavailable" });
    }
  });
}
