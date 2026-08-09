import { createHash, randomUUID } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOSED_ALPHA_CHECK_CODES, type ClosedAlphaCheckCode } from "../../../src/bridge/rollout/closed-alpha-gate.js";
import {
  MySqlClosedAlphaPreflight,
  type ClosedAlphaPreflightOptions,
  type ClosedAlphaQueryExecutor,
} from "../../../src/bridge/rollout/mysql-closed-alpha-preflight.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const capabilities = JSON.stringify({ version: 1, allowed: [
  "admission", "actions", "economy.transfer", "events", "inventory.mutate", "world-drop.claim",
  "world-cells.lease", "world-cells.mutate",
] });
const observedTables = [
  "schema_migrations", "skymp_servers", "accounts", "character_wallets", "character_inventories",
  "world_zone_server_memberships", "game_connections", "character_event_streams", "bridge_snapshots",
  "outbox_events", "action_requests", "world_cell_commands", "economy_transactions",
  "economy_ledger_entries", "inventory_mutations", "inventory_ledger_entries",
] as const;

interface Fixture {
  serverId: string;
  zoneId: string;
  characterIds: [string, string];
  options: ClosedAlphaPreflightOptions;
}

let database: TestMariaDb;

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

function executor(pool: Pool, sqlLog: string[] = []): ClosedAlphaQueryExecutor {
  return {
    async execute(sql, values) {
      sqlLog.push(sql);
      const [rows, fields] = await pool.execute<RowDataPacket[]>({ sql, values });
      return [rows as Array<Record<string, unknown>>, fields];
    },
  };
}

async function seedFixture(): Promise<Fixture> {
  const serverId = randomUUID();
  const zoneId = randomUUID();
  const characterIds: [string, string] = [randomUUID(), randomUUID()];
  const now = new Date("2026-08-09T12:00:00.000Z");
  await database.pool.execute(
    `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version,
       capabilities, created_at, updated_at) VALUES (?, 'test', 'disabled', ?, 'v1', NULL, ?, ?, ?)`,
    [uuidToBuffer(serverId), `Canary ${serverId}`, capabilities, now, now],
  );
  for (const [index, characterId] of characterIds.entries()) {
    await database.pool.execute(
      `INSERT INTO accounts (
         id, email_display, email_normalized, character_name_display, character_name_normalized,
         password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready,
         whitelist_state, version, auth_version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1,
         'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(characterId), `${characterId}@example.test`, `${characterId}@example.test`,
        `Canary ${index} ${characterId}`, `canary ${index} ${characterId}`, now, now, now, now],
    );
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 1000, 1, ?, ?)",
      [uuidToBuffer(characterId), now, now],
    );
    await database.pool.execute(
      "INSERT INTO character_inventories (character_id, version, created_at, updated_at) VALUES (?, 1, ?, ?)",
      [uuidToBuffer(characterId), now, now],
    );
  }
  await database.pool.execute(
    "INSERT INTO world_zones (id, zone_key, definition_version, status, created_at, updated_at) VALUES (?, ?, 1, 'active', ?, ?)",
    [uuidToBuffer(zoneId), `zone:${zoneId}`, now, now],
  );
  await database.pool.execute(
    "INSERT INTO world_zone_server_memberships (zone_id, server_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)",
    [uuidToBuffer(zoneId), uuidToBuffer(serverId), now, now],
  );
  return {
    serverId,
    zoneId,
    characterIds,
    options: {
      canaryServerId: serverId,
      canaryCharacterIds: characterIds,
      canaryZoneId: zoneId,
      cohortBound: 2,
      maximumCohort: 25,
      maximumSnapshotBytes: 524_288,
      maximumOutboxDepth: 1_000,
      maximumOutboxAgeSeconds: 60,
      productionLike: true,
      apiOrigin: "https://api.kingdomsofveloria.com",
      redisUrl: "rediss://redis.internal.invalid:6380",
      generatedAt: "2026-08-09T12:00:00.000Z",
    },
  };
}

async function fingerprint(): Promise<string> {
  const pieces: string[] = [];
  for (const table of observedTables) {
    const [countRows] = await database.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS row_count FROM \`${table}\``);
    const [checksumRows] = await database.pool.query<RowDataPacket[]>(`CHECKSUM TABLE \`${table}\``);
    pieces.push(`${table}:${String(countRows[0]?.row_count)}:${String(checksumRows[0]?.Checksum)}`);
  }
  return createHash("sha256").update(pieces.join("\n")).digest("hex");
}

