import websocket from "@fastify/websocket";
import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { IncomingMessage } from "node:http";
import type { BridgeClock } from "../bridge/types.js";
import type { AcknowledgementService } from "../bridge/events/acknowledge.js";
import {
  ActiveChannelRegistry,
  authorizeChannelUpgrade,
  EventChannelSession,
  isSecureBridgeTransport,
  SerializedChannelOperations,
} from "../bridge/events/channel-session.js";
import type { ReplayService } from "../bridge/events/replay.js";
import type { SnapshotProvider } from "../bridge/events/snapshot-provider.js";
import type { PoisonEventQuarantine } from "../bridge/events/quarantine.js";
import type { BridgeChannelCredentialService, BridgeEnvironment } from "../bridge/security/channel-credentials.js";
import { BoundedWebSocketQueue, SlowConsumerError, type LiveEventChannelRegistry } from "../workers/outbox-dispatcher.js";
import type { ActiveSocketRegistry } from "../workers/worker-supervisor.js";
import type { BridgeTelemetry } from "../bridge/observability/metrics.js";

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
  snapshot: Type.Optional(Type.Unknown()),
  recoveryId: Type.Optional(Type.String({ pattern: uuidPattern })),
  deliveredThroughSequence: Type.Optional(Type.String({ pattern: "^(0|[1-9][0-9]{0,19})$" })),
  requiresAcknowledgement: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });

const recoveryAcknowledgement = Type.Object({
  version: Type.Literal(1),
  recoveryId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  streamId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidPattern }),
  throughSequence: Type.String({ minLength: 1, maxLength: 20, pattern: "^(0|[1-9][0-9]{0,19})$" }),
}, { additionalProperties: false });

type CleanupDisposition = "retry" | "shutdown";

export function createCleanupDispositionLatch(): (requested: CleanupDisposition) => CleanupDisposition {
  let disposition: CleanupDisposition | undefined;
  return (requested) => {
    disposition ??= requested;
    return disposition;
  };
}

const recoveryAcknowledgementResponse = Type.Object({
  version: Type.Literal(1),
  streamId: Type.String({ pattern: uuidPattern }),
  acknowledgedSequence: Type.String({ pattern: "^(0|[1-9][0-9]{0,19})$" }),
}, { additionalProperties: false });

type UpgradeIdentity = Awaited<ReturnType<typeof authorizeChannelUpgrade>>;

interface PendingUpgradeIdentity {
  accept(): UpgradeIdentity;
}

type VerifyClientCallback = (
  result: boolean,
  code?: number,
  message?: string,
  headers?: Record<string, string>,
) => void;

function errorSchema(code: string) {
  return Type.Object({ code: Type.Literal(code) }, { additionalProperties: false });
}

function singleRawHeader(request: Pick<FastifyRequest["raw"], "rawHeaders">, name: string): string | undefined {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) {
      const value = request.rawHeaders[index + 1];
      if (value !== undefined) values.push(value);
    }
  }
  return values.length === 1 ? values[0] : undefined;
}

