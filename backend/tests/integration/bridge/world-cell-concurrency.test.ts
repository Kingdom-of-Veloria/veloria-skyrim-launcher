import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { canonicalWorldCellCommandBytes, parseStoredWorldCellResponse, type WorldCellCommandV1 } from "../../../src/bridge/world-cells/world-cell-contract.js";
import { MySqlSkyMpWorldCellService } from "../../../src/bridge/world-cells/world-cell-service.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { provisionWorldCell, worldCellUuid, type ProvisionedWorldCellFixture } from "../../helpers/world-cells.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
let pool: Pool;
let sequence = 100_000;
const uuid = (index: number) => `019b6000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
const randomSource = () => ({ bytes: (length: number) => new Uint8Array(length), uuidV7: () => uuid(sequence++) });

function fixture(index: number): ProvisionedWorldCellFixture {
  const base = index * 20;
  return { serverId: uuid(base + 1), zoneId: uuid(base + 2), zoneKey: `concurrent-zone-${index}`, cellId: uuid(base + 3), cellKey: `concurrent-cell-${index}`, objectDefinitionIds: [uuid(base + 5), uuid(base + 4)] };
}

function server(command: WorldCellCommandV1, serverId: string): AuthenticatedSkyMpServer {
  return { id: serverId, environment: "test", publicName: "concurrency", capabilities: ["world-cells.lease", "world-cells.mutate"], keyVersion: "v1",
    requestDigest: createHash("sha256").update(canonicalWorldCellCommandBytes(command)).digest(), requestTimestamp: new Date(),
    nonceDigest: createHash("sha256").update(`nonce:${sequence++}`).digest(), nonceExpiresAt: new Date("2099-01-01T00:00:00.000Z") };
}

function acquire(f: ProvisionedWorldCellFixture): WorldCellCommandV1 {
  return { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
}

function mutation(f: ProvisionedWorldCellFixture, leaseId: string, fencingToken: string): WorldCellCommandV1 {
  return { contractVersion: 1, commandVersion: 1, commandType: "world-cell.mutate-object-state.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { cellId: f.cellId, leaseId, fencingToken, objectDefinitionId: f.objectDefinitionIds[0], expectedObjectVersion: "1", targetStateKey: "open" } };
}

async function expire(cellId: string): Promise<void> {
  await pool.execute(`UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE cell_id = ?`, [worldCellUuid(cellId)]);
}

beforeAll(async () => { database = await startMariaDb(); pool = database.pool; await runMigrations(pool); }, 180_000);
afterAll(async () => { await database?.stop(); });

describe("authoritative world-cell concurrency and fencing", () => {
  it("serializes 25 simultaneous first acquisitions to exactly one live authority", async () => {
    const f = fixture(1); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const commands = Array.from({ length: 25 }, () => acquire(f));
    const settled = await Promise.allSettled(commands.map((command) => service.execute({ command, server: server(command, f.serverId) })));
    expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
    const responses = settled.map((result) => parseStoredWorldCellResponse((result as PromiseFulfilledResult<{ body: Buffer }>).value.body) as any);
    expect(responses.filter((response) => response.outcome === "accepted")).toHaveLength(1);
    expect(responses.filter((response) => response.code === "cell_lease_held")).toHaveLength(24);
    expect(JSON.stringify(settled)).not.toContain("ER_LOCK_DEADLOCK");
    const [leases] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS count, COUNT(DISTINCT lease_id) AS lease_ids FROM world_cell_leases WHERE cell_id = ? AND expires_at > UTC_TIMESTAMP(6)", [worldCellUuid(f.cellId)]);
    expect(leases).toEqual([{ count: "1", lease_ids: "1" }]);
  });

  it("cannot create dual authority when expired renew races takeover", async () => {
    const f = fixture(2); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const initial = acquire(f); const lease = parseStoredWorldCellResponse((await service.execute({ command: initial, server: server(initial, f.serverId) })).body) as any;
    await expire(f.cellId);
    const renew: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.renew-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { cellId: f.cellId, leaseId: lease.leaseId, fencingToken: lease.fencingToken } };
    const takeover = acquire(f);
    const [renewed, taken] = await Promise.all([
      service.execute({ command: renew, server: server(renew, f.serverId) }),
      service.execute({ command: takeover, server: server(takeover, f.serverId) }),
    ]);
    expect(parseStoredWorldCellResponse(renewed.body)).toMatchObject({ outcome: "rejected" });
    expect(parseStoredWorldCellResponse(taken.body)).toMatchObject({ outcome: "accepted", fencingToken: "2" });
  });

  it("rolls back a stale mutation paused across expiry before takeover commits the next fence", async () => {
    const f = fixture(3); await provisionWorldCell(pool, f);
    const base = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const initial = acquire(f); const lease = parseStoredWorldCellResponse((await base.execute({ command: initial, server: server(initial, f.serverId) })).body) as any;
    await pool.execute(`UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 70000 MICROSECOND) WHERE cell_id = ?`, [worldCellUuid(f.cellId)]);
    let paused!: () => void; const atPause = new Promise<void>((resolve) => { paused = resolve; });
    const staleService = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: async (point) => {
      if (point === "after_lease_check") { paused(); await new Promise((resolve) => setTimeout(resolve, 120)); }
    } });
    const stale = mutation(f, lease.leaseId, lease.fencingToken);
    const stalePromise = staleService.execute({ command: stale, server: server(stale, f.serverId) });
    await atPause;
    const takeover = acquire(f);
    const takeoverPromise = base.execute({ command: takeover, server: server(takeover, f.serverId) });
    await expect(stalePromise).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(parseStoredWorldCellResponse((await takeoverPromise).body)).toMatchObject({ outcome: "accepted", fencingToken: "2" });
    const [states] = await pool.query<RowDataPacket[]>("SELECT state_key, object_version FROM world_object_states WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[0])]);
    expect(states).toEqual([{ state_key: "closed", object_version: "1" }]);
  });

  it("uses monotonic fencing across A-to-B-to-A takeover and rejects the stale A credential", async () => {
    const f = fixture(4); await provisionWorldCell(pool, f);
    const serverB = uuid(sequence++);
    await pool.execute("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'B', 'v1', ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))", [worldCellUuid(serverB), JSON.stringify({ version: 1, allowed: ["world-cells.lease", "world-cells.mutate"] })]);
    await pool.execute("INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at) VALUES (?, ?, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))", [worldCellUuid(f.zoneId), worldCellUuid(serverB)]);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const a1 = acquire(f); const leaseA1 = parseStoredWorldCellResponse((await service.execute({ command: a1, server: server(a1, f.serverId) })).body) as any;
    await expire(f.cellId); const b = acquire(f); const leaseB = parseStoredWorldCellResponse((await service.execute({ command: b, server: server(b, serverB) })).body) as any;
    await expire(f.cellId); const a2 = acquire(f); const leaseA2 = parseStoredWorldCellResponse((await service.execute({ command: a2, server: server(a2, f.serverId) })).body) as any;
    expect([leaseA1.fencingToken, leaseB.fencingToken, leaseA2.fencingToken]).toEqual(["1", "2", "3"]);
    expect(new Set([leaseA1.leaseId, leaseB.leaseId, leaseA2.leaseId]).size).toBe(3);
    const stale = mutation(f, leaseA1.leaseId, leaseA1.fencingToken);
    expect(parseStoredWorldCellResponse((await service.execute({ command: stale, server: server(stale, f.serverId) })).body)).toMatchObject({ code: "cell_lease_fenced" });
  });

  it("accepts one of two same-version mutations with one contiguous cell revision", async () => {
    const f = fixture(5); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const initial = acquire(f); const lease = parseStoredWorldCellResponse((await service.execute({ command: initial, server: server(initial, f.serverId) })).body) as any;
    const commands = [mutation(f, lease.leaseId, lease.fencingToken), mutation(f, lease.leaseId, lease.fencingToken)];
    const outcomes = await Promise.all(commands.map((command) => service.execute({ command, server: server(command, f.serverId) })));
    const parsed = outcomes.map((outcome) => parseStoredWorldCellResponse(outcome.body) as any);
    expect(parsed.filter((response) => response.outcome === "accepted")).toHaveLength(1);
    expect(parsed.filter((response) => response.code === "object_version_conflict")).toHaveLength(1);
    const [changes] = await pool.query<RowDataPacket[]>("SELECT cell_revision FROM world_object_state_changes WHERE cell_id = ? ORDER BY cell_revision", [worldCellUuid(f.cellId)]);
    expect(changes).toEqual([{ cell_revision: "1" }]);
  });

  it("allows a second cell to progress while another cell row is exclusively locked", async () => {
    const f = fixture(6); await provisionWorldCell(pool, f);
    const second = { ...f, cellId: uuid(sequence++), cellKey: "independent-cell", objectDefinitionIds: [uuid(sequence++), uuid(sequence++)] as const };
    const at = new Date("2026-08-09T00:00:00.000Z");
    await pool.execute("INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'active', ?, ?)", [worldCellUuid(second.cellId), worldCellUuid(f.zoneId), second.cellKey, at, at]);
    await pool.execute("INSERT INTO world_cell_states (cell_id, revision, created_at, updated_at) VALUES (?, 0, ?, ?)", [worldCellUuid(second.cellId), at, at]);
    for (const [index, objectId] of second.objectDefinitionIds.entries()) {
      await pool.execute("INSERT INTO world_object_definitions (id, cell_id, object_key, definition_version, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'active', ?, ?)", [worldCellUuid(objectId), worldCellUuid(second.cellId), `independent-${index}`, at, at]);
      await pool.execute("INSERT INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES (?, 'closed', ?)", [worldCellUuid(objectId), at]);
      await pool.execute("INSERT INTO world_object_states (object_definition_id, cell_id, state_key, object_version, created_at, updated_at) VALUES (?, ?, 'closed', 1, ?, ?)", [worldCellUuid(objectId), worldCellUuid(second.cellId), at, at]);
    }
    const blocker = await pool.getConnection(); await blocker.beginTransaction();
    await blocker.execute("SELECT id FROM world_cells WHERE id = ? FOR UPDATE", [worldCellUuid(f.cellId)]);
    try {
      const command = acquire(second);
      const progress = new MySqlSkyMpWorldCellService({ pool, random: randomSource() }).execute({ command, server: server(command, f.serverId) });
      const outcome = await Promise.race([progress, new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("independent_cell_blocked")), 1_000))]);
      expect(parseStoredWorldCellResponse(outcome.body)).toMatchObject({ outcome: "accepted" });
    } finally { await blocker.rollback(); blocker.release(); }
  });
});
