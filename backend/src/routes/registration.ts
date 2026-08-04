import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Type, type Static } from "@sinclair/typebox";
import { AccountOperationError, type RegistrationService } from "../services/registration.js";

const registrationBody = Type.Object({
  email: Type.String({ minLength: 1, maxLength: 320 }),
  characterName: Type.String({ minLength: 1, maxLength: 128 }),
  password: Type.String({ minLength: 1, maxLength: 1_024 }),
  termsVersion: Type.String({ minLength: 1, maxLength: 64 }),
}, { additionalProperties: false });

function errorProperty(error: unknown, property: "code" | "validation"): unknown {
  return typeof error === "object" && error !== null && property in error
    ? (error as Record<string, unknown>)[property]
    : undefined;
}

export function installSafeBodyErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, _request, reply) => {
    const code = errorProperty(error, "code");
    if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return reply.code(413).send({ error: "request_too_large" });
    }
    if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") {
      return reply.code(415).send({ error: "unsupported_media_type" });
    }
    if (errorProperty(error, "validation")) {
      return reply.code(400).send({ error: "request_invalid" });
    }
    return reply.code(503).send({ error: "registration_unavailable" });
  });
}

export async function requireJson(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    await reply.code(415).send({ error: "unsupported_media_type" });
  }
}

function registrationStatus(code: AccountOperationError["code"]): number {
  switch (code) {
    case "email_invalid":
    case "character_name_invalid":
    case "password_invalid":
    case "password_breached":
    case "terms_version_invalid":
      return 400;
    case "identity_unavailable":
      return 409;
    case "rate_limited":
      return 429;
    default:
      return 503;
  }
}

export async function registerRegistrationRoute(
  app: FastifyInstance,
  service: RegistrationService,
): Promise<void> {
  await app.register(async (routes) => {
    installSafeBodyErrorHandler(routes);
    routes.post<{ Body: Static<typeof registrationBody> }>("/auth/register", {
      bodyLimit: 2_048,
      onRequest: requireJson,
      schema: { body: registrationBody },
    }, async (request, reply) => {
      try {
        await service.register({ ...request.body, source: request.ip });
        return reply.code(202).send({ status: "verification_required" });
      } catch (error) {
        const operation = error instanceof AccountOperationError
          ? error
          : new AccountOperationError("registration_unavailable");
        return reply.code(registrationStatus(operation.code)).send({ error: operation.code });
      }
    });
  });
}
