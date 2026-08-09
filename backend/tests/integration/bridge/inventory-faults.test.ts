import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActionRegistry } from "../../../src/bridge/actions/action-registry.js";
import { MySqlSkyMpActionService } from "../../../src/bridge/actions/execute-action.js";
import { createInventoryDropRegistration } from "../../../src/bridge/actions/inventory-drop.js";
import { createWorldDropClaimRegistration } from "../../../src/bridge/actions/world-drop-claim.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import {
  createInventoryFixture,
  inventoryChannelKeys,
  inventoryEnvelope,
  InventoryRateStore,
  InventoryRedis,
  inventoryNow,
  inventoryServer,
  inventoryService,
  inventoryUuid,
  type InventoryFixture,
} from "../../helpers/inventory.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;

type Fault = "stack" | "inventory" | "drop" | "mutation" | "ledger" | "audit" | "sequence" | "event" | "completion";

function sqlFault(sql: string): Fault | undefined {
  const normalized = sql.replace(/\s+/gu, " ").trim();
  if (normalized.startsWith("UPDATE character_inventory_stacks SET")
    || normalized.startsWith("DELETE FROM character_inventory_stacks")
    || normalized.startsWith("INSERT INTO character_inventory_stacks")) return "stack";
  if (normalized.startsWith("UPDATE character_inventories SET")) return "inventory";
  if (normalized.startsWith("INSERT INTO world_drops") || normalized.startsWith("UPDATE world_drops SET")) return "drop";
  if (normalized.startsWith("INSERT INTO inventory_mutations")) return "mutation";
  if (normalized.startsWith("INSERT INTO inventory_ledger_entries")) return "ledger";
  if (normalized.startsWith("INSERT INTO gameplay_audit")) return "audit";
  if (normalized.startsWith("UPDATE character_event_streams SET next_sequence")) return "sequence";
  if (normalized.startsWith("INSERT INTO outbox_events")) return "event";
  if (normalized.startsWith("UPDATE action_requests SET state")) return "completion";
  return undefined;
}

