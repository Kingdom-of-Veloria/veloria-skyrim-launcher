import { Type, type Static } from "@sinclair/typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BridgeClock, BridgeRandom } from "../../bridge/types.js";
import type { InProcessBridgeMetrics } from "../../bridge/observability/metrics.js";
import { createSafeBridgeLogRecord } from "../../bridge/observability/safe-log.js";

const uuidPattern = "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const keyVersionPattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
const UuidParams = Type.Object({ serverId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const StreamParams = Type.Object({ streamId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const CursorParams = Type.Object({ serverId: Type.String({ pattern: uuidPattern }), streamId: Type.String({ pattern: uuidPattern }) }, { additionalProperties: false });
const KeyVersionsBody = Type.Object({
  expectedCurrentKeyVersion: Type.String({ pattern: keyVersionPattern }),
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
  rotateServerKeyMetadata(input: { serverId: string; expectedCurrentKeyVersion: string; currentKeyVersion: string; nextKeyVersion: string | null; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<void>;
  inspectQuarantine(input: { streamId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<{ state: "quarantined" | "closed"; deliveryAttempts: number } | null>;
  releaseQuarantine(input: { streamId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<void>;
  inspectCursor(input: { serverId: string; streamId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<{ acknowledgedSequence: string } | null>;
  disconnectChannel(input: { serverId: string; operatorId: string; reason: string; correlationId: string; occurredAt: Date }): Promise<boolean>;
}

export interface BridgeOperationsRouteOptions {
  mode: "development" | "test" | "production";
  operations: BridgeOperations;
  clock: BridgeClock;
  random: BridgeRandom;
  metrics?: InProcessBridgeMetrics;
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
    const contexts = new WeakMap<FastifyRequest, Context & { actionType: string; aggregateId: string | null }>();
    const operationStarted = new WeakSet<FastifyRequest>();
    const actions = new Map<string, string>([
      ["/servers/:serverId/disable", "bridge.server.disable.v1"],
      ["/servers/:serverId/key-versions", "bridge.server.key_metadata.rotate.v1"],
      ["/quarantine/:streamId", "bridge.quarantine.inspect.v1"],
      ["/quarantine/:streamId/release", "bridge.quarantine.release.v1"],
      ["/cursors/:serverId/:streamId", "bridge.cursor.inspect.v1"],
      ["/channels/:serverId/disconnect", "bridge.channel.disconnect.v1"],
    ]);

    function metadata(request: FastifyRequest): { actionType: string; aggregateId: string | null } {
      const routePath = request.routeOptions.url?.replace("/internal/operations/bridge/v1", "") ?? "";
      const actionType = actions.get(routePath) ?? "bridge.cursor.inspect.v1";
      const params = request.params as Record<string, unknown> | null;
      const target = params && (params.streamId ?? params.serverId);
      return { actionType, aggregateId: typeof target === "string" && new RegExp(uuidPattern, "u").test(target) ? target : null };
    }

    function emit(event: "operator_attempt" | "operator_outcome", outcomeCode: "accepted" | "rejected" | "failed", actionType: string, correlation: string): void {
      routes.log.info(createSafeBridgeLogRecord({ event, outcomeCode, actionType, environment: options.mode, correlationId: correlation }));
      options.metrics?.observe("mysql_health", outcomeCode === "failed" ? 0 : 1, { environment: options.mode });
    }

    async function auditRejected(entry: Omit<OperatorAuditEntry, "phase" | "outcome">): Promise<void> {
      await options.operations.audit({ phase: "attempt", outcome: "rejected", ...entry });
      await options.operations.audit({ phase: "outcome", outcome: "rejected", ...entry });
      emit("operator_outcome", "rejected", entry.actionType, entry.correlationId);
    }

    routes.addHook("preValidation", async (request, reply) => {
      const { actionType, aggregateId } = metadata(request);
      const now = options.clock.now();
      const why = reason(request);
      const correlation = correlationId(request);
      const safeReason = why ?? "operator_request_invalid";
      const safeCorrelation = correlation ?? options.random.uuidV7();
      const capability = authorization(request);
      const operator = capability ? await options.operations.authenticate(capability).catch(() => null) : null;
      const validOperator = operator && /^operator:[A-Za-z0-9._-]{1,119}$/u.test(operator.operatorId) ? operator : null;
      const base = { operatorId: validOperator?.operatorId ?? null, actionType, aggregateId, reason: safeReason, correlationId: safeCorrelation, occurredAt: now };
      if (!isSecure(request, options.mode)) {
        await auditRejected(base);
        return reply.code(403).send({ code: "operator_transport_denied" });
      }
      if (!validOperator) {
        await auditRejected(base);
        return reply.code(401).send({ code: "operator_auth_failed" });
      }
      if (!why || !correlation) {
        await auditRejected(base);
        return reply.code(400).send({ code: "operator_request_invalid" });
      }
      await options.operations.audit({ phase: "attempt", outcome: "accepted", ...base, operatorId: validOperator.operatorId });
      contexts.set(request, { operatorId: validOperator.operatorId, reason: why, correlationId: correlation, occurredAt: now, actionType, aggregateId });
      emit("operator_attempt", "accepted", actionType, correlation);
    });

    function context(request: FastifyRequest): Context {
      const value = contexts.get(request);
      if (!value) throw Object.assign(new Error("operator_auth_failed"), { statusCode: 401 });
      operationStarted.add(request);
      return value;
    }

    routes.setErrorHandler(async (error, request, reply) => {
      const authorized = contexts.get(request);
      if (authorized && !operationStarted.has(request)) {
        await options.operations.audit({ phase: "outcome", outcome: "rejected", ...authorized });
        emit("operator_outcome", "rejected", authorized.actionType, authorized.correlationId);
      }
      const status = typeof error === "object" && error !== null && "statusCode" in error
        ? (error as { statusCode?: unknown }).statusCode : undefined;
      if (status === 400) return reply.code(400).send({ code: "operator_request_invalid" });
      if (status === 401) return reply.code(401).send({ code: "operator_auth_failed" });
      if (status === 403) return reply.code(403).send({ code: "operator_transport_denied" });
      const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
      if (status === 404 || code === "operator_target_not_found") return reply.code(404).send({ code: "operator_target_not_found" });
      if (code === "operator_conflict") return reply.code(409).send({ code: "operator_conflict" });
      return reply.code(503).send({ code: "operator_operation_failed" });
    });

    routes.post<{ Params: Static<typeof UuidParams> }>("/servers/:serverId/disable", { schema: { params: UuidParams } }, async (request, reply) => {
      await options.operations.disableServer({ serverId: request.params.serverId, ...context(request) });
      return reply.code(204).send();
    });
    routes.put<{ Params: Static<typeof UuidParams>; Body: Static<typeof KeyVersionsBody> }>("/servers/:serverId/key-versions", { schema: { params: UuidParams, body: KeyVersionsBody } }, async (request, reply) => {
      await options.operations.rotateServerKeyMetadata({ serverId: request.params.serverId, ...request.body, ...context(request) });
      return reply.code(204).send();
    });
    routes.get<{ Params: Static<typeof StreamParams> }>("/quarantine/:streamId", { schema: { params: StreamParams } }, async (request, reply) => {
      const result = await options.operations.inspectQuarantine({ ...request.params, ...context(request) });
      if (!result) throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
      return result;
    });
    routes.post<{ Params: Static<typeof StreamParams> }>("/quarantine/:streamId/release", { schema: { params: StreamParams } }, async (request, reply) => {
      await options.operations.releaseQuarantine({ ...request.params, ...context(request) });
      options.metrics?.observe("quarantine_total", 1, { outcomeCode: "accepted", environment: options.mode });
      return reply.code(204).send();
    });
    routes.get<{ Params: Static<typeof CursorParams> }>("/cursors/:serverId/:streamId", { schema: { params: CursorParams } }, async (request, reply) => {
      const result = await options.operations.inspectCursor({ ...request.params, ...context(request) });
      if (!result) throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
      return result;
    });
    routes.post<{ Params: Static<typeof UuidParams> }>("/channels/:serverId/disconnect", { schema: { params: UuidParams } }, async (request, reply) => {
      if (!await options.operations.disconnectChannel({ ...request.params, ...context(request) })) {
        throw Object.assign(new Error("operator_target_not_found"), { statusCode: 404 });
      }
      return reply.code(204).send();
    });
  }, { prefix: "/internal/operations/bridge/v1" });
}
