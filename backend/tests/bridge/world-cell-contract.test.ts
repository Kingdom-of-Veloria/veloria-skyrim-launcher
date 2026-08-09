import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

const ids = {
  idempotency: "019b1000-0000-7000-8000-000000000001",
  correlation: "019b1000-0000-7000-8000-000000000002",
  cell: "019b1000-0000-7000-8000-000000000003",
  lease: "019b1000-0000-7000-8000-000000000004",
  objectOne: "019b1000-0000-7000-8000-000000000005",
  objectTwo: "019b1000-0000-7000-8000-000000000006",
  zone: "019b1000-0000-7000-8000-000000000007",
} as const;

async function contract(): Promise<Record<string, any>> {
  const modulePath = new URL("../../src/bridge/world-cells/world-cell-contract.js", import.meta.url).href;
  return await import(/* @vite-ignore */ modulePath) as Record<string, any>;
}

const acquire = {
  contractVersion: 1,
  commandVersion: 1,
  commandType: "world-cell.acquire-lease.v1",
  idempotencyKey: ids.idempotency,
  correlationId: ids.correlation,
  intent: { zoneKey: "whiterun", cellKey: "market-square" },
} as const;

const renew = {
  ...acquire,
  commandType: "world-cell.renew-lease.v1",
  intent: { cellId: ids.cell, leaseId: ids.lease, fencingToken: "1" },
} as const;

const mutate = {
  ...acquire,
  commandType: "world-cell.mutate-object-state.v1",
  intent: {
    cellId: ids.cell, leaseId: ids.lease, fencingToken: "1", objectDefinitionId: ids.objectOne,
    expectedObjectVersion: "1", targetStateKey: "open",
  },
} as const;

function acceptedAcquire(objects: readonly Record<string, unknown>[] = [
  { objectDefinitionId: ids.objectOne, objectKey: "gate-a", definitionVersion: "1", stateKey: "closed", objectVersion: "2" },
]) {
  return {
    version: 1, outcome: "accepted", commandType: "world-cell.acquire-lease.v1",
    cellId: ids.cell, leaseId: ids.lease, fencingToken: "1", leaseExpiresAt: "2026-08-09T00:00:30.000Z",
    snapshot: {
      zoneId: ids.zone, zoneKey: "whiterun", zoneDefinitionVersion: "2",
      cellId: ids.cell, cellKey: "market-square", cellDefinitionVersion: "3", cellRevision: "4", objects,
    },
  };
}

