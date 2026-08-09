import { describe, expect, it } from "vitest";
import { canonicalWorldCellResponseBytes } from "../../src/bridge/world-cells/world-cell-contract.js";
import { WorldCellClient } from "../../src/reference-skymp-adapter/world-cell-client.js";
import { ReferenceHttpSigner, type ReferenceHttpRequest } from "../../src/reference-skymp-adapter/http-signer.js";

const ids = Array.from({ length: 10 }, (_value, index) => `019b5000-0000-7000-8000-${(index + 1).toString().padStart(12, "0")}`);
const secret = Buffer.alloc(32, 0x51);

function harness(responses: Array<{ statusCode: number; body: Uint8Array } | Error>) {
  let uuidIndex = 0; let nonceIndex = 0;
  const requests: ReferenceHttpRequest[] = [];
  const applied: unknown[] = [];
  const signer = new ReferenceHttpSigner({ serverId: ids[0]!, keyVersion: "v1", secret,
    clock: { now: () => new Date("2026-08-09T00:00:00.000Z") }, random: { nonce: () => `adapter-nonce-${String(++nonceIndex).padStart(16, "0")}` } });
  const client = new WorldCellClient({
    signer, random: { uuidV7: () => ids[++uuidIndex]! },
    transport: async (request) => { requests.push(request); const response = responses.shift(); if (response instanceof Error) throw response; if (!response) throw new Error("missing_response"); return response; },
    applySnapshot: async (snapshot) => { applied.push(snapshot); },
    applyObjectState: async (mutation) => { applied.push(mutation); },
  });
  return { client, requests, applied };
}

