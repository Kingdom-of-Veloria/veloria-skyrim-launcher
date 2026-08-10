import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { AccountLinkService } from "../../bridge/admission/account-link-service.js";
import { AccountLinkError } from "../../bridge/admission/account-link-service.js";
import { CreateAdmissionChallengeV1Schema } from "../../bridge/admission/account-link-contract.js";

const credential = Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" });
const redeemBody = Type.Object({
  schemaVersion: Type.Literal(1),
  deviceCode: credential,
  connectionGuid: Type.String({ minLength: 1, maxLength: 20, pattern: "^[0-9]{1,20}$" }),
  actorReference: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
}, { additionalProperties: false });

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function internalRouteError(error: unknown, _request: unknown, reply: { code(status: number): { send(body: object): unknown } }) {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ code: "request_too_large" });
  if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ code: "unsupported_media_type" });
  if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || (typeof error === "object" && error !== null && "validation" in error)) {
    return reply.code(400).send({ code: "request_invalid" });
  }
  return reply.code(503).send({ code: "challenge_unavailable" });
}

export async function registerSkyMpAdmissionChallengeRoutes(
  app: FastifyInstance,
  service: AccountLinkService,
): Promise<void> {
  await app.register(async (routes) => {
    routes.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });
    routes.post<{ Body: Static<typeof CreateAdmissionChallengeV1Schema> }>(
      "/internal/skymp/v1/admission-challenges",
      {
        bodyLimit: 1_024,
        errorHandler: internalRouteError,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: { body: CreateAdmissionChallengeV1Schema },
      },
      async (request, reply) => {
        if (!request.skyMpServer) return reply.code(401).send({ code: "skymp_auth_failed" });
        try {
          return reply.code(201).send(await service.create({
            connectionGuid: request.body.connectionGuid,
            server: request.skyMpServer,
          }));
        } catch (error) {
          if (error instanceof AccountLinkError && error.code !== "temporarily_unavailable") {
            return reply.code(403).send({ code: "challenge_denied" });
          }
          return reply.code(503).send({ code: "challenge_unavailable" });
        }
      },
    );
    routes.post<{ Body: Static<typeof redeemBody> }>(
      "/internal/skymp/v1/admission-challenges/redeem",
      {
        bodyLimit: 1_024,
        errorHandler: internalRouteError,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: { body: redeemBody },
      },
      async (request, reply) => {
        if (!request.skyMpServer) return reply.code(401).send({ code: "skymp_auth_failed" });
        try {
          const result = await service.redeem({ ...request.body, server: request.skyMpServer });
          return reply.code(result.status === "accepted" ? 200 : 202).send(result);
        } catch (error) {
          if (error instanceof AccountLinkError && error.code !== "temporarily_unavailable") {
            return reply.code(error.code === "challenge_expired" ? 410 : 403).send({ code: error.code });
          }
          return reply.code(503).send({ code: "challenge_unavailable" });
        }
      },
    );
  });
}
