import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthenticationError, type Authenticate } from "../services/authenticate.js";
import { WebSessionError, type WebSessionService } from "../services/web-sessions.js";

const loginBody = Type.Object({
  identity: Type.String({ minLength: 1, maxLength: 320 }),
  password: Type.String({ minLength: 1, maxLength: 1_024 }),
}, { additionalProperties: false });

const logoutBody = Type.Object({}, { additionalProperties: false });

const cookieName = "veloria_session";
const cookieBase = Object.freeze({
  path: "/auth/web",
  httpOnly: true,
  secure: true,
  sameSite: "lax" as const,
});

function errorProperty(error: unknown, property: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && property in error
    ? (error as Record<string, unknown>)[property]
    : undefined;
}

function installWebErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, _request, reply) => {
    const code = errorProperty(error, "code");
    if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: "request_too_large" });
    }
    if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      return reply.code(415).send({ error: "unsupported_media_type" });
    }
    if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || errorProperty(error, "validation")) {
      return reply.code(400).send({ error: "request_invalid" });
    }
    return reply.code(503).send({ error: "authentication_unavailable" });
  });
}

async function requireJson(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

function requireOrigin(allowedOrigins: ReadonlySet<string>) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !allowedOrigins.has(origin)) {
      await reply.code(403).send({ error: "origin_invalid" });
    }
  };
}

function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(cookieName, cookieBase);
}

export async function registerWebAuthRoutes(app: FastifyInstance, options: {
  authenticate: Authenticate;
  sessions: WebSessionService;
  allowedOrigins: ReadonlySet<string>;
  sessionLifetimeSeconds: number;
}): Promise<void> {
  await app.register(async (routes) => {
    installWebErrorHandler(routes);
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    const exactOrigin = requireOrigin(options.allowedOrigins);

    routes.post<{ Body: Static<typeof loginBody> }>("/auth/web/login", {
      bodyLimit: 2_048,
      onRequest: [exactOrigin, requireJson],
      schema: { body: loginBody },
    }, async (request, reply) => {
      try {
        const authenticated = await options.authenticate(request.body.identity, request.body.password);
        const created = await options.sessions.issue(authenticated);
        reply.setCookie(cookieName, created.sessionToken, {
          ...cookieBase,
          maxAge: options.sessionLifetimeSeconds,
        });
        return reply.code(200).send({ status: "authenticated", ...created.view });
      } catch (error) {
        if (error instanceof AuthenticationError && error.code === "request_invalid") {
          return reply.code(400).send({ error: "request_invalid" });
        }
        if (error instanceof AuthenticationError && error.code === "authentication_failed") {
          return reply.code(401).send({ error: "authentication_failed" });
        }
        if (error instanceof WebSessionError && error.code === "authentication_failed") {
          return reply.code(401).send({ error: "authentication_failed" });
        }
        return reply.code(503).send({ error: "authentication_unavailable" });
      }
    });

    routes.get("/auth/web/session", async (request, reply) => {
      const sessionToken = request.cookies[cookieName];
      try {
        const view = await options.sessions.get(sessionToken ?? "");
        return reply.code(200).send({ status: "authenticated", ...view });
      } catch (error) {
        if (error instanceof WebSessionError && error.code === "authentication_required") {
          clearSessionCookie(reply);
          return reply.code(401).send({ error: "authentication_required" });
        }
        return reply.code(503).send({ error: "authentication_unavailable" });
      }
    });

    routes.post<{ Body: Static<typeof logoutBody> }>("/auth/web/logout", {
      bodyLimit: 128,
      onRequest: [exactOrigin, requireJson],
      schema: { body: logoutBody },
    }, async (request, reply) => {
      const sessionToken = request.cookies[cookieName];
      if (sessionToken) {
        const csrfToken = request.headers["x-csrf-token"];
        try {
          await options.sessions.revoke(
            sessionToken,
            typeof csrfToken === "string" ? csrfToken : "",
          );
        } catch (error) {
          if (error instanceof WebSessionError && error.code === "csrf_invalid") {
            return reply.code(403).send({ error: "csrf_invalid" });
          }
          return reply.code(503).send({ error: "authentication_unavailable" });
        }
      }
      clearSessionCookie(reply);
      return reply.code(204).send();
    });
  });
}