function outcome(report: Awaited<ReturnType<MySqlClosedAlphaPreflight["evaluate"]>>, code: ClosedAlphaCheckCode) {
  return report.results.find((candidate) => candidate.code === code);
}

async function evaluateReadOnly(fixture: Fixture, evaluator = new MySqlClosedAlphaPreflight(executor(database.pool))) {
  const before = await fingerprint();
  const report = await evaluator.evaluate(fixture.options);
  expect(await fingerprint()).toBe(before);
  return report;
}

async function insertAction(fixture: Fixture, state: "received" | "failed" | "completed" = "completed"): Promise<string> {
  const id = randomUUID();
  const now = new Date("2026-08-09T12:00:00.000Z");
  const completed = state === "completed";
  await database.pool.execute(
    `INSERT INTO action_requests (id, server_id, character_id, idempotency_key, request_digest,
       action_type, action_version, state, response_code, response_payload, amount_minor, correlation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'ECONOMY_TRANSFER', 1, ?, ?, ?, 10, ?, ?, ?)`,
    [uuidToBuffer(id), uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.characterIds[0]),
      uuidToBuffer(randomUUID()), Buffer.alloc(32, 1), state, completed ? "accepted" : null,
      completed ? JSON.stringify({ version: 1 }) : null, uuidToBuffer(randomUUID()), now, now],
  );
  return id;
}