function secure(request: FastifyRequest, mode: BridgeEnvironment): boolean {
  const encrypted = (request.raw.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const forwardedProto = singleRawHeader(request.raw, "x-forwarded-proto");
  return isSecureBridgeTransport(mode, {
    encrypted,
    ...(forwardedProto === undefined ? {} : { forwardedProto }),
    trustedProxy: request.protocol === "https",
  });
}

export interface BridgeEventRoutesOptions {
  mode: BridgeEnvironment;
  clock: BridgeClock;
  credentials: Pick<BridgeChannelCredentialService, "reserve">;
  acknowledgements: AcknowledgementService;
  replay: ReplayService;
  snapshots?: SnapshotProvider;
  quarantine?: Pick<PoisonEventQuarantine, "recordFailure">;
  registry?: ActiveChannelRegistry;
  socketRegistry?: ActiveSocketRegistry;
  accepting?: () => boolean;
  liveChannels?: LiveEventChannelRegistry;
  outboundQueue?: { maximumMessages: number; maximumBytes: number };
  telemetry?: BridgeTelemetry;
}

export async function registerBridgeEventRoutes(app: FastifyInstance, options: BridgeEventRoutesOptions): Promise<void> {
  const registry = options.registry ?? new ActiveChannelRegistry(1);
  const pendingUpgrades = new WeakMap<IncomingMessage, PendingUpgradeIdentity>();
  await app.register(websocket, {
    options: {
      maxPayload: 65_536,
      verifyClient: (info: { req: IncomingMessage }, callback: VerifyClientCallback) => {
        if (options.accepting?.() === false) {
          callback(false, 503, "temporarily_unavailable", { "Cache-Control": "no-store" });
          return;
        }
        const serverId = singleRawHeader(info.req, "x-kov-server-id");
        const authorization = singleRawHeader(info.req, "authorization");
        if (!serverId || !authorization) {
          callback(false, 401, "channel_denied", { "Cache-Control": "no-store" });
          return;
        }
        let aborted = info.req.socket.destroyed;
        let accepted = false;
        let identity: UpgradeIdentity | undefined;
        const releaseBeforeAccept = () => {
          if (accepted) return;
          aborted = true;
          if (identity) {
            pendingUpgrades.delete(info.req);
            identity.lease.close();
            void identity.credentialReservation.release().catch(() => {});
          }
        };
        info.req.once("aborted", releaseBeforeAccept);
        info.req.socket.once("end", releaseBeforeAccept);
        info.req.socket.once("close", releaseBeforeAccept);
        info.req.socket.once("error", releaseBeforeAccept);
        void authorizeChannelUpgrade({
          authorization,
          requestTarget: info.req.url ?? "",
          serverId,
          environment: options.mode,
          credentials: options.credentials,
          registry,
        }).then(async (authorized) => {
          identity = authorized;
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (aborted || info.req.socket.destroyed || options.accepting?.() === false) {
            identity.lease.close();
            await identity.credentialReservation.release();
            callback(false, options.accepting?.() === false ? 503 : 400,
              options.accepting?.() === false ? "temporarily_unavailable" : "upgrade_aborted",
              { "Cache-Control": "no-store" });
            return;
          }
          const pendingIdentity = identity;
          pendingUpgrades.set(info.req, {
            accept: () => {
              accepted = true;
              info.req.off("aborted", releaseBeforeAccept);
              info.req.socket.off("end", releaseBeforeAccept);
              info.req.socket.off("close", releaseBeforeAccept);
              info.req.socket.off("error", releaseBeforeAccept);
              pendingUpgrades.delete(info.req);
              return pendingIdentity;
            },
          });
          callback(true);
        }).catch((error) => {
          info.req.off("aborted", releaseBeforeAccept);
          info.req.socket.off("end", releaseBeforeAccept);
          info.req.socket.off("close", releaseBeforeAccept);
          info.req.socket.off("error", releaseBeforeAccept);
          const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          callback(false, code === "channel_limit_reached" ? 429 : 401,
            code === "channel_limit_reached" ? "channel_limit_reached" : "channel_denied",
            { "Cache-Control": "no-store" });
        });
      },
    },
  });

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
          const continuation = await options.snapshots?.continueRecovery?.({ serverId: server.id, ...request.query });
          if (continuation) {
            if (continuation.snapshot) options.telemetry?.observe("snapshot_total", 1, { outcomeCode: "accepted", environment: options.mode });
            return reply.code(200).send({
              version: 1,
              streamId: request.query.streamId,
              expectedSequence: request.query.expectedSequence,
              ...continuation,
            });
          }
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
          if (code === "replay_gap" && options.snapshots) {
            try {
              const recovery = await options.snapshots.recover({ serverId: server.id, ...request.query });
              options.telemetry?.observe("snapshot_total", 1, { outcomeCode: "accepted", environment: options.mode });
              return reply.code(200).send({
                version: 1,
                streamId: request.query.streamId,
                expectedSequence: request.query.expectedSequence,
                ...recovery,
              });
            } catch { /* Preserve the stable replay_gap boundary. */ }
          }
          if (code === "replay_gap") return reply.code(409).send({ code });
          return reply.code(503).send({ code: "replay_unavailable" });
        }
      },
    );

    routes.post<{ Body: Static<typeof recoveryAcknowledgement> }>(
      "/internal/skymp/v1/events/recovery/ack",
      {
        config: { skyMpAuthenticated: true, skyMpJsonBody: true },
        schema: {
          body: recoveryAcknowledgement,
          response: {
            200: recoveryAcknowledgementResponse,
            401: errorSchema("skymp_auth_failed"),
            403: errorSchema("snapshot_denied"),
            409: errorSchema("snapshot_invalid"),
            426: errorSchema("secure_transport_required"),
            503: Type.Union([errorSchema("snapshot_unavailable"), errorSchema("skymp_auth_failed")]),
          },
        },
      },
      async (request, reply) => {
        if (!secure(request, options.mode)) return reply.code(426).send({ code: "secure_transport_required" });
        const server = request.skyMpServer;
        if (!server) return reply.code(401).send({ code: "skymp_auth_failed" });
        if (!options.snapshots?.acknowledge) return reply.code(503).send({ code: "snapshot_unavailable" });
        try {
          const acknowledgedSequence = await options.snapshots.acknowledge({
            serverId: server.id,
            streamId: request.body.streamId,
            recoveryId: request.body.recoveryId,
            throughSequence: request.body.throughSequence,
            acknowledgedAt: options.clock.now(),
          });
          return reply.code(200).send({ version: 1, streamId: request.body.streamId, acknowledgedSequence });
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          if (code === "snapshot_denied") return reply.code(403).send({ code });
          if (code === "snapshot_invalid" || code === "snapshot_stale") {
            return reply.code(409).send({ code: "snapshot_invalid" });
          }
          return reply.code(503).send({ code: "snapshot_unavailable" });
        }
      },
    );

    routes.get(
      "/internal/skymp/v1/events/socket",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (options.accepting?.() === false) return reply.code(503).send({ code: "temporarily_unavailable" });
          if (!secure(request, options.mode)) return reply.code(426).send({ code: "secure_transport_required" });
          const serverId = singleRawHeader(request.raw, "x-kov-server-id");
          const authorization = singleRawHeader(request.raw, "authorization");
          if (!serverId || !authorization) return reply.code(401).send({ code: "channel_denied" });
        },
      },
      (socket, request) => {
        const identity = pendingUpgrades.get(request.raw)?.accept();
        if (!identity) {
          socket.close(1008, "channel_denied");
          return;
        }
        if (options.accepting?.() === false) {
          identity.lease.close();
          void identity.credentialReservation.release().catch(() => {});
          socket.close(1013, "temporarily_unavailable");
          return;
        }
        const outboundQueue = new BoundedWebSocketQueue({
          socket,
          maximumMessages: options.outboundQueue?.maximumMessages ?? 100,
          maximumBytes: options.outboundQueue?.maximumBytes ?? 1_048_576,
          telemetry: options.telemetry,
          environment: options.mode,
        });
        const session = new EventChannelSession({
          serverId: identity.serverId,
          acknowledgements: options.acknowledgements,
          replay: options.replay,
          quarantine: options.quarantine,
          send: (frame) => outboundQueue.send(frame),
          clock: options.clock,
        });
        let cleaned = false;
        let cleanupPromise: Promise<void> | undefined;
        const latchCleanupDisposition = createCleanupDispositionLatch();
        let untrackSocket: (() => void) | undefined;
        let unregisterLiveChannel: (() => void) | undefined;
        const cleanupBody = async (disposition: "retry" | "shutdown") => {
          if (cleaned) return;
          cleaned = true;
          try {
            await session.close(disposition);
          } finally {
            unregisterLiveChannel?.();
            identity.lease.close();
            untrackSocket?.();
          }
        };
        const operations = new SerializedChannelOperations(async (error) => {
          if (!(error instanceof SlowConsumerError)) socket.close(1011, "temporarily_unavailable");
          await cleanupBody(latchCleanupDisposition("retry"));
        });
        const cleanup = (disposition: "retry" | "shutdown") => {
          const latchedDisposition = latchCleanupDisposition(disposition);
          cleanupPromise ??= operations.enqueueCleanup(async () => await cleanupBody(latchedDisposition));
          return cleanupPromise;
        };
        untrackSocket = options.socketRegistry?.track({
          close: async (code, reason) => {
            try {
              await cleanup("shutdown");
            } finally {
              socket.close(code, reason);
            }
          },
        });
        const close = () => { void cleanup("retry").catch(() => {}); };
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
          void operations.enqueue(async () => {
            await session.receive(message);
          });
        });
        void operations.enqueue(async () => {
          await identity.credentialReservation.commit();
          await session.resume();
          unregisterLiveChannel = options.liveChannels?.register(identity.serverId, {
            deliverClaimed: async (claims) => await operations.enqueueReporting(
              async () => await session.deliverClaimed(claims),
            ),
            close: (code, reason) => socket.close(code, reason),
          });
        });
      },
    );
  });
}
