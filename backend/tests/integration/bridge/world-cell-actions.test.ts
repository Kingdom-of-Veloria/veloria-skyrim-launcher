import { createHash } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalWorldCellCommandBytes, parseStoredWorldCellResponse, type WorldCellCommandV1 } from "../../../src/bridge/world-cells/world-cell-contract.js";
import { MySqlSkyMpWorldCellService } from "../../../src/bridge/world-cells/world-cell-service.js";
import type { AuthenticatedSkyMpServer } from "../../../src/bridge/security/hmac.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { provisionWorldCell, worldCellUuid, type ProvisionedWorldCellFixture } from "../../helpers/world-cells.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;
let pool: Pool;
let sequence = 1;

function uuid(index: number): string {
  return `019b2000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
}

function fixture(index: number): ProvisionedWorldCellFixture {
  const base = index * 20;
  return {
    serverId: uuid(base + 1), zoneId: uuid(base + 2), zoneKey: `zone-${index}`,
    cellId: uuid(base + 3), cellKey: `cell-${index}`, objectDefinitionIds: [uuid(base + 5), uuid(base + 4)],
  };
}

function randomSource() {
  return {
    bytes: (length: number) => new Uint8Array(length),
    uuidV7: () => uuid(10_000 + sequence++),
  };
}

function server(command: WorldCellCommandV1, serverId: string, nonceByte = sequence++): AuthenticatedSkyMpServer {
  return {
    id: serverId, environment: "test", publicName: "fixture", capabilities: ["world-cells.lease", "world-cells.mutate"],
    keyVersion: "v1", requestDigest: createHash("sha256").update(canonicalWorldCellCommandBytes(command)).digest(),
    requestTimestamp: new Date(), nonceDigest: Buffer.alloc(32, nonceByte % 255), nonceExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
  };
}

function acquire(f: ProvisionedWorldCellFixture, idempotencyKey = uuid(20_000 + sequence++)): WorldCellCommandV1 {
  return { contractVersion: 1, commandVersion: 1, commandType: "world-cell.acquire-lease.v1", idempotencyKey,
    correlationId: uuid(30_000 + sequence++), intent: { zoneKey: f.zoneKey, cellKey: f.cellKey } };
}

function renew(f: ProvisionedWorldCellFixture, leaseId: string, fencingToken: string, idempotencyKey = uuid(20_000 + sequence++)): WorldCellCommandV1 {
  return { contractVersion: 1, commandVersion: 1, commandType: "world-cell.renew-lease.v1", idempotencyKey,
    correlationId: uuid(30_000 + sequence++), intent: { cellId: f.cellId, leaseId, fencingToken } };
}

function mutate(
  f: ProvisionedWorldCellFixture,
  leaseId: string,
  fencingToken: string,
  overrides: Partial<Extract<WorldCellCommandV1, { commandType: "world-cell.mutate-object-state.v1" }>["intent"]> = {},
): WorldCellCommandV1 {
  return {
    contractVersion: 1, commandVersion: 1, commandType: "world-cell.mutate-object-state.v1",
    idempotencyKey: uuid(20_000 + sequence++), correlationId: uuid(30_000 + sequence++),
    intent: { cellId: f.cellId, leaseId, fencingToken, objectDefinitionId: f.objectDefinitionIds[0], expectedObjectVersion: "1", targetStateKey: "open", ...overrides },
  };
}

async function provisionAdditionalActiveObjects(f: ProvisionedWorldCellFixture, count: number): Promise<void> {
  const batchSize = 400;
  for (let offset = 0; offset < count; offset += batchSize) {
    const length = Math.min(batchSize, count - offset);
    const ids = Array.from({ length }, (_, index) => uuid(900_000 + offset + index));
    await pool.execute(
      `INSERT INTO world_object_definitions
       (id, cell_id, object_key, definition_version, status, created_at, updated_at) VALUES ${ids.map(() => "(?, ?, ?, 1, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))").join(", ")}`,
      ids.flatMap((id, index) => [worldCellUuid(id), worldCellUuid(f.cellId), `bulk-object-${offset + index}`]),
    );
    await pool.execute(
      `INSERT INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES ${ids.map(() => "(?, 'closed', UTC_TIMESTAMP(6))").join(", ")}`,
      ids.map(worldCellUuid),
    );
    await pool.execute(
      `INSERT INTO world_object_states
       (object_definition_id, cell_id, state_key, object_version, created_at, updated_at) VALUES ${ids.map(() => "(?, ?, 'closed', 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))").join(", ")}`,
      ids.flatMap((id) => [worldCellUuid(id), worldCellUuid(f.cellId)]),
    );
  }
}

beforeAll(async () => {
  database = await startMariaDb();
  pool = database.pool;
  await runMigrations(pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("authoritative world-cell acquire and renew", () => {
  it("acquires a fixed database-clock lease and returns a complete binary-sorted snapshot", async () => {
    const f = fixture(1);
    await provisionWorldCell(pool, f);
    const command = acquire(f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const outcome = await service.execute({ command, server: server(command, f.serverId) });
    expect(outcome.statusCode).toBe(200);
    const response = parseStoredWorldCellResponse(outcome.body) as any;
    expect(response).toMatchObject({ outcome: "accepted", commandType: command.commandType, cellId: f.cellId, fencingToken: "1" });
    expect(response.leaseId).toMatch(/-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-/u);
    expect(response.snapshot).toMatchObject({ zoneId: f.zoneId, zoneKey: f.zoneKey, zoneDefinitionVersion: "3", cellId: f.cellId, cellKey: f.cellKey, cellDefinitionVersion: "5", cellRevision: "0" });
    expect(response.snapshot.objects.map((object: any) => object.objectDefinitionId)).toEqual([...f.objectDefinitionIds].sort());
    expect(response.snapshot.objects.every((object: any) => object.stateKey === "closed" && object.objectVersion === "1")).toBe(true);
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT TIMESTAMPDIFF(MICROSECOND, renewed_at, expires_at) AS duration_us FROM world_cell_leases WHERE cell_id = ?",
      [worldCellUuid(f.cellId)],
    );
    expect(rows[0]?.duration_us).toBe("30000000");
  });

  it("durably rejects a live reacquire without disclosing the holder", async () => {
    const f = fixture(2); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const first = acquire(f); await service.execute({ command: first, server: server(first, f.serverId) });
    const second = acquire(f); const rejected = await service.execute({ command: second, server: server(second, f.serverId) });
    expect(rejected.statusCode).toBe(409);
    expect(parseStoredWorldCellResponse(rejected.body)).toMatchObject({ outcome: "rejected", code: "cell_lease_held" });
    expect(rejected.body.toString("utf8")).not.toContain(f.serverId);
  });

  it("durably rejects an oversized first snapshot without creating live authority", async () => {
    const f = fixture(23);
    await provisionWorldCell(pool, f);
    await provisionAdditionalActiveObjects(f, 2_047);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const command = acquire(f);
    const rejected = await service.execute({ command, server: server(command, f.serverId) });
    expect(rejected.statusCode).toBe(409);
    expect(parseStoredWorldCellResponse(rejected.body)).toMatchObject({ outcome: "rejected", code: "world_state_limit_exceeded" });
    const [leases] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS count FROM world_cell_leases WHERE cell_id = ?", [worldCellUuid(f.cellId)]);
    const [commands] = await pool.query<RowDataPacket[]>("SELECT state, response_code FROM world_cell_commands WHERE server_id = ? AND idempotency_key = ?", [worldCellUuid(f.serverId), worldCellUuid(command.idempotencyKey)]);
    expect(Number(leases[0]?.count)).toBe(0);
    expect(commands).toEqual([{ state: "rejected", response_code: "world_state_limit_exceeded" }]);
  });

  it("fails closed and rolls back a first acquisition when an active object has no current state", async () => {
    const f = fixture(24);
    await provisionWorldCell(pool, f);
    await pool.execute("DELETE FROM world_object_states WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[1])]);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const command = acquire(f);
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    const [rows] = await pool.query<RowDataPacket[]>(`
      SELECT
        (SELECT COUNT(*) FROM world_cell_leases WHERE cell_id = ?) AS lease_count,
        (SELECT COUNT(*) FROM world_cell_commands WHERE server_id = ?) AS command_count,
        (SELECT COUNT(*) FROM security_nonces WHERE server_id = ?) AS nonce_count
    `, [worldCellUuid(f.cellId), worldCellUuid(f.serverId), worldCellUuid(f.serverId)]);
    expect(rows).toEqual([{ lease_count: "0", command_count: "0", nonce_count: "0" }]);
  });

  it("renews from database time while retaining the lease credential and fence", async () => {
    const f = fixture(3); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const first = acquire(f); const acquired = parseStoredWorldCellResponse((await service.execute({ command: first, server: server(first, f.serverId) })).body) as any;
    const command = renew(f, acquired.leaseId, acquired.fencingToken);
    const renewed = parseStoredWorldCellResponse((await service.execute({ command, server: server(command, f.serverId) })).body) as any;
    expect(renewed).toMatchObject({ outcome: "accepted", leaseId: acquired.leaseId, fencingToken: acquired.fencingToken });
    const [rows] = await pool.query<RowDataPacket[]>("SELECT TIMESTAMPDIFF(MICROSECOND, renewed_at, expires_at) AS duration_us FROM world_cell_leases WHERE cell_id = ?", [worldCellUuid(f.cellId)]);
    expect(rows[0]?.duration_us).toBe("30000000");
  });

  it("takes over only after expiry with a new random lease ID and one higher fence", async () => {
    const f = fixture(4); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const first = acquire(f); const original = parseStoredWorldCellResponse((await service.execute({ command: first, server: server(first, f.serverId) })).body) as any;
    await pool.execute(
      `UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND),
       renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)
       WHERE cell_id = ?`,
      [worldCellUuid(f.cellId)],
    );
    const takeover = acquire(f); const accepted = parseStoredWorldCellResponse((await service.execute({ command: takeover, server: server(takeover, f.serverId) })).body) as any;
    expect(accepted.leaseId).not.toBe(original.leaseId);
    expect(accepted.fencingToken).toBe("2");
  });

  it("replays exact canonical bytes, isolates keys by server, and detects digest conflicts", async () => {
    const f = fixture(5); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const key = uuid(40_001); const command = acquire(f, key);
    const first = await service.execute({ command, server: server(command, f.serverId) });
    const replay = await service.execute({ command, server: server(command, f.serverId) });
    expect(replay.body).toEqual(first.body);
    const conflictCommand = { ...command, correlationId: uuid(40_002) };
    await expect(service.execute({ command: conflictCommand, server: server(conflictCommand, f.serverId) })).rejects.toMatchObject({ code: "conflict" });

    const secondServer = uuid(40_003);
    await pool.execute("INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at) VALUES (?, 'test', 'active', 'second', 'v1', ?, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))", [worldCellUuid(secondServer), JSON.stringify({ version: 1, allowed: ["world-cells.lease"] })]);
    await pool.execute("INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at) VALUES (?, ?, 'active', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))", [worldCellUuid(f.zoneId), worldCellUuid(secondServer)]);
    const other = acquire(f, key);
    const result = await service.execute({ command: other, server: server(other, secondServer) });
    expect(result.statusCode).toBe(409);
  });

  it("revalidates capability and membership inside the transaction and stores a durable nonce", async () => {
    const f = fixture(6); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const command = acquire(f); await service.execute({ command, server: server(command, f.serverId) });
    const [nonceRows] = await pool.query<RowDataPacket[]>("SELECT COUNT(*) AS count FROM security_nonces WHERE server_id = ?", [worldCellUuid(f.serverId)]);
    expect(Number(nonceRows[0]?.count)).toBe(1);
    await pool.execute("UPDATE world_zone_server_memberships SET status = 'disabled' WHERE zone_id = ? AND server_id = ?", [worldCellUuid(f.zoneId), worldCellUuid(f.serverId)]);
    const denied = acquire(f);
    await expect(service.execute({ command: denied, server: server(denied, f.serverId) })).rejects.toMatchObject({ code: "permission_denied" });
  });

  it("fails closed when stored canonical bytes or their digest are corrupt", async () => {
    const f = fixture(7); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const command = acquire(f); await service.execute({ command, server: server(command, f.serverId) });
    await pool.execute("UPDATE world_cell_commands SET response_digest = ? WHERE server_id = ? AND idempotency_key = ?", [Buffer.alloc(32, 0xaa), worldCellUuid(f.serverId), worldCellUuid(command.idempotencyKey)]);
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("fails closed when a completed command stores a rejected response outcome", async () => {
    const f = fixture(25); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const first = acquire(f); await service.execute({ command: first, server: server(first, f.serverId) });
    const replayCommand = acquire(f);
    const rejected = await service.execute({ command: replayCommand, server: server(replayCommand, f.serverId) });
    expect(parseStoredWorldCellResponse(rejected.body)).toMatchObject({ outcome: "rejected", code: "cell_lease_held" });
    await pool.execute("UPDATE world_cell_commands SET state = 'completed' WHERE server_id = ? AND idempotency_key = ?", [worldCellUuid(f.serverId), worldCellUuid(replayCommand.idempotencyKey)]);
    await expect(service.execute({ command: replayCommand, server: server(replayCommand, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("fails closed when a rejected command stores an accepted response outcome", async () => {
    const f = fixture(26); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const command = acquire(f); const accepted = await service.execute({ command, server: server(command, f.serverId) });
    expect(parseStoredWorldCellResponse(accepted.body)).toMatchObject({ outcome: "accepted" });
    await pool.execute("UPDATE world_cell_commands SET state = 'rejected' WHERE server_id = ? AND idempotency_key = ?", [worldCellUuid(f.serverId), worldCellUuid(command.idempotencyKey)]);
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("applies one provisioned state transition, increments both versions, and appends immutable history", async () => {
    const f = fixture(8); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const acquireCommand = acquire(f); const lease = parseStoredWorldCellResponse((await service.execute({ command: acquireCommand, server: server(acquireCommand, f.serverId) })).body) as any;
    const command = mutate(f, lease.leaseId, lease.fencingToken);
    const outcome = await service.execute({ command, server: server(command, f.serverId) });
    expect(outcome.statusCode).toBe(200);
    expect(parseStoredWorldCellResponse(outcome.body)).toMatchObject({ outcome: "accepted", cellRevision: "1", objectDefinitionId: f.objectDefinitionIds[0], targetStateKey: "open", objectVersion: "2" });
    const replay = await service.execute({ command, server: server(command, f.serverId) });
    expect(replay.body).toEqual(outcome.body);
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT state.state_key, state.object_version, cell.revision, mutation.from_state_key, mutation.to_state_key,
       mutation.object_version_before, mutation.object_version_after, mutation.cell_revision
       FROM world_object_states state JOIN world_cell_states cell ON cell.cell_id = state.cell_id
       JOIN world_object_state_changes mutation ON mutation.object_definition_id = state.object_definition_id
       WHERE state.object_definition_id = ?`,
      [worldCellUuid(f.objectDefinitionIds[0])],
    );
    expect(rows).toEqual([{ state_key: "open", object_version: "2", revision: "1", from_state_key: "closed", to_state_key: "open", object_version_before: "1", object_version_after: "2", cell_revision: "1" }]);
    await expect(pool.execute("UPDATE world_object_state_changes SET to_state_key = 'closed' WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[0])])).rejects.toThrow();
    await expect(pool.execute("DELETE FROM world_object_state_changes WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[0])])).rejects.toThrow();
  });

  it.each([
    ["object_state_invalid", { targetStateKey: "destroyed" }],
    ["object_state_unchanged", { targetStateKey: "closed" }],
    ["object_version_conflict", { expectedObjectVersion: "2" }],
    ["object_unavailable", { objectDefinitionId: uuid(55_001) }],
    ["cell_lease_fenced", { fencingToken: "2" }],
    ["cell_lease_fenced", { leaseId: uuid(55_002) }],
  ])("durably rejects mutation with %s", async (code, overrides) => {
    const f = fixture(sequence++); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const acquireCommand = acquire(f); const lease = parseStoredWorldCellResponse((await service.execute({ command: acquireCommand, server: server(acquireCommand, f.serverId) })).body) as any;
    const command = mutate(f, lease.leaseId, lease.fencingToken, overrides as any);
    const result = await service.execute({ command, server: server(command, f.serverId) });
    expect(result.statusCode).toBe(409);
    expect(parseStoredWorldCellResponse(result.body)).toMatchObject({ outcome: "rejected", code });
  });

  it("rejects an expired lease and fails closed on object or cell version overflow", async () => {
    const f = fixture(20); await provisionWorldCell(pool, f);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const acquireCommand = acquire(f); const lease = parseStoredWorldCellResponse((await service.execute({ command: acquireCommand, server: server(acquireCommand, f.serverId) })).body) as any;
    await pool.execute(`UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 61 SECOND), expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND) WHERE cell_id = ?`, [worldCellUuid(f.cellId)]);
    const expired = mutate(f, lease.leaseId, lease.fencingToken);
    expect(parseStoredWorldCellResponse((await service.execute({ command: expired, server: server(expired, f.serverId) })).body)).toMatchObject({ code: "cell_lease_expired" });

    await pool.execute(`UPDATE world_cell_leases SET acquired_at = UTC_TIMESTAMP(6), renewed_at = UTC_TIMESTAMP(6), expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 30 SECOND) WHERE cell_id = ?`, [worldCellUuid(f.cellId)]);
    await pool.execute("UPDATE world_object_states SET object_version = 18446744073709551615 WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[0])]);
    const overflow = mutate(f, lease.leaseId, lease.fencingToken, { expectedObjectVersion: "18446744073709551615" });
    expect(parseStoredWorldCellResponse((await service.execute({ command: overflow, server: server(overflow, f.serverId) })).body)).toMatchObject({ code: "world_state_limit_exceeded" });
  });

  it("rolls back a mutation whose final database-clock fence check crosses expiry", async () => {
    const f = fixture(21); await provisionWorldCell(pool, f);
    const acquireService = new MySqlSkyMpWorldCellService({ pool, random: randomSource() });
    const acquireCommand = acquire(f); const lease = parseStoredWorldCellResponse((await acquireService.execute({ command: acquireCommand, server: server(acquireCommand, f.serverId) })).body) as any;
    await pool.execute(`UPDATE world_cell_leases SET acquired_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), renewed_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 30 SECOND), expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 50000 MICROSECOND) WHERE cell_id = ?`, [worldCellUuid(f.cellId)]);
    const command = mutate(f, lease.leaseId, lease.fencingToken);
    const service = new MySqlSkyMpWorldCellService({ pool, random: randomSource(), fault: async (point) => {
      if (point === "after_change_append") await new Promise((resolve) => setTimeout(resolve, 90));
    } });
    await expect(service.execute({ command, server: server(command, f.serverId) })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    const [states] = await pool.query<RowDataPacket[]>("SELECT state_key, object_version FROM world_object_states WHERE object_definition_id = ?", [worldCellUuid(f.objectDefinitionIds[0])]);
    expect(states).toEqual([{ state_key: "closed", object_version: "1" }]);
  });
});
