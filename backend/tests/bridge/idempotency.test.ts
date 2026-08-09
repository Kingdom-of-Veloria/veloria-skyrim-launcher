import { Type } from "@sinclair/typebox";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { SkyMpActionService } from "../../src/bridge/actions/execute-action.js";
import { ActionRegistry } from "../../src/bridge/actions/action-registry.js";
import { createNoopObservationRegistration } from "../../src/bridge/actions/noop-observation.js";
import { stableJsonBytes } from "../../src/bridge/protocol/action-result.js";
import { createActionRequest } from "../../src/bridge/repositories/actions.js";
import { BridgeRepositoryError } from "../../src/bridge/repositories/boundary.js";
import { registerSkyMpActionRoutes } from "../../src/routes/internal/skymp-actions.js";

describe("SkyMP action registry", () => {
  it("owns the observation handler version, risk, rate limit, and intent bound", () => {
    const registration = createNoopObservationRegistration({} as never);
    const registry = new ActionRegistry([registration]);
    expect(registry.resolve("bridge.observation.v1", 1)).toMatchObject({
      type: "bridge.observation.v1",
      version: 1,
      risk: "low",
      rateLimit: { limit: 20, windowSeconds: 60 },
      maximumIntentBytes: 256,
    });
    expect(() => registry.resolve("currency.credit.v1", 1)).toThrow("invalid_action");
    expect(() => new ActionRegistry([registration, registration])).toThrow("action_registry_invalid");
  });

  it("owns a closed result schema and semantic uint64 validator", () => {
    const registration = createNoopObservationRegistration({} as never);
    const registry = new ActionRegistry([registration]);
    expect(() => registry.validateResult(registration, { observed: true, aggregateVersion: "1" })).not.toThrow();
    for (const invalid of [
      { aggregateVersion: "1" },
      { observed: true, aggregateVersion: "1", unexpected: true },
      { observed: true, aggregateVersion: Number.MAX_SAFE_INTEGER + 1 },
      { observed: true, aggregateVersion: "0" },
      { observed: true, aggregateVersion: "18446744073709551616" },
    ]) {
      expect(() => registry.validateResult(registration, invalid)).toThrow("action_result_invalid");
    }
  });

  it("rejects a registry entry whose result schema is open", () => {
    const registration = createNoopObservationRegistration({} as never);
    expect(() => new ActionRegistry([{
      ...registration,
      resultSchema: Type.Object({ observed: Type.Literal(true) }),
    }])).toThrow("action_registry_invalid");
  });

  it("classifies only the named server-idempotency unique constraint as a recoverable race", async () => {
    const connection = {
      async execute() {
        const error = new Error("Duplicate entry for key 'uq_action_requests_server_idempotency'") as Error & { code: string; sqlMessage: string };
        error.code = "ER_DUP_ENTRY";
        error.sqlMessage = "Duplicate entry for key 'uq_action_requests_server_idempotency'";
        throw error;
      },
    };
    await expect(createActionRequest(connection as never, {
      id: "01989c50-0000-7000-8000-000000000090",
      serverId: "01989c50-0000-7000-8000-000000000091",
      characterId: "01989c50-0000-7000-8000-000000000092",
      idempotencyKey: "01989c50-0000-7000-8000-000000000093",
      requestDigest: "a".repeat(64), actionType: "bridge.observation.v1", actionVersion: 1,
      state: "received", responseCode: null, responsePayload: null, amountMinor: null,
      correlationId: "01989c50-0000-4000-8000-000000000094",
      createdAt: new Date("2026-08-04T12:00:00.000Z"), updatedAt: new Date("2026-08-04T12:00:00.000Z"),
    })).rejects.toSatisfy((error: unknown) => error instanceof BridgeRepositoryError && error.constraint === "action_idempotency");
  });
});

describe("durable action response transport", () => {
  it("returns a canonical durable rejection with its frozen status and no-store", async () => {
    const correlationId = "019b1000-0000-7000-8000-000000000001";
    const body = stableJsonBytes({
      version: 1,
      code: "insufficient_funds",
      actionType: "economy.transfer.v1",
      actionVersion: 1,
      correlationId,
      result: { amountMinor: "100" },
    });
    const service: SkyMpActionService = {
      async execute() { return { body, replayed: false, statusCode: 409 }; },
    };
    const app = Fastify();
    app.addHook("preHandler", async (request) => {
      request.skyMpServer = Object.freeze({
        id: "019b1000-0000-7000-8000-000000000002",
        environment: "test",
        publicName: "Synthetic",
        capabilities: ["actions", "economy.transfer"],
        keyVersion: "v1",
      }) as never;
    });
    await registerSkyMpActionRoutes(app, service);

    const response = await app.inject({
      method: "POST",
      url: "/internal/skymp/v1/actions",
      headers: { "content-type": "application/json" },
      payload: {
        contractVersion: 1,
        actionVersion: 1,
        bindingId: "019b1000-0000-7000-8000-000000000003",
        idempotencyKey: "019b1000-0000-7000-8000-000000000004",
        correlationId,
        actionType: "economy.transfer.v1",
        targets: [{ type: "actor", reference: "actor:target" }],
        observation: {
          actorReference: "actor:source",
          worldInstance: "world:test",
          observedAt: "2026-08-05T12:00:00.000Z",
        },
        intent: { amountMinor: "100" },
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.rawPayload.equals(body)).toBe(true);
    expect(response.headers["cache-control"]).toBe("no-store");
    await app.close();
  });
});
