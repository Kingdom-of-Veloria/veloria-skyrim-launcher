import { describe, expect, it } from "vitest";
import { ActionRegistry } from "../../src/bridge/actions/action-registry.js";
import { createNoopObservationRegistration } from "../../src/bridge/actions/noop-observation.js";
import { createActionRequest } from "../../src/bridge/repositories/actions.js";
import { BridgeRepositoryError } from "../../src/bridge/repositories/boundary.js";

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
