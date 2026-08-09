import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../src/db/migrate.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import {
  createInventoryFixture,
  inventoryEnvelope,
  InventoryRateStore,
  InventoryRedis,
  inventoryServer,
  inventoryService,
  type InventoryFixture,
} from "../../helpers/inventory.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;

async function createDrop(fixture: InventoryFixture, quantity: string, nonce: string) {
  const executor = inventoryService(database.pool).service;
  const request = inventoryEnvelope(fixture, fixture.source, {
    actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity,
  });
  const response = await executor.execute({ envelope: request, server: inventoryServer(fixture, request, nonce) });
  return (JSON.parse(response.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;
}

async function conservedState(fixture: InventoryFixture) {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
      (SELECT COALESCE(SUM(quantity), 0) FROM character_inventory_stacks WHERE item_definition_id = ?) AS character_quantity,
      (SELECT COALESCE(SUM(quantity), 0) FROM world_drops WHERE item_definition_id = ? AND state = 'available') AS available_quantity,
      (SELECT COUNT(*) FROM inventory_mutations WHERE item_definition_id = ? AND mutation_kind = 'CLAIM') AS claim_mutations,
      (SELECT COUNT(*) FROM inventory_ledger_entries le JOIN inventory_mutations im ON im.id = le.mutation_id WHERE im.item_definition_id = ? AND im.mutation_kind = 'CLAIM') AS claim_ledger_entries,
      (SELECT COALESCE(SUM(le.quantity_delta), 0) FROM inventory_ledger_entries le JOIN inventory_mutations im ON im.id = le.mutation_id WHERE im.item_definition_id = ?) AS ledger_sum,
      (SELECT COUNT(*) FROM outbox_events oe JOIN character_event_streams ces ON ces.id = oe.stream_id
        WHERE ces.character_id IN (${fixture.claimants.map(() => "?").join(",")})) AS claimant_events`,
    [uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.itemDefinitionId),
      uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.itemDefinitionId),
      ...fixture.claimants.map((claimant) => uuidToBuffer(claimant.id))],
  );
  return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([key, value]) => [key, String(value)]));
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("world-drop claim concurrency", () => {
  it("accepts exactly one of 25 independent claims and durably replays every outcome without another mutation", async () => {
    const fixture = await createInventoryFixture(database.pool, { claimantCount: 25 });
    const dropId = await createDrop(fixture, "6", "inventory-concurrent-drop");
    const redis = new InventoryRedis();
    const rate = new InventoryRateStore();
    const executor = inventoryService(database.pool, redis, rate).service;
    const requests = fixture.claimants.map((claimant) => inventoryEnvelope(
      fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId },
    ));

    const first = await Promise.all(requests.map(async (request, index) => await executor.execute({
      envelope: request,
      server: inventoryServer(fixture, request, `inventory-concurrent-claim-${String(index).padStart(2, "0")}`),
    })));
    const codes = first.map((outcome) => (JSON.parse(outcome.body.toString("utf8")) as { code: string }).code);
    expect(codes.filter((code) => code === "accepted")).toHaveLength(1);
    expect(codes.filter((code) => code === "drop_unavailable")).toHaveLength(24);
    expect(await conservedState(fixture)).toMatchObject({
      character_quantity: "10", available_quantity: "0", claim_mutations: "1",
      claim_ledger_entries: "2", ledger_sum: "0", claimant_events: "51",
    });

    redis.values.clear();
    const replayed = await Promise.all(requests.map(async (request, index) => await executor.execute({
      envelope: request,
      server: inventoryServer(fixture, request, `inventory-concurrent-replay-${String(index).padStart(2, "0")}`),
    })));
    expect(replayed.every((outcome) => outcome.replayed)).toBe(true);
    expect(replayed.map((outcome) => outcome.body)).toEqual(first.map((outcome) => outcome.body));
    expect(rate.mutationCalls).toBe(25);
    expect(await conservedState(fixture)).toMatchObject({
      character_quantity: "10", available_quantity: "0", claim_mutations: "1",
      claim_ledger_entries: "2", ledger_sum: "0", claimant_events: "51",
    });
  }, 60_000);

  it("uses one lock order across opposing claimant/drop contention without deadlock or partial outcomes", async () => {
    const fixture = await createInventoryFixture(database.pool, { initialQuantity: 8n, claimantCount: 2 });
    const dropIds: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      dropIds.push(await createDrop(fixture, "1", `inventory-lock-order-drop-${index}`));
    }
    const executor = inventoryService(database.pool).service;
    const submissions = dropIds.flatMap((dropId, dropIndex) => fixture.claimants.map((claimant, claimantIndex) => {
      const request = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId });
      return executor.execute({
        envelope: request,
        server: inventoryServer(fixture, request, `inventory-lock-order-${dropIndex}-${claimantIndex}`),
      });
    }));

    const results = await Promise.all(submissions);
    const codes = results.map((outcome) => (JSON.parse(outcome.body.toString("utf8")) as { code: string }).code);
    expect(codes.filter((code) => code === "accepted")).toHaveLength(4);
    expect(codes.filter((code) => code === "drop_unavailable")).toHaveLength(4);
    expect(await conservedState(fixture)).toMatchObject({
      character_quantity: "8", available_quantity: "0", claim_mutations: "4",
      claim_ledger_entries: "8", ledger_sum: "0", claimant_events: "20",
    });
  }, 60_000);
});
