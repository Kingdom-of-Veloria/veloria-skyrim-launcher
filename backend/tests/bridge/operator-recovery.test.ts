import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { registerBridgeOperationsRoutes, type BridgeOperations } from "../../src/routes/internal/bridge-operations.js";

const correlationId = "01989c50-0000-7000-8000-000000000104";
const serverId = "01989c50-0000-7000-8000-000000000105";
const streamId = "01989c50-0000-7000-8000-000000000106";

function operations(): BridgeOperations & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    authenticate: async (capability) => capability === "operator-capability-32-bytes-long" ? { operatorId: "operator:one" } : null,
    audit: async (entry) => { calls.push(`audit:${entry.phase}:${entry.outcome}:${entry.reason}:${entry.correlationId}`); },
    disableServer: async (input) => { calls.push("disable"); await callsOutcome(input, "bridge.server.disable.v1"); },
    rotateServerKeyMetadata: async (input) => { calls.push("rotate"); await callsOutcome(input, "bridge.server.key_metadata.rotate.v1"); },
    inspectQuarantine: async (input) => { await callsOutcome(input, "bridge.quarantine.inspect.v1"); return { state: "quarantined", deliveryAttempts: 5 }; },
    releaseQuarantine: async (input) => { calls.push("release"); await callsOutcome(input, "bridge.quarantine.release.v1"); },
    inspectCursor: async (input) => { await callsOutcome(input, "bridge.cursor.inspect.v1"); return { acknowledgedSequence: "12" }; },
    disconnectChannel: async (input) => { calls.push("disconnect"); await callsOutcome(input, "bridge.channel.disconnect.v1"); return true; },
  };
  async function callsOutcome(input: { reason: string; correlationId: string; operatorId: string }, actionType: string) {
    calls.push(`audit:outcome:accepted:${input.reason}:${input.correlationId}:${actionType}`);
  }
}

async function appFor(service: BridgeOperations, mode: "test" | "production" = "test") {
  const app = Fastify();
  let sequence = 200;
  await registerBridgeOperationsRoutes(app, { mode, operations: service,
    clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
    random: { bytes: (length) => new Uint8Array(length), uuidV7: () => `01989c50-0000-7000-8000-${String(sequence++).padStart(12, "0")}` },
  });
  await app.ready();
  return app;
}

const headers = {
  authorization: "BridgeOperator operator-capability-32-bytes-long",
  "x-operator-reason": "approved maintenance window",
  "x-correlation-id": correlationId,
};

describe("private bridge operator recovery", () => {
  it("uses separate operator authentication, fails closed, and audits rejected attempts", async () => {
    const service = operations();
    const app = await appFor(service);
    const response = await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/servers/${serverId}/disable`, headers: { ...headers, authorization: "BridgeOperator wrong" } });
    expect(response.statusCode).toBe(401);
    expect(service.calls).toEqual([
      expect.stringContaining("audit:attempt:rejected"),
      expect.stringContaining("audit:outcome:rejected"),
    ]);
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });

  it("requires reason and correlation ID and audits attempt and accepted outcome", async () => {
    const service = operations();
    const app = await appFor(service);
    const response = await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/servers/${serverId}/disable`, headers });
    expect(response.statusCode).toBe(204);
    expect(service.calls).toEqual([
      expect.stringContaining("audit:attempt:accepted:approved maintenance window"),
      "disable",
      expect.stringContaining("audit:outcome:accepted:approved maintenance window"),
    ]);
    const missingReason = await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/servers/${serverId}/disable`, headers: { authorization: headers.authorization, "x-correlation-id": correlationId } });
    expect(missingReason.statusCode).toBe(400);
    expect(service.calls.slice(-2)).toEqual([
      expect.stringContaining("audit:attempt:rejected:operator_request_invalid"),
      expect.stringContaining("audit:outcome:rejected:operator_request_invalid"),
    ]);
    await app.close();
  });

  it("audits Fastify schema rejection with a generated safe correlation ID", async () => {
    const service = operations();
    const app = await appFor(service);
    const response = await app.inject({ method: "PUT", url: `/internal/operations/bridge/v1/servers/${serverId}/key-versions`, headers,
      payload: { currentKeyVersion: "bad version", nextKeyVersion: "v3" } });
    expect(response.statusCode).toBe(400);
    expect(service.calls).toEqual([
      expect.stringContaining("audit:attempt:accepted"),
      expect.stringContaining("audit:outcome:rejected"),
    ]);
    await app.close();
  });

  it("covers key metadata rotation, quarantine inspection/release, cursor inspection, and forced disconnect", async () => {
    const service = operations();
    const app = await appFor(service);
    expect((await app.inject({ method: "PUT", url: `/internal/operations/bridge/v1/servers/${serverId}/key-versions`, headers, payload: { expectedCurrentKeyVersion: "v1", currentKeyVersion: "v2", nextKeyVersion: "v3" } })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/internal/operations/bridge/v1/quarantine/${streamId}`, headers })).json()).toEqual({ state: "quarantined", deliveryAttempts: 5 });
    expect((await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/quarantine/${streamId}/release`, headers })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/internal/operations/bridge/v1/cursors/${serverId}/${streamId}`, headers })).json()).toEqual({ acknowledgedSequence: "12" });
    expect((await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/channels/${serverId}/disconnect`, headers })).statusCode).toBe(204);
    expect(service.calls).toEqual(expect.arrayContaining(["rotate", "release", "disconnect"]));
    await app.close();
  });

  it("requires trusted HTTPS proxy attestation in production", async () => {
    const service = operations();
    let authenticationCalls = 0;
    service.authenticate = async () => { authenticationCalls += 1; return { operatorId: "operator:one" }; };
    const app = await appFor(service, "production");
    const response = await app.inject({ method: "POST", url: `/internal/operations/bridge/v1/servers/${serverId}/disable`, headers: { ...headers, "x-forwarded-proto": "https" }, remoteAddress: "203.0.113.8" });
    expect(response.statusCode).toBe(403);
    expect(authenticationCalls).toBe(0);
    await app.close();
  });

  it("documents a two-person production recovery procedure", async () => {
    const runbook = await readFile(new URL("../../docs/skymp-bridge-operator-recovery.md", import.meta.url), "utf8");
    expect(runbook).toMatch(/two-person/i);
    expect(runbook).toMatch(/approver/i);
    expect(runbook).toMatch(/correlation ID/i);
  });
});