describe("server-scoped world-cell reference adapter", () => {
  it("creates UUIDv7 commands with no player identity and retries identical bytes under fresh authentication", async () => {
    const accepted = canonicalWorldCellResponseBytes({ version: 1, outcome: "accepted", commandType: "world-cell.acquire-lease.v1", cellId: ids[3], leaseId: ids[4], fencingToken: "1", leaseExpiresAt: "2026-08-09T00:00:30.000Z", snapshot: { zoneId: ids[5], zoneKey: "zone", zoneDefinitionVersion: "1", cellId: ids[3], cellKey: "cell", cellDefinitionVersion: "1", cellRevision: "0", objects: [] } });
    const { client, requests, applied } = harness([new Error("response_lost"), { statusCode: 200, body: accepted }]);
    const response = await client.acquireLease({ zoneKey: "zone", cellKey: "cell" });
    expect(response).toMatchObject({ outcome: "accepted", leaseId: ids[4] });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toEqual(requests[1]!.body);
    expect(requests[0]!.headers["x-kov-nonce"]).not.toBe(requests[1]!.headers["x-kov-nonce"]);
    const command = JSON.parse(requests[0]!.body.toString("utf8"));
    expect(command.idempotencyKey).toMatch(/-7/u);
    expect(command).not.toHaveProperty("playerId");
    expect(command).not.toHaveProperty("characterId");
    expect(command).not.toHaveProperty("bindingId");
    expect(applied).toEqual([expect.objectContaining({ cellId: ids[3] })]);
  });

  it("never applies speculative state on rejected or transport-failed mutations", async () => {
    const rejected = canonicalWorldCellResponseBytes({ version: 1, outcome: "rejected", commandType: "world-cell.mutate-object-state.v1", code: "object_version_conflict", correlationId: ids[2] });
    const first = harness([{ statusCode: 409, body: rejected }]);
    await expect(first.client.mutateObjectState({ cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "1", objectDefinitionId: ids[5]!, expectedObjectVersion: "1", targetStateKey: "open" })).resolves.toMatchObject({ outcome: "rejected" });
    expect(first.applied).toEqual([]);
    const second = harness([new Error("offline"), new Error("offline")]);
    await expect(second.client.mutateObjectState({ cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "1", objectDefinitionId: ids[5]!, expectedObjectVersion: "1", targetStateKey: "open" })).rejects.toThrow("world_cell_transport_failed");
    expect(second.applied).toEqual([]);
  });

  it.each([
    ["outer and snapshot cell IDs", { outerCellId: ids[3]!, snapshotCellId: ids[6]!, zoneKey: "zone", cellKey: "cell" }],
    ["submitted zone key", { outerCellId: ids[3]!, snapshotCellId: ids[3]!, zoneKey: "other-zone", cellKey: "cell" }],
    ["submitted cell key", { outerCellId: ids[3]!, snapshotCellId: ids[3]!, zoneKey: "zone", cellKey: "other-cell" }],
  ])("rejects an accepted acquisition that is not bound to the %s", async (_label, values) => {
    const body = canonicalWorldCellResponseBytes({
      version: 1, outcome: "accepted", commandType: "world-cell.acquire-lease.v1",
      cellId: values.outerCellId, leaseId: ids[4], fencingToken: "1", leaseExpiresAt: "2026-08-09T00:00:30.000Z",
      snapshot: { zoneId: ids[5], zoneKey: values.zoneKey, zoneDefinitionVersion: "1", cellId: values.snapshotCellId,
        cellKey: values.cellKey, cellDefinitionVersion: "1", cellRevision: "0", objects: [] },
    });
    const { client, applied } = harness([{ statusCode: 200, body }]);
    await expect(client.acquireLease({ zoneKey: "zone", cellKey: "cell" })).rejects.toThrow("world_cell_response_invalid");
    expect(applied).toEqual([]);
  });

  it.each([
    ["cell", { cellId: ids[6]!, leaseId: ids[4]!, fencingToken: "1" }],
    ["lease", { cellId: ids[3]!, leaseId: ids[6]!, fencingToken: "1" }],
    ["fence", { cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "2" }],
  ])("rejects an accepted renewal that is not bound to the submitted %s", async (_label, values) => {
    const body = canonicalWorldCellResponseBytes({
      version: 1, outcome: "accepted", commandType: "world-cell.renew-lease.v1",
      cellId: values.cellId, leaseId: values.leaseId, fencingToken: values.fencingToken,
      leaseExpiresAt: "2026-08-09T00:00:30.000Z",
    });
    const { client, applied } = harness([{ statusCode: 200, body }]);
    await expect(client.renewLease({ cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "1" })).rejects.toThrow("world_cell_response_invalid");
    expect(applied).toEqual([]);
  });

  it.each([
    ["object", { objectDefinitionId: ids[6]!, targetStateKey: "open" }],
    ["target state", { objectDefinitionId: ids[5]!, targetStateKey: "closed" }],
  ])("rejects an accepted mutation that is not bound to the submitted %s", async (_label, values) => {
    const body = canonicalWorldCellResponseBytes({
      version: 1, outcome: "accepted", commandType: "world-cell.mutate-object-state.v1", changeId: ids[7],
      cellRevision: "2", objectDefinitionId: values.objectDefinitionId, targetStateKey: values.targetStateKey, objectVersion: "2",
    });
    const { client, applied } = harness([{ statusCode: 200, body }]);
    await expect(client.mutateObjectState({ cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "1", objectDefinitionId: ids[5]!, expectedObjectVersion: "1", targetStateKey: "open" })).rejects.toThrow("world_cell_response_invalid");
    expect(applied).toEqual([]);
  });

  it("applies an accepted mutation with its submitted cell ID and authoritative result identifiers", async () => {
    const body = canonicalWorldCellResponseBytes({
      version: 1, outcome: "accepted", commandType: "world-cell.mutate-object-state.v1", changeId: ids[7],
      cellRevision: "2", objectDefinitionId: ids[5], targetStateKey: "open", objectVersion: "2",
    });
    const { client, applied } = harness([{ statusCode: 200, body }]);
    await expect(client.mutateObjectState({ cellId: ids[3]!, leaseId: ids[4]!, fencingToken: "1", objectDefinitionId: ids[5]!, expectedObjectVersion: "1", targetStateKey: "open" })).resolves.toMatchObject({ outcome: "accepted" });
    expect(applied).toEqual([{ cellId: ids[3], objectDefinitionId: ids[5], stateKey: "open", objectVersion: "2", cellRevision: "2", changeId: ids[7] }]);
  });
});
