import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { GameTicketError, type GameTicketService } from "../services/game-tickets.js";

const bearerPattern = /^Bearer ([A-Za-z0-9_-]{43})$/u;
const requestHeaders = Type.Object({
  authorization: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: true });
const ticketResponse = Type.Object({
  ticket: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
  expiresIn: Type.Integer({ minimum: 1, maximum: 60 }),
}, { additionalProperties: false });

function errorResponse(error: string) {
  return Type.Object({ error: Type.Literal(error) }, { additionalProperties: false });
}

function property(error: unknown, name: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && name in error
    ? (error as Record<string, unknown>)[name]
    : undefined;
}

async function requireSupportedBodyMediaType(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const contentLength = request.headers["content-length"];
  if (request.headers["transfer-encoding"] !== undefined) {
    await reply.code(400).send({ error: "request_invalid" });
    return;
  }
  if (contentLength === undefined || contentLength === "0") return;
  if (!/^[1-9][0-9]*$/u.test(contentLength)) {
    await reply.code(400).send({ error: "request_invalid" });
    return;
  }
  const length = BigInt(contentLength);
  if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
    await reply.code(400).send({ error: "request_invalid" });
    return;
  }
  if (length > 64n) {
    await reply.code(413).send({ error: "request_too_large" });
    return;
  }
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string") {
    await reply.code(400).send({ error: "request_invalid" });
    return;
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

async function rejectParsedBody(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (request.body !== undefined) {
    await reply.code(400).send({ error: "request_invalid" });
  }
}

export async function registerGameTicketRoute(
  app: FastifyInstance,
  service: GameTicketService,
): Promise<void> {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = property(error, "code");
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return reply.code(413).send({ error: "request_too_large" });
      }
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
        return reply.code(415).send({ error: "unsupported_media_type" });
      }
      if (
        code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
        property(error, "validation")
      ) {
        return reply.code(400).send({ error: "request_invalid" });
      }
      return reply.code(503).send({ error: "ticket_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Pragma", "no-cache");
    });
    routes.post("/auth/game-ticket", {
      bodyLimit: 64,
      onRequest: requireSupportedBodyMediaType,
      preValidation: rejectParsedBody,
      schema: {
        headers: requestHeaders,
        response: {
          200: ticketResponse,
          400: errorResponse("request_invalid"),
          401: errorResponse("authentication_failed"),
          403: errorResponse("account_not_ready"),
          413: errorResponse("request_too_large"),
          415: errorResponse("unsupported_media_type"),
          503: errorResponse("ticket_unavailable"),
        },
      },
    }, async (request, reply) => {
      const match = typeof request.headers.authorization === "string"
        ? bearerPattern.exec(request.headers.authorization)
        : null;
      if (!match) return reply.code(401).send({ error: "authentication_failed" });
      try {
        return reply.code(200).send(await service.issue(match[1]!, request.ip));
      } catch (error) {
        if (error instanceof GameTicketError && error.code === "authentication_failed") {
          return reply.code(401).send({ error: "authentication_failed" });
        }
        if (error instanceof GameTicketError && error.code === "account_not_ready") {
          return reply.code(403).send({ error: "account_not_ready" });
        }
        return reply.code(503).send({ error: "ticket_unavailable" });
      }
    });
  });
}