function poolWithFault(point: { operation: Fault; occurrence: number }): { pool: Pool; wasInjected(): boolean } {
  let occurrences = 0;
  let injected = false;
  const pool = {
    execute: (...args: unknown[]) => database.pool.execute(...args as [string, unknown[]]),
    async getConnection() {
      const connection = await database.pool.getConnection();
      return new Proxy(connection, {
        get(target, property, receiver) {
          const member = Reflect.get(target, property, receiver);
          if (property === "execute" && typeof member === "function") {
            return async (sql: string, values?: unknown[]) => {
              if (sqlFault(sql) === point.operation && ++occurrences === point.occurrence) {
                injected = true;
                throw new Error(`synthetic_inventory_${point.operation}_${point.occurrence}`);
              }
              return await Reflect.apply(member, target, [sql, values]);
            };
          }
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    },
  } as unknown as Pool;
  return { pool, wasInjected: () => injected };
}

function service(transactionPool: Pool, channelKeys = inventoryChannelKeys) {
  const dependencies = {
    pool: database.pool,
    clock: { now: () => new Date(inventoryNow) },
    random: { bytes: (length: number) => Buffer.alloc(length, 0x49), uuidV7: inventoryUuid },
    channelKeys,
  };
  return new MySqlSkyMpActionService({
    ...dependencies,
    pool: transactionPool,
    redis: new InventoryRedis(),
    rateLimitStore: new InventoryRateStore(),
    registry: new ActionRegistry([
      createInventoryDropRegistration(dependencies),
      createWorldDropClaimRegistration(dependencies),
    ]),
  });
}

async function rollbackState(fixture: InventoryFixture, request: { idempotencyKey: string; correlationId: string }) {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
      (SELECT quantity FROM character_inventory_stacks WHERE id = ?) AS source_quantity,
      (SELECT version FROM character_inventories WHERE character_id = ?) AS source_version,
      (SELECT COUNT(*) FROM world_drops WHERE item_definition_id = ?) AS drop_count,
      (SELECT COALESCE(SUM(state = 'claimed'), 0) FROM world_drops WHERE item_definition_id = ?) AS claimed_count,
      (SELECT COUNT(*) FROM inventory_mutations WHERE correlation_id = ?) AS mutation_count,
      (SELECT COUNT(*) FROM inventory_ledger_entries le JOIN inventory_mutations im ON im.id = le.mutation_id WHERE im.correlation_id = ?) AS ledger_count,
      (SELECT COUNT(*) FROM gameplay_audit WHERE correlation_id = ?) AS audit_count,
      (SELECT COUNT(*) FROM action_requests WHERE server_id = ? AND idempotency_key = ?) AS action_count,
      (SELECT COUNT(*) FROM outbox_events WHERE correlation_id = ?) AS event_count,
      (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS source_sequence,
      (SELECT COUNT(*) FROM security_nonces WHERE server_id = ?) AS nonce_count`,
    [uuidToBuffer(fixture.stackId), uuidToBuffer(fixture.source.id), uuidToBuffer(fixture.itemDefinitionId),
      uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(request.correlationId), uuidToBuffer(request.correlationId),
      uuidToBuffer(request.correlationId), uuidToBuffer(fixture.serverId), uuidToBuffer(request.idempotencyKey),
      uuidToBuffer(request.correlationId), uuidToBuffer(fixture.source.streamId), uuidToBuffer(fixture.serverId)],
  );
  return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([key, value]) => [key, value === null ? null : String(value)]));
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("inventory transactional fault injection", () => {
  it.each([
    ["stack change", "stack", 1],
    ["inventory version change", "inventory", 1],
    ["drop creation", "drop", 1],
    ["mutation header", "mutation", 1],
    ["second ledger entry", "ledger", 2],
    ["second audit entry", "audit", 2],
    ["stream sequence reservation", "sequence", 1],
    ["second outbox event", "event", 2],
    ["durable outcome completion", "completion", 1],
  ] as const)("rolls back stack, drop, ledger, audit, event, outcome, and nonce when %s fails", async (_label, operation, occurrence) => {
    const fixture = await createInventoryFixture(database.pool);
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "3",
    });
    const injected = poolWithFault({ operation, occurrence });
    const before = await rollbackState(fixture, request);

    await expect(service(injected.pool).execute({
      envelope: request,
      server: inventoryServer(fixture, request, `inventory-fault-${operation}-${occurrence}`),
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(injected.wasInjected()).toBe(true);
    expect(await rollbackState(fixture, request)).toEqual(before);
  }, 30_000);

  it("rolls back every durable surface when inventory event signing fails", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "3",
    });
    const before = await rollbackState(fixture, request);
    const failingKeys = { getChannelKeys: async (): Promise<never> => { throw new Error("synthetic_signing_failure"); } };
    await expect(service(database.pool, failingKeys).execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-signing-fault"),
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(await rollbackState(fixture, request)).toEqual(before);
  }, 30_000);

  it("restores an available drop when a claimant stack insert fails after the drop update", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    const dropped = await inventoryService(database.pool).service.execute({
      envelope: dropRequest,
      server: inventoryServer(fixture, dropRequest, "inventory-claim-fault-setup"),
    });
    const dropId = (JSON.parse(dropped.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;
    const claimant = fixture.claimants[0]!;
    const request = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId });
    const injected = poolWithFault({ operation: "stack", occurrence: 1 });

    await expect(service(injected.pool).execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-claim-stack-fault"),
    })).rejects.toMatchObject({ code: "temporarily_unavailable" });
    expect(injected.wasInjected()).toBe(true);
    const [rows] = await database.pool.execute<RowDataPacket[]>(
      `SELECT state, version, claimed_by_character_id, claimed_at,
        (SELECT COUNT(*) FROM character_inventory_stacks WHERE character_id = ?) AS claimant_stacks,
        (SELECT COUNT(*) FROM inventory_mutations WHERE correlation_id = ?) AS claim_mutations
       FROM world_drops WHERE id = ?`,
      [uuidToBuffer(claimant.id), uuidToBuffer(request.correlationId), uuidToBuffer(dropId)],
    );
    expect(rows[0]).toMatchObject({
      state: "available", version: "1", claimed_by_character_id: null, claimed_at: null,
      claimant_stacks: "0", claim_mutations: "0",
    });
  }, 30_000);
});
