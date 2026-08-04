import type { FastifyInstance } from "fastify";
import { Type, type Static } from "@sinclair/typebox";
import { installSafeBodyErrorHandler, requireJson } from "./registration.js";
import { AccountOperationError, type RegistrationService } from "../services/registration.js";

const resendBody = Type.Object({
  email: Type.String({ minLength: 1, maxLength: 320 }),
}, { additionalProperties: false });

const consumeBody = Type.Object({
  token: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });

const genericResend = Object.freeze({ status: "verification_sent_if_eligible" });

function consumeStatus(code: AccountOperationError["code"]): number {
  if (code === "verification_token_invalid") return 400;
  if (code === "rate_limited") return 429;
  return 503;
}

export async function registerVerificationRoutes(
  app: FastifyInstance,
  service: RegistrationService,
): Promise<void> {
  await app.register(async (routes) => {
    installSafeBodyErrorHandler(routes);
    routes.post<{ Body: Static<typeof resendBody> }>("/auth/verification/resend", {
      bodyLimit: 512,
      onRequest: requireJson,
      schema: { body: resendBody },
    }, async (request, reply) => {
      try {
        await service.resend(request.body.email, request.ip);
        return reply.code(202).send(genericResend);
      } catch (error) {
        if (error instanceof AccountOperationError && error.code === "protection_unavailable") {
          return reply.code(503).send({ error: "protection_unavailable" });
        }
        return reply.code(202).send(genericResend);
      }
    });

    routes.post<{ Body: Static<typeof consumeBody> }>("/auth/verification/consume", {
      bodyLimit: 512,
      onRequest: requireJson,
      schema: { body: consumeBody },
    }, async (request, reply) => {
      try {
        await service.consume(request.body.token, request.ip);
        return reply.code(200).send({ status: "verified" });
      } catch (error) {
        const operation = error instanceof AccountOperationError
          ? error
          : new AccountOperationError("verification_unavailable");
        return reply.code(consumeStatus(operation.code)).send({ error: operation.code });
      }
    });
  });
}
