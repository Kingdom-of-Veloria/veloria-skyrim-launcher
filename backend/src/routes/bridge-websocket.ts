import websocket from "@fastify/websocket";
import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BridgeClock } from "../bridge/types.js";
import type { AcknowledgementService } from "../bridge/events/acknowledge.js";
import {
  ActiveChannelRegistry,
  authorizeChannelUpgrade,
  EventChannelSession,
  isSecureBridgeTransport,
  type ActiveChannelLease,
} from "../bridge/events/channel-session.js";
import type { ReplayService } from "../bridge/events/replay.js";
import type { BridgeChannelCredentialService, BridgeEnvironment, ChannelScope } from "../bridge/security/channel-credentials.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const sequencePattern = "^[1-9][0-9]{0,19}$";
const replayQuery = Type.Object({
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  expectedSequence: Type.String({ minLength: 1, maxLength: 20, pattern: sequencePattern }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
}, { additionalProperties: false });

const replayResponse = Type.Object({
  version: Type.Literal(1),
  streamId: Type.String({ pattern: uuidPattern }),
  expectedSequence: Type.String({ pattern: sequencePattern }),
  events: Type.Array(Type.Unknown(), { maxItems: 100 }),
}, { additionalProperties: false });

interface UpgradeIdentity {
  serverId: string;
  environment: BridgeEnvironment;
  scopes: readonly ChannelScope[];
  lease: ActiveChannelLease;
}

declare module "fastify" {
  interface FastifyRequest {
    readonly bridgeChannelIdentity?: UpgradeIdentity;
  }
}

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function singleRawHeader(request: FastifyRequest, name: string): string | undefined {
  const values: string[] = [];
  for (let index = 0; index < request.raw.rawHeaders.length; index += 2) {
    if (request.raw.rawHeaders[index]?.toLowerCase() === name) {
      const value = request.raw.rawHeaders[index + 1];
      if (value !== undefined) values.push(value);
    }
  }
  return values.length === 1 ? values[0] : undefined;
}

function secure(request: FastifyRequest, mode: BridgeEnvironment): boolean {
  const encrypted = (request.raw.socket as { encrypted?: boolean }).encrypted === true;
  const forwardedProto = singleRawHeader(request, "x-forwarded-proto");
  return isSecureBridgeTransport(mode, {
    encrypted,
    ...(forwardedProto === undefined ? {} : { forwardedProto }),
    trustedProxy: request.protocol === "https",
  });
}

export interface BridgeEventRoutesOptions {
  mode: BridgeEnvironment;
  clock: BridgeClock;
  credentials: Pick<BridgeChannelCredentialService, "consume">;
  acknowledgements: AcknowledgementService;
  replay: ReplayService;
  registry?: ActiveChannelRegistry;
}

export async function registerBridgeEventRoutes(app: FastifyInstance, options: BridgeEventRoutesOptions): Promise<void> {
  const registry = options.registry ?? new ActiveChannelRegistry(1);
  await app.register(websocket, { options: { maxPayload: 65_536 } });

  await app.register(async (routes) => {
    routes.addHook("onSend", async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
    });
    routes.get<{ Querystring: Static<typeof replayQuery> }>(
      "/internal/skymp/v1/events",
      {
        config: { skyMpAuthenticated: true },
        schema: {
          querystring: replayQuery,
          response: {
            200: replayResponse,
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("replay_denied"),
            409: errorSchema("replay_gap"),
            426: errorSchema("secure_transport_required"),
            503: Type.Union([errorSchema("replay_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        if (!secure(request, options.mode)) return reply.code(426).send({ code: "secure_transport_required" });
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        try {
          const events = await options.replay.loadPage({ serverId: server.id, ...request.query });
          return reply.code(200).send({
            version: 1,
            streamId: request.query.streamId,
            expectedSequence: request.query.expectedSequence,
            events,
          });
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          if (code === "replay_denied") return reply.code(403).send({ code });
          if (code === "replay_gap") return reply.code(409).send({ code });
          return reply.code(503).send({ code: "replay_unavailable" });
        }
      },
    );

    routes.get(
      "/internal/skymp/v1/events/socket",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (!secure(request, options.mode)) return reply.code(426).send({ code: "secure_transport_required" });
          const serverId = singleRawHeader(request, "x-kov-server-id");
          const authorization = singleRawHeader(request, "authorization");
          if (!serverId) return reply.code(401).send({ code: "channel_denied" });
          try {
            const identity = await authorizeChannelUpgrade({
              authorization,
              requestTarget: request.raw.url ?? request.url,
              serverId,
              environment: options.mode,
              credentials: options.credentials,
              registry,
            });
            Object.defineProperty(request, "bridgeChannelIdentity", {
              value: identity,
              enumerable: false,
              writable: false,
              configurable: false,
            });
          } catch (error) {
            const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
            return reply.code(code === "channel_limit_reached" ? 429 : 401).send({
              code: code === "channel_limit_reached" ? "channel_limit_reached" : "channel_denied",
            });
          }
        },
      },
      (socket, request) => {
        const identity = request.bridgeChannelIdentity;
        if (!identity) {
          socket.close(1008, "channel_denied");
          return;
        }
        const session = new EventChannelSession({
          serverId: identity.serverId,
          acknowledgements: options.acknowledgements,
          replay: options.replay,
          send: (frame) => socket.send(frame),
          clock: options.clock,
        });
        const close = () => {
          identity.lease.close();
          void session.close();
        };
        socket.once("close", close);
        socket.once("error", close);
        socket.on("message", (data: string | Buffer | ArrayBuffer | Buffer[]) => {
          const message = typeof data === "string"
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : Array.isArray(data)
                ? Buffer.concat(data)
                : data;
          void session.receive(message);
        });
        void session.resume();
      },
    );
  });
}
