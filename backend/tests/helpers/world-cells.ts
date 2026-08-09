import type { Pool } from "mysql2/promise";

export function worldCellUuid(value: string): Buffer {
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

export interface ProvisionedWorldCellFixture {
  serverId: string;
  zoneId: string;
  zoneKey: string;
  cellId: string;
  cellKey: string;
  objectDefinitionIds: readonly [string, string];
}

export async function provisionWorldCell(
  pool: Pool,
  fixture: ProvisionedWorldCellFixture,
  capabilities: readonly string[] = ["world-cells.lease", "world-cells.mutate"],
): Promise<void> {
  const at = new Date("2026-08-09T00:00:00.000Z");
  await pool.execute(
    `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
     VALUES (?, 'test', 'active', 'world-cell-fixture', 'v1', ?, ?, ?)`,
    [worldCellUuid(fixture.serverId), JSON.stringify({ version: 1, allowed: capabilities }), at, at],
  );
  await pool.execute(
    `INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at)
     VALUES (?, ?, 3, 'active', ?, ?)`,
    [worldCellUuid(fixture.zoneId), fixture.zoneKey, at, at],
  );
  await pool.execute(
    `INSERT INTO world_cells (id, zone_id, cell_key, definition_version, status, created_at, updated_at)
     VALUES (?, ?, ?, 5, 'active', ?, ?)`,
    [worldCellUuid(fixture.cellId), worldCellUuid(fixture.zoneId), fixture.cellKey, at, at],
  );
  await pool.execute(
    `INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at)
     VALUES (?, ?, 'active', ?, ?)`,
    [worldCellUuid(fixture.zoneId), worldCellUuid(fixture.serverId), at, at],
  );
  await pool.execute("INSERT INTO world_cell_states (cell_id, revision, created_at, updated_at) VALUES (?, 0, ?, ?)", [worldCellUuid(fixture.cellId), at, at]);
  for (const [index, objectDefinitionId] of fixture.objectDefinitionIds.entries()) {
    const objectKey = `object-${index + 1}`;
    await pool.execute(
      `INSERT INTO world_object_definitions (id, cell_id, object_key, definition_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [worldCellUuid(objectDefinitionId), worldCellUuid(fixture.cellId), objectKey, index + 7, at, at],
    );
    for (const stateKey of ["closed", "open"] as const) {
      await pool.execute(
        "INSERT INTO world_object_allowed_states (object_definition_id, state_key, created_at) VALUES (?, ?, ?)",
        [worldCellUuid(objectDefinitionId), stateKey, at],
      );
    }
    await pool.execute(
      `INSERT INTO world_object_states (object_definition_id, cell_id, state_key, object_version, created_at, updated_at)
       VALUES (?, ?, 'closed', 1, ?, ?)`,
      [worldCellUuid(objectDefinitionId), worldCellUuid(fixture.cellId), at, at],
    );
  }
}
