import { Type } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BridgeChannelCredentialService, BridgeEnvironment } from "../../bridge/security/channel-credentials.js";
import { isSecureBridgeTransport } from "../../bridge/events/channel-session.js";

const credentialResponse = Type.Object({
  credential: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
  expiresAt: Type.String({ minLength: 24, maxLength: 24, pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$" }),
  scopes: Type.Tuple([Type.Literal("events:read"), Type.Literal("events:ack")]),
}, { additionalProperties: false });

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function secure(request: FastifyRequest, mode: BridgeEnvironment): boolean {
  const encrypted = (request.raw.socket as { encrypted?: boolean }).encrypted === true;
  const forwarded = request.headers["x-forwarded-proto"];
  return isSecureBridgeTransport(mode, {
    encrypted,
    ...(typeof forwarded === "string" ? { forwardedProto: forwarded } : {}),
    trustedProxy: request.protocol === "https",
  });
}

export async function registerSkyMpChannelRoute(
  app: FastifyInstance,
  service: Pick<BridgeChannelCredentialService, "issue">,
  mode: BridgeEnvironment,
): Promise<void> {
  await app.register(async (routes) => {
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    routes.post(
      "/internal/skymp/v1/channels",
      {
        bodyLimit: 128,
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          body: Type.Object({}, { additionalProperties: false }),
          response: {
            201: credentialResponse,
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("channel_denied"),
            426: errorSchema("secure_transport_required"),
            503: Type.Union([errorSchema("channel_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        if (!secure(request, mode)) return reply.code(426).send({ code: "secure_transport_required" });
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        if (!server.capabilities.includes("events")) return reply.code(403).send({ code: "channel_denied" });
        try {
          return reply.code(201).send(await service.issue({ server }));
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          return code === "channel_denied"
            ? reply.code(403).send({ code: "channel_denied" })
            : reply.code(503).send({ code: "channel_unavailable" });
        }
      },
    );
  });
}
