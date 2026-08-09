import { Value } from "@sinclair/typebox/value";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { SkyMpActionService } from "../../src/bridge/actions/execute-action.js";
import type { SkyMpServerMetadata } from "../../src/bridge/security/hmac.js";
import { ActionEnvelopeV1Schema } from "../../src/bridge/protocol/action-envelope.js";
import { ActionResultV1Schema, BridgeObservationActionResultV1Schema, stableJsonBytes } from "../../src/bridge/protocol/action-result.js";

const validEnvelope = {
  contractVersion: 1,
  actionVersion: 1,
  bindingId: "01989c50-0000-7000-8000-000000000001",
  idempotencyKey: "01989c50-0000-7000-8000-000000000002",
  correlationId: "01989c50-0000-4000-8000-000000000003",
  actionType: "bridge.observation.v1",
  targets: [{ type: "actor", reference: "actor:river-01" }],
  observation: {
    actorReference: "actor:river-01",
    worldInstance: "world:synthetic-one",
    observedAt: "2026-08-04T12:00:00.000Z",
  },
  intent: { observationKind: "presence" },
} as const;

describe("SkyMP action v1 contract", () => {
  it("accepts only the exact versioned observation envelope and a UUIDv7 idempotency key", () => {
    expect(Value.Check(ActionEnvelopeV1Schema, validEnvelope)).toBe(true);
    expect(Value.Check(ActionEnvelopeV1Schema, {
      ...validEnvelope,
      idempotencyKey: "01989c50-0000-4000-8000-000000000002",
    })).toBe(false);
  });

  it.each(["accountId", "characterId", "price", "balance", "reward", "permissions"])(
    "rejects forbidden authority field %s at every nested trust boundary",
    (field) => {
      expect(Value.Check(ActionEnvelopeV1Schema, { ...validEnvelope, [field]: "forbidden" })).toBe(false);
      expect(Value.Check(ActionEnvelopeV1Schema, {
        ...validEnvelope,
        observation: { ...validEnvelope.observation, [field]: "forbidden" },
      })).toBe(false);
      expect(Value.Check(ActionEnvelopeV1Schema, {
        ...validEnvelope,
        intent: { ...validEnvelope.intent, [field]: "forbidden" },
      })).toBe(false);
    },
  );

  it("rejects unknown fields, unsafe references, unsupported actions, and oversized target sets", () => {
    expect(Value.Check(ActionEnvelopeV1Schema, { ...validEnvelope, unknown: true })).toBe(false);
    expect(Value.Check(ActionEnvelopeV1Schema, {
      ...validEnvelope,
      targets: [{ type: "actor", reference: "actor\nunsafe" }],
    })).toBe(false);
    expect(Value.Check(ActionEnvelopeV1Schema, { ...validEnvelope, actionType: "inventory.credit.v1" })).toBe(false);
    expect(Value.Check(ActionEnvelopeV1Schema, {
      ...validEnvelope,
      targets: Array.from({ length: 9 }, () => validEnvelope.targets[0]),
    })).toBe(false);
  });

  it("serializes stored action results canonically and byte-stably", () => {
    const first = stableJsonBytes({ z: 2, version: 1, nested: { b: true, a: "one" }, a: 1 });
    const replay = stableJsonBytes({ a: 1, nested: { a: "one", b: true }, version: 1, z: 2 });
    expect(first.equals(replay)).toBe(true);
    expect(first.toString("utf8")).toBe('{"a":1,"nested":{"a":"one","b":true},"version":1,"z":2}');
    expect(Value.Check(BridgeObservationActionResultV1Schema, {
      version: 1, code: "accepted", actionType: "bridge.observation.v1", actionVersion: 1,
      correlationId: validEnvelope.correlationId, result: { observed: true, aggregateVersion: "1" },
    })).toBe(true);
    expect(Value.Check(BridgeObservationActionResultV1Schema, {
      version: 1, code: "accepted", actionType: "bridge.observation.v1", actionVersion: 1,
      correlationId: validEnvelope.correlationId,
      result: { observed: true, aggregateVersion: "1", unexpected: true },
    })).toBe(false);
    expect(Value.Check(BridgeObservationActionResultV1Schema, { version: 1 })).toBe(false);
    expect(Value.Check(ActionResultV1Schema, {
      version: 1, code: "accepted", actionType: "economy.transfer.v1", actionVersion: 1,
      correlationId: validEnvelope.correlationId, result: {},
    })).toBe(false);
  });

  it("authenticates exact bytes before schema semantics and returns no-store bytes without cookies", async () => {
    const now = new Date("2026-08-04T12:00:00.000Z");
    const serverId = "01989c50-0000-7000-8000-000000000010";
    const secret = Buffer.alloc(32, 0x51);
    const metadata: SkyMpServerMetadata = {
      id: serverId, environment: "test", status: "active", publicName: "Synthetic",
      currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["actions"],
    };
    let calls = 0;
    let resultBytes = stableJsonBytes({
      version: 1, code: "accepted", actionType: "bridge.observation.v1", actionVersion: 1,
      correlationId: validEnvelope.correlationId, result: { observed: true, aggregateVersion: "1" },
    });
    const service: SkyMpActionService = {
      async execute() { calls += 1; return { body: resultBytes, replayed: false }; },
    };
    const app = await buildApp({
      mode: "test",
      dependencies: { clock: { now: () => now } },
      skyMpAuthentication: {
        serverKeys: { async getServerKeys(id) { return id === serverId ? { serverId, current: { version: "v1", secret } } : null; } },
        servers: { async findServerById(id) { return id === serverId ? metadata : null; } },
      },
      skyMpActions: service,
    });
    const url = "/internal/skymp/v1/actions";
    const sign = (body: Buffer, nonce: string) => {
      const canonical = [
        "KOV-HMAC-V1", "POST", url, createHash("sha256").update(body).digest("hex"),
        String(Math.floor(now.getTime() / 1_000)), nonce, serverId, "v1",
      ].join("\n");
      return {
        "content-type": "application/json", "x-kov-server-id": serverId,
        "x-kov-key-version": "v1", "x-kov-timestamp": String(Math.floor(now.getTime() / 1_000)),
        "x-kov-nonce": nonce,
        "x-kov-signature": createHmac("sha256", secret).update(canonical).digest("base64url"),
      };
    };
    const requestBody = Buffer.from(JSON.stringify(validEnvelope));
    const success = await app.inject({ method: "POST", url, headers: sign(requestBody, "task5-action-success-nonce-0001"), payload: requestBody });
    expect(success.statusCode).toBe(200);
    expect(Buffer.from(success.rawPayload).equals(resultBytes)).toBe(true);
    expect(success.headers["cache-control"]).toBe("no-store");
    expect(success.headers["set-cookie"]).toBeUndefined();

    resultBytes = stableJsonBytes({
      version: 1, code: "accepted", actionType: "bridge.observation.v1", actionVersion: 1,
      correlationId: validEnvelope.correlationId,
      result: { observed: true, aggregateVersion: "1", unexpected: true },
    });
    const invalidServiceResult = await app.inject({
      method: "POST", url,
      headers: sign(requestBody, "task5-invalid-service-result-0001"), payload: requestBody,
    });
    expect(invalidServiceResult.statusCode).toBe(503);
    expect(invalidServiceResult.json()).toEqual({ code: "temporarily_unavailable" });

    const malformed = Buffer.from(JSON.stringify({ ...validEnvelope, accountId: validEnvelope.bindingId }));
    const badSignature = await app.inject({
      method: "POST", url,
      headers: { ...sign(malformed, "task5-auth-before-schema-0001"), "x-kov-signature": Buffer.alloc(32, 0x7f).toString("base64url") },
      payload: malformed,
    });
    expect(badSignature.statusCode).toBe(401);
    expect(badSignature.json()).toEqual({ code: "skymp_auth_failed" });
    expect(calls).toBe(2);
    await app.close();
  });
});
