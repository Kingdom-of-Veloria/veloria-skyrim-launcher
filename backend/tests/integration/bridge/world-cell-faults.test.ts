import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { canonicalWorldCellCommandBytes, parseStoredWorldCellResponse, type WorldCellCommandV1 } from "../../../src/bridge/world-cells/world-cell-contract.js";
import { MySqlSkyMpWorldCellService, type WorldCellFaultPoint } from "../../../src/bridge/world-cells/world-cell-service.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { provisionWorldCell, worldCellUuid, type ProvisionedWorldCellFixture } from "../../helpers/world-cells.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
let pool: Pool;
let sequence = 60_000;
const uuid = (index: number) => `019b3000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
const randomSource = () => ({ bytes: (length: number) => new Uint8Array(length), uuidV7: () => uuid(sequence++) });

function fixture(index: number): ProvisionedWorldCellFixture {
  const base = 100 + index * 10;
  return { serverId: uuid(base + 1), zoneId: uuid(base + 2), zoneKey: `fault-zone-${index}`, cellId: uuid(base + 3), cellKey: `fault-cell-${index}`, objectDefinitionIds: [uuid(base + 4), uuid(base + 5)] };
}

function server(command: WorldCellCommandV1, serverId: string): AuthenticatedSkyMpServer {
  return { id: serverId, environment: "test", publicName: "fault", capabilities: ["world-cells.lease", "world-cells.mutate"], keyVersion: "v1",
    requestDigest: createHash("sha256").update(canonicalWorldCellCommandBytes(command)).digest(), requestTimestamp: new Date(),
    nonceDigest: Buffer.alloc(32, sequence++ % 255), nonceExpiresAt: new Date("2099-01-01T00:00:00.000Z") };
}

beforeAll(async () => { database = await startMariaDb(); pool = database.pool; await runMigrations(pool); }, 180_000);
afterAll(async () => { await database?.stop(); });

describe("authoritative world-cell transactional faults", () => {
  it.each([
    "after_command_insert", "after_nonce_insert", "after_lease_check", "after_object_update",
    "after_cell_revision", "after_change_append", "after_response_persistence", "before_commit",
  ] satisfies WorldCellFaultPoint[])("rolls back every durable surface after %s", async (faultPoint) => {
    const index = sequence++;
    const f = fixture(index);
    await provisionWorldCell(pool, f);
    const acquire: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
    const baselineService = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const lease = parseStoredWorldCellResponse((await baselineService.execute({ command: acquire, server: server(acquire, f.serverId) })).body) as any;
    const command: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.mutate-object-state.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { cellId: f.cellId, leaseId: lease.leaseId, fencingToken: lease.fencingToken, objectDefinitionId: f.objectDefinitionIds[0], expectedObjectVersion: "1", targetStateKey: "open" } };
    const before = await durableSurface(f);
    let reachedFault = false;
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: (point) => {
      if (point === faultPoint) { reachedFault = true; throw new Error(`injected:${faultPoint}`); }
    } });
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(reachedFault).toBe(true);
    expect(await durableSurface(f)).toEqual(before);
  });

  it("rolls back every durable surface after an initial lease insert reaches after_lease_update", async () => {
    const f = fixture(sequence++);
    await provisionWorldCell(pool, f);
    const command: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
    const before = await durableSurface(f);
    let reachedFault = false;
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: (point) => {
      if (point === "after_lease_update") { reachedFault = true; throw new Error("injected:after_lease_update"); }
    } });
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(reachedFault).toBe(true);
    expect(await durableSurface(f)).toEqual(before);
  });

  it("rolls back every durable surface after an expired takeover reaches after_lease_update", async () => {
    const f = fixture(sequence++);
    await provisionWorldCell(pool, f);
    const first: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
    await new MySqlSkyMpWorldCellService({ pool, random: randomSource() }).execute({ command: first, server: server(first, f.serverId) });
    await pool.execute(`UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE cell_id = ?`, [worldCellUuid(f.cellId)]);
    const before = await durableSurface(f);
    const takeover: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
    let reachedFault = false;
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: (point) => {
      if (point === "after_lease_update") { reachedFault = true; throw new Error("injected:after_lease_update"); }
    } });
    await expect(service.execute({ command: takeover, server: server(takeover, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(reachedFault).toBe(true);
    expect(await durableSurface(f)).toEqual(before);
  });

  it("rolls back every durable surface after a renewal reaches after_lease_update", async () => {
    const f = fixture(sequence++);
    await provisionWorldCell(pool, f);
    const acquire: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
    const baseline = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const lease = parseStoredWorldCellResponse((await baseline.execute({ command: acquire, server: server(acquire, f.serverId) })).body) as Extract<ReturnType<typeof parseStoredWorldCellResponse>, { outcome: "accepted"; commandType: "world-cell.acquire-lease.v1" }>;
    const before = await durableSurface(f);
    const renew: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.renew-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { cellId: f.cellId, leaseId: lease.leaseId, fencingToken: lease.fencingToken } };
    let reachedFault = false;
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: (point) => {
      if (point === "after_lease_update") { reachedFault = true; throw new Error("injected:after_lease_update"); }
    } });
    await expect(service.execute({ command: renew, server: server(renew, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(reachedFault).toBe(true);
    expect(await durableSurface(f)).toEqual(before);
  });

  it("denies a server from acquiring a cell in an unassigned zone without durable writes", async () => {
    const assigned = fixture(sequence++);
    const otherZone = fixture(sequence++);
    await provisionWorldCell(pool, assigned);
    await provisionWorldCell(pool, otherZone);
    const command: WorldCellCommandV1 = { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey: uuid(sequence++), correlationId: uuid(sequence++), intent: { zoneKey: otherZone.zoneKey, cellKey: otherZone.cellKey } };
    await expect(new MySqlSkyMpWorldCellService({ pool, random: randomSource() }).execute({ command, server: server(command, assigned.serverId) })).rejects.toMatchObject({ code: "permission_denied" });
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT
        (SELECT COUNT(*) FROM world_cell_leases WHERE cell_id = ?) AS lease_count,
        (SELECT COUNT(*) FROM world_cell_commands WHERE cell_id = ? AND server_id = ?) AS command_count,
        (SELECT COUNT(*) FROM security_nonces WHERE server_id = ?) AS nonce_count
    `, [worldCellUuid(otherZone.cellId), worldCellUuid(otherZone.cellId), worldCellUuid(assigned.serverId), worldCellUuid(assigned.serverId)]);
    expect(rows).toEqual([{ lease_count: "0", command_count: "0", nonce_count: "0" }]);
  });
});

async function durableSurface(f: ProvisionedWorldCellFixture) {
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT
      (SELECT COUNT(*) FROM world_cell_commands WHERE cell_id = ?) AS command_count,
      (SELECT COUNT(*) FROM security_nonces WHERE server_id = ?) AS nonce_count,
      (SELECT CONCAT(state_key, ':', object_version) FROM world_object_states WHERE object_definition_id = ?) AS object_state,
      (SELECT revision FROM world_cell_states WHERE cell_id = ?) AS cell_revision,
      (SELECT CONCAT(HEX(lease_id), ':', fencing_token, ':', DATE_FORMAT(expires_at, '%Y-%m-%dT%H:%i:%s.%f')) FROM world_cell_leases WHERE cell_id = ?) AS lease_state,
      (SELECT COUNT(*) FROM world_object_state_changes WHERE cell_id = ?) AS change_count
  `, [worldCellUuid(f.cellId), worldCellUuid(f.serverId), worldCellUuid(f.objectDefinitionIds[0]), worldCellUuid(f.cellId), worldCellUuid(f.cellId), worldCellUuid(f.cellId)]);
  return rows[0];
}