describe("read-only closed-alpha MariaDB preflight", () => {
  it("runs the real migration 001-024 schema and passes a seeded disabled canary without changing it", async () => {
    const fixture = await seedFixture();
    const sql: string[] = [];
    const report = await evaluateReadOnly(fixture, new MySqlClosedAlphaPreflight(executor(database.pool, sql)));
    expect(report.status).toBe("pass");
    expect(report.results.map(({ code }) => code)).toEqual(CLOSED_ALPHA_CHECK_CODES);
    expect(report.results.every(({ status }) => status === "pass")).toBe(true);
    expect(JSON.stringify(report)).not.toContain(fixture.serverId);
    expect(JSON.stringify(report)).not.toContain(fixture.characterIds[0]);
    expect(sql.every((statement) => /^\s*\/\* closed-alpha:[a-z_]+ \*\/\s*SELECT/iu.test(statement))).toBe(true);
    expect(sql.join("\n")).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|REPLACE|CALL|LOCK|SET)\b/iu);
  });

  it("classifies real server, capability, aggregate, membership, binding, snapshot, outbox, and work failures", async () => {
    const cases: Array<[ClosedAlphaCheckCode, (fixture: Fixture) => Promise<void>, Partial<ClosedAlphaPreflightOptions>?]> = [
      ["canary_server", async (f) => { await database.pool.execute("UPDATE skymp_servers SET status = 'active' WHERE id = ?", [uuidToBuffer(f.serverId)]); }],
      ["canary_capabilities", async (f) => { await database.pool.execute("UPDATE skymp_servers SET capabilities = ? WHERE id = ?", ['{"version":1,"allowed":["*"]}', uuidToBuffer(f.serverId)]); }],
      ["canary_aggregates", async (f) => { await database.pool.execute("DELETE FROM character_inventories WHERE character_id = ?", [uuidToBuffer(f.characterIds[1])]); }],
      ["world_zone_membership", async (f) => { await database.pool.execute("UPDATE world_zone_server_memberships SET status = 'disabled' WHERE zone_id = ? AND server_id = ?", [uuidToBuffer(f.zoneId), uuidToBuffer(f.serverId)]); }],
      ["binding_conflicts", async (f) => {
        const now = new Date("2026-08-09T12:00:00.000Z");
        for (let index = 0; index < 2; index += 1) await database.pool.execute(
          `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
             world_instance, state, version, created_at, expires_at, closed_at)
           VALUES (?, ?, ?, ?, NULL, ?, NULL, 'active', 1, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 HOUR), NULL)`,
          [uuidToBuffer(randomUUID()), uuidToBuffer(f.serverId), uuidToBuffer(f.characterIds[0]),
            uuidToBuffer(f.characterIds[0]), `actor:${index}:${randomUUID()}`, now],
        );
      }],
      ["snapshot_size", async (f) => {
        const streamId = randomUUID(); const now = new Date("2026-08-09T12:00:00.000Z");
        await database.pool.execute("INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)", [uuidToBuffer(streamId), uuidToBuffer(f.characterIds[0]), now, now]);
        const payload = JSON.stringify({ version: 1, state: "x".repeat(1024) });
        await database.pool.execute("INSERT INTO bridge_snapshots (id, stream_id, snapshot_version, payload, payload_digest, created_at) VALUES (?, ?, 1, ?, ?, ?)", [uuidToBuffer(randomUUID()), uuidToBuffer(streamId), payload, Buffer.alloc(32, 2), now]);
      }, { maximumSnapshotBytes: 100 }],
      ["quarantined_outbox", async (f) => { await insertOutbox(f, "quarantined"); }],
      ["outbox_depth", async (f) => { await insertOutbox(f, "pending"); }, { maximumOutboxDepth: 0 }],
      ["outbox_age", async (f) => { await insertOutbox(f, "pending", new Date("2020-01-01T00:00:00.000Z")); }, { maximumOutboxAgeSeconds: 0 }],
      ["unfinished_work", async (f) => { await insertAction(f, "received"); }],
      ["corrupt_outcomes", async (f) => { await insertAction(f, "failed"); }],
    ];
    for (const [code, mutate, changed] of cases) {
      const fixture = await seedFixture();
      await mutate(fixture);
      fixture.options = { ...fixture.options, ...changed };
      const report = await evaluateReadOnly(fixture);
      expect(outcome(report, code)?.status, code).toBe("fail");
    }
  }, 120_000);

  it("classifies real migration-ledger and conservation corruption", async () => {
    const ledgerFixture = await seedFixture();
    await database.pool.execute("UPDATE schema_migrations SET state = 'applying', applied_at = NULL WHERE version = 24");
    try {
      expect(outcome(await evaluateReadOnly(ledgerFixture), "migration_ledger")?.status).toBe("fail");
    } finally {
      await database.pool.execute("UPDATE schema_migrations SET state = 'applied', applied_at = UTC_TIMESTAMP(6) WHERE version = 24");
    }

    const economyFixture = await seedFixture();
    const actionId = await insertAction(economyFixture);
    await database.pool.execute(
      "INSERT INTO economy_transactions (id, action_request_id, source_character_id, target_character_id, amount_minor, correlation_id, created_at) VALUES (?, ?, ?, ?, 10, ?, ?)",
      [uuidToBuffer(randomUUID()), uuidToBuffer(actionId), uuidToBuffer(economyFixture.characterIds[0]),
        uuidToBuffer(economyFixture.characterIds[1]), uuidToBuffer(randomUUID()), new Date("2026-08-09T12:00:00.000Z")],
    );
    expect(outcome(await evaluateReadOnly(economyFixture), "economy_conservation")?.status).toBe("fail");

    const inventoryFixture = await seedFixture();
    const inventoryActionId = await insertAction(inventoryFixture);
    const itemId = randomUUID(); const dropId = randomUUID(); const now = new Date("2026-08-09T12:00:00.000Z");
    await database.pool.execute("INSERT INTO item_definitions (id, form_key, metadata_json, metadata_sha256, created_at, updated_at) VALUES (?, ?, '{}', ?, ?, ?)", [uuidToBuffer(itemId), `item:${itemId}`, Buffer.alloc(32, 3), now, now]);
    await database.pool.execute(`INSERT INTO world_drops (id, server_id, world_instance, item_definition_id, quantity, state, dropped_by_character_id, claimed_by_character_id, created_at, claimed_at, updated_at, version)
      VALUES (?, ?, 'world:test', ?, 1, 'available', ?, NULL, ?, NULL, ?, 1)`, [uuidToBuffer(dropId), uuidToBuffer(inventoryFixture.serverId), uuidToBuffer(itemId), uuidToBuffer(inventoryFixture.characterIds[0]), now, now]);
    await database.pool.execute(`INSERT INTO inventory_mutations (id, action_request_id, mutation_kind, character_id, item_definition_id, drop_id, quantity, correlation_id, created_at)
      VALUES (?, ?, 'DROP', ?, ?, ?, 1, ?, ?)`, [uuidToBuffer(randomUUID()), uuidToBuffer(inventoryActionId), uuidToBuffer(inventoryFixture.characterIds[0]), uuidToBuffer(itemId), uuidToBuffer(dropId), uuidToBuffer(randomUUID()), now]);
    expect(outcome(await evaluateReadOnly(inventoryFixture), "inventory_conservation")?.status).toBe("fail");
  }, 60_000);

  it("fails configuration and injected real-query errors closed without leaking the cause or writing", async () => {
    const fixture = await seedFixture();
    expect(outcome(await evaluateReadOnly({ ...fixture, options: { ...fixture.options, apiOrigin: "http://unsafe.invalid" } }), "transport_security")?.status).toBe("fail");
    expect(outcome(await evaluateReadOnly({ ...fixture, options: { ...fixture.options, cohortBound: 3 } }), "cohort_bound")?.status).toBe("fail");
    const before = await fingerprint();
    const real = executor(database.pool);
    const failing: ClosedAlphaQueryExecutor = {
      execute: async (sql, values) => {
        if (sql.includes("closed-alpha:outbox_age")) throw new Error(`database exploded for ${fixture.serverId}`);
        return real.execute(sql, values);
      },
    };
    await expect(new MySqlClosedAlphaPreflight(failing).evaluate(fixture.options))
      .rejects.toThrow("closed_alpha_preflight_unavailable");
    expect(await fingerprint()).toBe(before);
  });
});

async function insertOutbox(fixture: Fixture, state: "pending" | "quarantined", createdAt = new Date("2026-08-09T12:00:00.000Z")): Promise<void> {
  const streamId = randomUUID();
  await database.pool.execute("INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 2, ?, ?)", [uuidToBuffer(streamId), uuidToBuffer(fixture.characterIds[0]), createdAt, createdAt]);
  await database.pool.execute(`INSERT INTO outbox_events (id, stream_id, sequence_number, event_type, schema_version, payload, payload_digest, event_key_version, event_mac, delivery_state, available_at,
      delivery_lease_owner, delivery_lease_token, delivery_lease_expires_at, delivery_attempts, quarantined_at, correlation_id, created_at)
    VALUES (?, ?, 1, 'canary.test', 1, '{"version":1}', ?, 'v1', ?, ?, ?, NULL, NULL, NULL, 0, ?, ?, ?)`,
  [uuidToBuffer(randomUUID()), uuidToBuffer(streamId), Buffer.alloc(32, 4), Buffer.alloc(32, 5), state, createdAt,
    state === "quarantined" ? createdAt : null, uuidToBuffer(randomUUID()), createdAt]);
}
