import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError, type Authenticate } from "../services/authenticate.js";
import { LauncherSessionError, type LauncherSessionService } from "../services/launcher-sessions.js";

const credential = Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" });
const loginBody = Type.Object({
  identity: Type.String({ minLength: 1, maxLength: 320 }),
  password: Type.String({ minLength: 1, maxLength: 1_024 }),
}, { additionalProperties: false });
const refreshBody = Type.Object({ refreshToken: credential }, { additionalProperties: false });

function property(error: unknown, key: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && key in error
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

async function requireJson(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

function sendAuthenticationError(error: unknown, reply: FastifyReply) {
  if (
    (error instanceof AuthenticationError && error.code === "authentication_failed") ||
    (error instanceof LauncherSessionError && error.code === "authentication_failed")
  ) return reply.code(401).send({ error: "authentication_failed" });
  if (error instanceof AuthenticationError && error.code === "request_invalid") {
    return reply.code(400).send({ error: "request_invalid" });
  }
  return reply.code(503).send({ error: "authentication_unavailable" });
}

export async function registerLauncherAuthRoutes(app: FastifyInstance, options: {
  authenticate: Authenticate;
  sessions: LauncherSessionService;
}): Promise<void> {
  await app.register(async (routes) => {
    routes.setErrorHandler((error, _request, reply) => {
      const code = property(error, "code");
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ error: "request_too_large" });
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ error: "unsupported_media_type" });
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || property(error, "validation")) {
        return reply.code(400).send({ error: "request_invalid" });
      }
      return reply.code(503).send({ error: "authentication_unavailable" });
    });
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });

    routes.post<{ Body: Static<typeof loginBody> }>("/auth/launcher/login", {
      bodyLimit: 2_048,
      onRequest: requireJson,
      schema: { body: loginBody },
    }, async (request, reply) => {
      try {
        const authenticated = await options.authenticate(request.body.identity, request.body.password);
        return reply.code(200).send(await options.sessions.issue(authenticated));
      } catch (error) {
        return sendAuthenticationError(error, reply);
      }
    });

    routes.post<{ Body: Static<typeof refreshBody> }>("/auth/launcher/refresh", {
      bodyLimit: 1_024,
      onRequest: requireJson,
      schema: { body: refreshBody },
    }, async (request, reply) => {
      try {
        return reply.code(200).send(await options.sessions.rotate(request.body.refreshToken));
      } catch (error) {
        return sendAuthenticationError(error, reply);
      }
    });

    routes.post<{ Body: Static<typeof refreshBody> }>("/auth/launcher/logout", {
      bodyLimit: 1_024,
      onRequest: requireJson,
      schema: { body: refreshBody },
    }, async (request, reply) => {
      try {
        await options.sessions.revoke(request.body.refreshToken);
        return reply.code(204).send();
      } catch (error) {
        return sendAuthenticationError(error, reply);
      }
    });
  });
}
