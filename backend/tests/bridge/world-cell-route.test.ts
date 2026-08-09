import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { canonicalWorldCellResponseBytes } from "../../src/bridge/world-cells/world-cell-contract.js";
import type { SkyMpWorldCellService } from "../../src/bridge/world-cells/world-cell-service.js";
import { ReferenceHttpSigner } from "../../src/reference-skymp-adapter/http-signer.js";

const serverId = "019b4000-0000-7000-8000-000000000001";
const secret = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
const now = new Date("2026-08-09T12:00:00.000Z");
const command = {
  contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1",
  idempotencyKey: "019b4000-0000-7000-8000-000000000002",
  correlationId: "019b4000-0000-4000-8000-000000000003",
  intent: { zoneKey: "whiterun", cellKey: "market" },
} as const;
const accepted = canonicalWorldCellResponseBytes({
  version: 1, outcome: "accepted", commandType: command.commandType,
  cellId: "019b4000-0000-7000-8000-000000000004", leaseId: "019b4000-0000-7000-8000-000000000005",
  fencingToken: "1", leaseExpiresAt: "2026-08-09T12:00:30.000Z",
  snapshot: { zoneId: "019b4000-0000-7000-8000-000000000006", zoneKey: "whiterun", zoneDefinitionVersion: "1",
    cellId: "019b4000-0000-7000-8000-000000000004", cellKey: "market", cellDefinitionVersion: "1", cellRevision: "0", objects: [] },
});

function signer() {
  let nonce = 0;
  return new ReferenceHttpSigner({ serverId, keyVersion: "v1", secret, clock: { now: () => now }, random: { nonce: () => `route-nonce-${String(++nonce).padStart(16, "0")}` } });
}

async function harness(service: SkyMpWorldCellService) {
  return buildApp({
    mode: "test",
    dependencies: { clock: { now: () => now } },
    skyMpAuthentication: {
      serverKeys: { async getServerKeys(id) { return id === serverId ? { serverId, current: { version: "v1", secret } } : null; } },
      servers: { async findServerById(id) { return id === serverId ? { id: serverId, environment: "test", status: "active", publicName: "route", currentKeyVersion: "v1", nextKeyVersion: null, capabilities: ["world-cells.lease", "world-cells.mutate"] } : null; } },
    },
    skyMpWorldCells: service,
  });
}

describe("world-cell internal route", () => {
  it("requires HMAC and exposes no public route", async () => {
    const app = await harness({ async execute() { throw new Error("unsigned_reached_service"); } });
    try {
      const unsigned = await app.inject({ method: "POST", url: "/internal/skymp/v1/world-cells/commands", payload: command });
      expect(unsigned.statusCode).toBe(401);
      expect(unsigned.json()).toEqual({ code: "skymp_auth_failed" });
      expect((await app.inject({ method: "POST", url: "/world-cells/commands", payload: command })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it("returns injected service bytes unchanged with no-store semantics and authenticated identity", async () => {
    let suppliedServer = "";
    const app = await harness({ async execute(input) { suppliedServer = input.server.id; return { statusCode: 200, body: accepted }; } });
    const body = Buffer.from(JSON.stringify(command));
    const signed = signer().sign("POST", "/internal/skymp/v1/world-cells/commands", body);
    try {
      const response = await app.inject({ method: signed.method, url: signed.target, headers: signed.headers, payload: signed.body });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(accepted);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["content-type"]).toContain("application/json");
      expect(suppliedServer).toBe(serverId);
    } finally { await app.close(); }
  });

  it("maps signed media, size, strict validation, and durable rejection statuses", async () => {
    const rejected = canonicalWorldCellResponseBytes({ version: 1, outcome: "rejected", commandType: command.commandType, code: "cell_lease_held", correlationId: command.correlationId });
    const app = await harness({ async execute() { return { statusCode: 409, body: rejected }; } });
    const routeSigner = signer();
    try {
      const body = Buffer.from(JSON.stringify(command));
      const wrongMedia = routeSigner.sign("POST", "/internal/skymp/v1/world-cells/commands", body);
      expect((await app.inject({ method: "POST", url: wrongMedia.target, headers: { ...wrongMedia.headers, "content-type": "text/plain" }, payload: body })).statusCode).toBe(415);
      const invalidBody = Buffer.from(JSON.stringify({ ...command, serverId }));
      const invalid = routeSigner.sign("POST", "/internal/skymp/v1/world-cells/commands", invalidBody);
      expect((await app.inject({ method: "POST", url: invalid.target, headers: invalid.headers, payload: invalid.body })).statusCode).toBe(400);
      const valid = routeSigner.sign("POST", "/internal/skymp/v1/world-cells/commands", body);
      const response = await app.inject({ method: "POST", url: valid.target, headers: valid.headers, payload: valid.body });
      expect(response.statusCode).toBe(409);
      expect(response.rawPayload).toEqual(rejected);
      const largeBody = Buffer.from(JSON.stringify({ ...command, padding: "x".repeat(17_000) }));
      const large = routeSigner.sign("POST", "/internal/skymp/v1/world-cells/commands", largeBody);
      expect((await app.inject({ method: "POST", url: large.target, headers: large.headers, payload: large.body })).statusCode).toBe(413);
    } finally { await app.close(); }
  });
});
