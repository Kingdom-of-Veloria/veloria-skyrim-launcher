import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BridgeClock } from "../../bridge/types.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const keyVersionPattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const UuidParams = Type.Object({ serverId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const StreamParams = Type.Object({ streamId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const CursorParams = Type.Object({ serverId: Type.String({ pattern: uuidPattern }), streamId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const KeyVersionsBody = Type.Object({
  currentKeyVersion: Type.String({ pattern: keyVersionPattern }),
  nextKeyVersion: Type.Union([Type.String({ pattern: keyVersionPattern }), Type.Null()]),
}, { additionalProperties: false });

export interface OperatorAuditEntry {
  readonly phase: "attempt" | "outcome";
  readonly outcome: "accepted" | "rejected" | "failed";
  readonly operatorId: string | null;
  readonly actionType: string;
  readonly aggregateId: string | null;
  readonly reason: string;
  readonly correlationId: string;
  readonly occurredAt: Date;
}

export interface BridgeOperations {
  authenticate(capability: string): Promise<{ operatorId: string } | null>;
  audit(entry: OperatorAuditEntry): Promise<void>;
  disableServer(input: { serverId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<void>;
  rotateServerKeyMetadata(input: { serverId: string; currentKeyVersion: string; nextKeyVersion: string | null; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<void>;
  inspectQuarantine(input: { streamId: string }): Promise<{ state: "quarantined" | "closed"; deliveryAttempts: number } | null>;
  releaseQuarantine(input: { streamId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<void>;
  inspectCursor(input: { serverId: string; streamId: string }): Promise<{ acknowledgedSequence: string } | null>;
  disconnectChannel(input: { serverId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<boolean>;
}

export interface BridgeOperationsRouteOptions {
  mode: "development" | "test" | "production";
  operations: BridgeOperations;
  clock: BridgeClock;
}

type Context = { operatorId: string; reason: string; correlationId: string; occurredAt: Date };

function authorization(request: FastifyRequest): string | null {
  const value = request.headers.authorization;
  const match = /^BridgeOperator ([A-Za-z0-9_-]{16,512})$/u.exec(value ?? "");
  return match?.[1] ?? null;
}

function reason(request: FastifyRequest): string | null {
  const value = request.headers["x-operator-reason"];
  return typeof value === "string" && /^[\x20-\x7e]{8,256}$/u.test(value) ? value : null;
}

function correlationId(request: FastifyRequest): string | null {
  const value = request.headers["x-correlation-id"];
  return typeof value === "string" && new RegExp(uuidPattern, "u").test(value) ? value : null;
}

function isSecure(request: FastifyRequest, mode: BridgeOperationsRouteOptions["mode"]): boolean {
  if (mode !== "production") return true;
  if ((request.raw.socket as { encrypted?: boolean }).encrypted === true) return true;
  return request.protocol === "https";
}

export async function registerBridgeOperationsRoutes(app: FastifyInstance, options: BridgeOperationsRouteOptions): Promise<void> {
  await app.register(async (routes) => {
    routes.addHook("onSend", async (_request, reply) => { reply.header("Cache-Control", "no-store"); });

    async function authorize(request: FastifyRequest, actionType: string, aggregateId: string | null): Promise<Context> {
      const now = options.clock.now();
      const why = reason(request);
      const correlation = correlationId(request);
      if (!why || !correlation) throw Object.assign(new Error("operator_request_invalid"), { statusCode: 400 });
      if (!isSecure(request, options.mode)) {
        const rejected = { outcome: "rejected" as const, operatorId: null, actionType, aggregateId, reason: why, correlationId: correlation, occurredAt: now };
        await options.operations.audit({ phase: "attempt", ...rejected });
        await options.operations.audit({ phase: "outcome", ...rejected });
        throw Object.assign(new Error("operator_transport_denied"), { statusCode: 403 });
      }
      const capability = authorization(request);
      const operator = capability ? await options.operations.authenticate(capability) : null;
      if (!operator || !/^operator:[A-Za-z0-9._-]{1,119}$/u.test(operator.operatorId)) {
        const rejected = { outcome: "rejected" as const, operatorId: null, actionType, aggregateId, reason: why, correlationId: correlation, occurredAt: now };
        await options.operations.audit({ phase: "attempt", ...rejected });
        await options.operations.audit({ phase: "outcome", ...rejected });
        throw Object.assign(new Error("operator_auth_failed"), { statusCode: 401 });
      }
      await options.operations.audit({ phase: "attempt", outcome: "accepted", operatorId: operator.operatorId, actionType, aggregateId, reason: why, correlationId: correlation, occurredAt: now });
      return { operatorId: operator.operatorId, reason: why, correlationId: correlation, occurredAt: now };
    }

    async function run<T>(request: FastifyRequest, actionType: string, aggregateId: string | null, operation: (context: Context) => Promise<T>): Promise<T> {
      const context = await authorize(request, actionType, aggregateId);
      try {
        const result = await operation(context);
        await options.operations.audit({ phase: "outcome", outcome: "accepted", actionType, aggregateId, ...context });
        return result;
      } catch (error) {
        await options.operations.audit({ phase: "outcome", outcome: "failed", actionType, aggregateId, ...context });
        throw error;
      }
    }

    routes.setErrorHandler((error, _request, reply) => {
      const status = typeof error === "object" && error !== null && "statusCode" in error
        ? (error as { statusCode?: unknown }).statusCode : undefined;
      if (status === 400) return reply.code(400).send({ code: "operator_request_invalid" });
      if (status === 401) return reply.code(401).send({ code: "operator_auth_failed" });
      if (status === 403) return reply.code(403).send({ code: "operator_transport_denied" });
      if (status === 404) return reply.code(404).send({ code: "operator_target_not_found" });
      return reply.code(503).send({ code: "operator_operation_failed" });
    });

    routes.post<{ Params: Static<typeof UuidParams> }>("/servers/:serverId/disable", { schema: { params: UuidParams } }, async (request, reply) => {
      await run(request, "bridge.server.disable.v1", request.params.serverId, async (context) => options.operations.disableServer({ serverId: request.params.serverId, ...context }));
      return reply.code(204).send();
    });
    routes.put<{ Params: Static<typeof UuidParams>; Body: Static<typeof KeyVersionsBody> }>("/servers/:serverId/key-versions", { schema: { params: UuidParams, body: KeyVersionsBody } }, async (request, reply) => {
      await run(request, "bridge.server.key_metadata.rotate.v1", request.params.serverId, async (context) => options.operations.rotateServerKeyMetadata({ serverId: request.params.serverId, ...request.body, ...context }));
      return reply.code(204).send();
    });
    routes.get<{ Params: Static<typeof StreamParams> }>("/quarantine/:streamId", { schema: { params: StreamParams } }, async (request, reply) => {
      const result = await run(request, "bridge.quarantine.inspect.v1", request.params.streamId, async () => {
        const found = await options.operations.inspectQuarantine(request.params);
        if (!found) throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
        return found;
      });
      return result;
    });
    routes.post<{ Params: Static<typeof StreamParams> }>("/quarantine/:streamId/release", { schema: { params: StreamParams } }, async (request, reply) => {
      await run(request, "bridge.quarantine.release.v1", request.params.streamId, async (context) => options.operations.releaseQuarantine({ ...request.params, ...context }));
      return reply.code(204).send();
    });
    routes.get<{ Params: Static<typeof CursorParams> }>("/cursors/:serverId/:streamId", { schema: { params: CursorParams } }, async (request, reply) => {
      const result = await run(request, "bridge.cursor.inspect.v1", request.params.streamId, async () => {
        const found = await options.operations.inspectCursor(request.params);
        if (!found) throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
        return found;
      });
      return result;
    });
    routes.post<{ Params: Static<typeof UuidParams> }>("/channels/:serverId/disconnect", { schema: { params: UuidParams } }, async (request, reply) => {
      await run(request, "bridge.channel.disconnect.v1", request.params.serverId, async (context) => {
        if (!await options.operations.disconnectChannel({ ...request.params, ...context })) {
          throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
        }
      });
      return reply.code(204).send();
    });
  }, { prefix: "/internal/operations/bridge/v1" });
}