describe("authoritative world-cell contracts", () => {
  it("accepts only the three exact server command envelopes", async () => {
    const api = await contract();
    for (const valid of [acquire, renew, mutate]) {
      expect(Value.Check(api.WorldCellCommandV1Schema, valid)).toBe(true);
      expect(api.isWorldCellCommandV1(valid)).toBe(true);
    }
    for (const invalid of [
      { ...acquire, contractVersion: 2 }, { ...acquire, commandVersion: 2 }, { ...acquire, commandType: "unknown" },
      { ...acquire, serverId: ids.cell }, { ...acquire, playerId: ids.cell }, { ...acquire, characterId: ids.cell },
      { ...acquire, bindingId: ids.cell }, { ...acquire, actorReference: "actor:1" },
      { ...acquire, intent: { ...acquire.intent, x: 1, y: 2, z: 3 } },
      { ...acquire, intent: { ...acquire.intent, leaseDurationSeconds: 30 } },
      { ...acquire, intent: { ...acquire.intent, leaseExpiresAt: "2026-08-09T00:00:30.000Z" } },
      { ...mutate, intent: { ...mutate.intent, state: { open: true } } },
      { ...mutate, intent: { ...mutate.intent, createObject: true } },
      { ...mutate, intent: { ...mutate.intent, deleteObject: true } },
      { ...mutate, intent: { ...mutate.intent, relocateWorldDropId: ids.objectTwo } },
      { ...renew, intent: { ...renew.intent, leaseId: "019b1000-0000-4000-8000-000000000004" } },
      { ...acquire, intent: { ...acquire.intent, zoneKey: "bad key" } },
    ]) expect(api.isWorldCellCommandV1(invalid)).toBe(false);
  });

  it("rejects non-canonical unsigned BIGINT strings across commands and responses", async () => {
    const api = await contract();
    for (const invalid of ["", "01", "+1", "-1", "1.0", "1e3", " 1", "18446744073709551616"]) {
      expect(api.isWorldCellCommandV1({ ...renew, intent: { ...renew.intent, fencingToken: invalid } })).toBe(false);
      expect(api.isWorldCellCommandV1({ ...mutate, intent: { ...mutate.intent, expectedObjectVersion: invalid } })).toBe(false);
      expect(() => api.parseUnsignedDecimal(invalid)).toThrow("request_invalid");
    }
    expect(api.parseUnsignedDecimal("18446744073709551615")).toBe(18_446_744_073_709_551_615n);
  });

  it("canonicalizes exact accepted responses with stable keys and binary object order", async () => {
    const api = await contract();
    const objects = [
      { objectDefinitionId: ids.objectTwo, objectKey: "gate-b", definitionVersion: "1", stateKey: "open", objectVersion: "3" },
      { objectDefinitionId: ids.objectOne, objectKey: "gate-a", definitionVersion: "1", stateKey: "closed", objectVersion: "2" },
    ];
    const body = api.canonicalWorldCellResponseBytes(acceptedAcquire(objects));
    const parsed = api.parseStoredWorldCellResponse(body);
    expect(parsed.snapshot.objects.map((object: { objectDefinitionId: string }) => object.objectDefinitionId)).toEqual([ids.objectOne, ids.objectTwo]);
    expect(api.canonicalWorldCellResponseBytes(parsed)).toEqual(body);
    expect(api.worldCellResponseStatus(parsed)).toBe(200);
  });

  it("fails closed on oversized snapshots and corrupt stored response bytes", async () => {
    const api = await contract();
    const object = { objectDefinitionId: ids.objectOne, objectKey: "gate", definitionVersion: "1", stateKey: "closed", objectVersion: "1" };
    expect(() => api.canonicalWorldCellResponseBytes(acceptedAcquire(Array.from({ length: 2_049 }, () => object)))).toThrow("world_state_limit_exceeded");
    expect(() => api.parseStoredWorldCellResponse(Buffer.from([0xff]))).toThrow("temporarily_unavailable");
    expect(() => api.parseStoredWorldCellResponse(Buffer.from("{bad", "utf8"))).toThrow("temporarily_unavailable");
    expect(() => api.parseStoredWorldCellResponse(Buffer.from('{}', "utf8"))).toThrow("temporarily_unavailable");
    expect(() => api.parseStoredWorldCellResponse(Buffer.alloc(524_289, 0x20))).toThrow("temporarily_unavailable");
  });

  it("uses exact renew, mutation, and durable rejection response schemas", async () => {
    const api = await contract();
    const renewResponse = { version: 1, outcome: "accepted", commandType: renew.commandType, cellId: ids.cell, leaseId: ids.lease, fencingToken: "1", leaseExpiresAt: "2026-08-09T00:01:00.000Z" };
    const mutationResponse = { version: 1, outcome: "accepted", commandType: mutate.commandType, changeId: ids.objectTwo, cellRevision: "5", objectDefinitionId: ids.objectOne, targetStateKey: "open", objectVersion: "2" };
    const rejected = { version: 1, outcome: "rejected", commandType: acquire.commandType, code: "cell_lease_held", correlationId: ids.correlation, retryAfterMilliseconds: 900 };
    for (const response of [renewResponse, mutationResponse, rejected]) {
      const body = api.canonicalWorldCellResponseBytes(response);
      expect(api.parseStoredWorldCellResponse(body)).toEqual(response);
    }
    expect(api.worldCellResponseStatus(rejected)).toBe(409);
    expect(() => api.canonicalWorldCellResponseBytes({ ...mutationResponse, serverId: ids.cell })).toThrow("request_invalid");
    expect(() => api.canonicalWorldCellResponseBytes({ ...rejected, holderServerId: ids.cell })).toThrow("request_invalid");
  });
});
