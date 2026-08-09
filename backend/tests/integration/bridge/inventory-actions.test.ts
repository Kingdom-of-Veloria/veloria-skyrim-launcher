import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyAuthoritativeEventV1 } from "../../../src/bridge/events/event-mac.js";
import type { AuthoritativeEventV1 } from "../../../src/bridge/events/event-contract.js";
import { MySqlInventorySnapshotMaterializer } from "../../../src/bridge/events/inventory-snapshot.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  SnapshotMacVerifier,
} from "../../../src/bridge/events/snapshot-provider.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { bufferToUuid, uuidToBuffer } from "../../../src/db/uuid.js";
import {
  createInventoryFixture,
  inventoryChannelKeys,
  inventoryEnvelope,
  InventoryRateStore,
  InventoryRedis,
  inventoryServer,
  inventoryService,
  inventoryNow,
  inventoryUuid,
  type InventoryFixture,
} from "../../helpers/inventory.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

let database: TestMariaDb;

async function state(fixture: InventoryFixture) {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT
      (SELECT quantity FROM character_inventory_stacks WHERE id = ?) AS source_quantity,
      (SELECT version FROM character_inventories WHERE character_id = ?) AS source_version,
      (SELECT COALESCE(SUM(quantity), 0) FROM character_inventory_stacks WHERE item_definition_id = ?) AS character_quantity,
      (SELECT COALESCE(SUM(quantity), 0) FROM world_drops WHERE item_definition_id = ? AND state = 'available') AS available_quantity,
      (SELECT COUNT(*) FROM inventory_mutations WHERE item_definition_id = ?) AS mutation_count,
      (SELECT COUNT(*) FROM inventory_ledger_entries le JOIN inventory_mutations im ON im.id = le.mutation_id WHERE im.item_definition_id = ?) AS ledger_count,
      (SELECT COALESCE(SUM(le.quantity_delta), 0) FROM inventory_ledger_entries le JOIN inventory_mutations im ON im.id = le.mutation_id WHERE im.item_definition_id = ?) AS ledger_sum,
      (SELECT COUNT(*) FROM gameplay_audit WHERE server_id = ?) AS audit_count,
      (SELECT COUNT(*) FROM outbox_events WHERE stream_id IN (?, ?)) AS event_count,
      (SELECT next_sequence FROM character_event_streams WHERE id = ?) AS source_next_sequence`,
    [uuidToBuffer(fixture.stackId), uuidToBuffer(fixture.source.id), uuidToBuffer(fixture.itemDefinitionId),
      uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.itemDefinitionId),
      uuidToBuffer(fixture.itemDefinitionId), uuidToBuffer(fixture.serverId), uuidToBuffer(fixture.source.streamId),
      uuidToBuffer(fixture.claimants[0]!.streamId), uuidToBuffer(fixture.source.streamId)],
  );
  return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([key, value]) => [key, value === null ? null : String(value)]));
}

async function outboxEvents(streamId: string): Promise<AuthoritativeEventV1[]> {
  const [rows] = await database.pool.execute<RowDataPacket[]>(
    `SELECT id, stream_id, sequence_number, event_type, schema_version, payload,
       payload_digest, event_key_version, event_mac, created_at
     FROM outbox_events WHERE stream_id = ? ORDER BY sequence_number`,
    [uuidToBuffer(streamId)],
  );
  return rows.map((row) => ({
    eventId: bufferToUuid(row.id as Uint8Array),
    streamId: bufferToUuid(row.stream_id as Uint8Array),
    sequence: String(row.sequence_number),
    schemaVersion: Number(row.schema_version) as 1,
    eventType: String(row.event_type),
    createdAt: (row.created_at as Date).toISOString(),
    payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
    payloadSha256: Buffer.from(row.payload_digest as Uint8Array).toString("hex"),
    keyVersion: String(row.event_key_version),
    mac: Buffer.from(row.event_mac as Uint8Array).toString("base64url"),
  } as AuthoritativeEventV1));
}

async function waitForWalletLock(characterId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const probe = await database.pool.getConnection();
    try {
      await probe.beginTransaction();
      await probe.execute(
        "SELECT character_id FROM character_wallets WHERE character_id = ? FOR UPDATE NOWAIT",
        [uuidToBuffer(characterId)],
      );
      await probe.rollback();
    } catch (error) {
      await probe.rollback().catch(() => {});
      probe.release();
      if (typeof error !== "object" || error === null || !("code" in error)
        || error.code !== "ER_LOCK_WAIT_TIMEOUT") throw error;
      return;
    }
    probe.release();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("expected_wallet_lock_not_observed");
}

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("atomic authoritative inventory actions", () => {
  it("partially drops once, conserves quantity, emits signed absolute events, and replays after response/Redis loss", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const redis = new InventoryRedis();
    const rate = new InventoryRateStore();
    const executor = inventoryService(database.pool, redis, rate).service;
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });

    const first = await executor.execute({ envelope: request, server: inventoryServer(fixture, request, "inventory-drop-first") });
    redis.values.clear();
    redis.unavailable = true;
    const replay = await executor.execute({ envelope: request, server: inventoryServer(fixture, request, "inventory-drop-replay") });

    expect(first).toMatchObject({ replayed: false, statusCode: 200 });
    expect(replay).toMatchObject({ replayed: true, statusCode: 200 });
    expect(replay.body).toEqual(first.body);
    expect(rate.mutationCalls).toBe(1);
    expect(await state(fixture)).toMatchObject({
      source_quantity: "8", source_version: "2", character_quantity: "8", available_quantity: "2",
      mutation_count: "1", ledger_count: "2", ledger_sum: "0", audit_count: "2", event_count: "3",
      source_next_sequence: "3",
    });
    const events = await outboxEvents(fixture.source.streamId);
    expect(events.map((event) => [event.eventType, event.sequence])).toEqual([
      ["inventory.stack.changed.v1", "1"], ["inventory.world-drop.changed.v1", "2"],
    ]);
    for (const event of events) await expect(verifyAuthoritativeEventV1(event, inventoryChannelKeys)).resolves.toBe(true);
    expect(events[0]!.payload).toMatchObject({ quantity: "8", inventoryVersion: "2" });
    expect(events[1]!.payload).toMatchObject({ quantity: "2", state: "available", dropVersion: "1" });
  }, 30_000);

  it("deletes a fully dropped stack without losing its quantity", async () => {
    const fixture = await createInventoryFixture(database.pool, { initialQuantity: 4n });
    const executor = inventoryService(database.pool).service;
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "4",
    });
    const result = await executor.execute({ envelope: request, server: inventoryServer(fixture, request, "inventory-full-drop") });

    expect(JSON.parse(result.body.toString("utf8"))).toMatchObject({
      code: "accepted", result: { quantity: "4", remainingQuantity: "0", inventoryVersion: "2" },
    });
    expect(await state(fixture)).toMatchObject({
      source_quantity: null, character_quantity: "0", available_quantity: "4", ledger_sum: "0",
    });
  }, 30_000);

  it("claims one available drop into the retained character and conserves the item across both mutations", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const executor = inventoryService(database.pool).service;
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "3",
    });
    const dropped = await executor.execute({ envelope: dropRequest, server: inventoryServer(fixture, dropRequest, "inventory-before-claim") });
    const dropId = (JSON.parse(dropped.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;
    const claimant = fixture.claimants[0]!;
    const claimRequest = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId });
    const claimed = await executor.execute({ envelope: claimRequest, server: inventoryServer(fixture, claimRequest, "inventory-claim") });

    expect(JSON.parse(claimed.body.toString("utf8"))).toMatchObject({
      code: "accepted", result: { dropId, quantity: "3", stackQuantity: "3", inventoryVersion: "2" },
    });
    expect(await state(fixture)).toMatchObject({
      source_quantity: "7", character_quantity: "10", available_quantity: "0",
      mutation_count: "2", ledger_count: "4", ledger_sum: "0", audit_count: "4", event_count: "6",
    });
    const [drops] = await database.pool.execute<RowDataPacket[]>(
      "SELECT state, version, claimed_by_character_id FROM world_drops WHERE id = ?",
      [uuidToBuffer(dropId)],
    );
    expect(drops[0]).toMatchObject({ state: "claimed", version: "2" });
    expect(bufferToUuid(drops[0]!.claimed_by_character_id as Uint8Array)).toBe(claimant.id);
  }, 30_000);

  it("fans world-drop state only to active authenticated bindings in the same server and world", async () => {
    const fixture = await createInventoryFixture(database.pool, { claimantCount: 3 });
    const sameWorld = fixture.claimants[0]!;
    const crossWorld = fixture.claimants[1]!;
    const crossServer = fixture.claimants[2]!;
    await database.pool.execute(
      "UPDATE game_connections SET world_instance = ? WHERE id IN (?, ?)",
      [fixture.worldInstance, uuidToBuffer(fixture.source.bindingId), uuidToBuffer(sameWorld.bindingId)],
    );
    await database.pool.execute(
      "UPDATE game_connections SET world_instance = ? WHERE id = ?",
      ["world:test:other", uuidToBuffer(crossWorld.bindingId)],
    );
    await database.pool.execute(
      "UPDATE game_connections SET server_id = ?, world_instance = ? WHERE id = ?",
      [uuidToBuffer(fixture.wrongServerId), fixture.worldInstance, uuidToBuffer(crossServer.bindingId)],
    );
    const executor = inventoryService(database.pool).service;
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    const dropped = await executor.execute({
      envelope: dropRequest,
      server: inventoryServer(fixture, dropRequest, "inventory-fanout-drop"),
    });
    const dropId = (JSON.parse(dropped.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;

    expect((await outboxEvents(sameWorld.streamId)).map((event) => [event.eventType, event.payload])).toEqual([
      ["inventory.world-drop.changed.v1", expect.objectContaining({
        characterId: sameWorld.id, dropId, state: "available", dropVersion: "1",
      })],
    ]);
    expect(await outboxEvents(crossWorld.streamId)).toEqual([]);
    expect(await outboxEvents(crossServer.streamId)).toEqual([]);

    const claimRequest = inventoryEnvelope(fixture, sameWorld, { actionType: "inventory.claim-drop.v1", dropId });
    await executor.execute({
      envelope: claimRequest,
      server: inventoryServer(fixture, claimRequest, "inventory-fanout-claim"),
    });
    expect((await outboxEvents(fixture.source.streamId)).map((event) => [event.eventType, event.payload.state])).toEqual([
      ["inventory.stack.changed.v1", undefined],
      ["inventory.world-drop.changed.v1", "available"],
      ["inventory.world-drop.changed.v1", "claimed"],
    ]);
    expect((await outboxEvents(sameWorld.streamId)).map((event) => [event.eventType, event.payload.state])).toEqual([
      ["inventory.world-drop.changed.v1", "available"],
      ["inventory.stack.changed.v1", undefined],
      ["inventory.world-drop.changed.v1", "claimed"],
    ]);
    expect(await outboxEvents(crossWorld.streamId)).toEqual([]);
    expect(await outboxEvents(crossServer.streamId)).toEqual([]);
  }, 30_000);

  it("fans the first drop to a passive binding whose world was established by a normal observation", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const passive = fixture.claimants[0]!;
    await database.pool.execute(
      "UPDATE game_connections SET world_instance = NULL WHERE id = ?",
      [uuidToBuffer(passive.bindingId)],
    );
    const executor = inventoryService(database.pool).service;
    const observation = {
      contractVersion: 1 as const,
      actionVersion: 1 as const,
      bindingId: passive.bindingId,
      idempotencyKey: inventoryUuid(),
      correlationId: inventoryUuid(),
      actionType: "bridge.observation.v1" as const,
      targets: [{ type: "actor" as const, reference: passive.actorReference }],
      observation: {
        actorReference: passive.actorReference,
        worldInstance: fixture.worldInstance,
        observedAt: inventoryNow.toISOString(),
      },
      intent: { observationKind: "presence" as const },
    };
    await executor.execute({
      envelope: observation,
      server: inventoryServer(fixture, observation, "inventory-passive-observation"),
    });
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    await executor.execute({
      envelope: dropRequest,
      server: inventoryServer(fixture, dropRequest, "inventory-passive-fanout-drop"),
    });

    expect((await outboxEvents(passive.streamId)).map((event) => event.eventType)).toEqual([
      "bridge.observation.accepted.v1",
      "inventory.world-drop.changed.v1",
    ]);
  }, 30_000);

  it("durably rejects a wrong-world claim and conflicts different-digest idempotency reuse without mutation", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const executor = inventoryService(database.pool).service;
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    const dropped = await executor.execute({ envelope: dropRequest, server: inventoryServer(fixture, dropRequest, "inventory-wrong-world-drop") });
    const dropId = (JSON.parse(dropped.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;
    const claimant = fixture.claimants[0]!;
    const idempotencyKey = inventoryUuid();
    const correlationId = inventoryUuid();
    const rejectedRequest = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId }, {
      idempotencyKey, correlationId, worldInstance: "world:test:wrong",
    });
    const rejected = await executor.execute({ envelope: rejectedRequest, server: inventoryServer(fixture, rejectedRequest, "inventory-wrong-world-claim") });
    expect(JSON.parse(rejected.body.toString("utf8"))).toMatchObject({ code: "drop_unavailable", result: {} });

    const conflictRequest = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId }, {
      idempotencyKey, correlationId, worldInstance: fixture.worldInstance,
    });
    await expect(executor.execute({
      envelope: conflictRequest,
      server: inventoryServer(fixture, conflictRequest, "inventory-digest-conflict"),
    })).rejects.toMatchObject({ code: "conflict" });
    expect(await state(fixture)).toMatchObject({ mutation_count: "1", ledger_count: "2", available_quantity: "2", event_count: "3" });
  }, 30_000);

  it.each([
    ["forged actor", async (fixture: InventoryFixture) => ({ actorReference: fixture.claimants[0]!.actorReference })],
    ["cloned binding identity", async (fixture: InventoryFixture) => ({ bindingId: fixture.claimants[0]!.bindingId })],
    ["expired binding", async (fixture: InventoryFixture) => {
      await database.pool.execute("UPDATE game_connections SET expires_at = ? WHERE id = ?", [
        new Date("2026-08-05T11:59:59.000Z"), uuidToBuffer(fixture.source.bindingId),
      ]);
      return {};
    }],
  ] as const)("fails a %s authority request before any item mutation", async (_label, arrange) => {
    const fixture = await createInventoryFixture(database.pool);
    const overrides = await arrange(fixture);
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "1",
    }, overrides);
    await expect(inventoryService(database.pool).service.execute({
      envelope: request,
      server: inventoryServer(fixture, request, `inventory-authority-${String(_label).replaceAll(" ", "-")}`),
    })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await state(fixture)).toMatchObject({
      source_quantity: "10", source_version: "1", mutation_count: "0", ledger_count: "0", event_count: "0",
    });
  }, 30_000);

  it("hides a cross-server drop behind the durable drop_unavailable outcome", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const executor = inventoryService(database.pool).service;
    const dropRequest = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    const dropped = await executor.execute({ envelope: dropRequest, server: inventoryServer(fixture, dropRequest, "inventory-cross-server-drop") });
    const dropId = (JSON.parse(dropped.body.toString("utf8")) as { result: { dropId: string } }).result.dropId;
    const claimant = fixture.claimants[0]!;
    await database.pool.execute("UPDATE game_connections SET server_id = ? WHERE id = ?", [
      uuidToBuffer(fixture.wrongServerId), uuidToBuffer(claimant.bindingId),
    ]);
    const claimRequest = inventoryEnvelope(fixture, claimant, { actionType: "inventory.claim-drop.v1", dropId });
    const rejected = await executor.execute({
      envelope: claimRequest,
      server: inventoryServer(fixture, claimRequest, "inventory-cross-server-claim", undefined, fixture.wrongServerId),
    });
    expect(JSON.parse(rejected.body.toString("utf8"))).toMatchObject({ code: "drop_unavailable", result: {} });
    expect(await state(fixture)).toMatchObject({ mutation_count: "1", available_quantity: "2", event_count: "3" });
  }, 30_000);

  it("requires the inventory mutation capability before entering a transaction", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "1",
    });
    await expect(inventoryService(database.pool).service.execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-capability-denied", ["actions"]),
    })).rejects.toMatchObject({ code: "permission_denied" });
    expect(await state(fixture)).toMatchObject({ mutation_count: "0", event_count: "0" });
  }, 30_000);

  it("materializes and recovers a signed canonical absolute inventory snapshot", async () => {
    const fixture = await createInventoryFixture(database.pool);
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    await inventoryService(database.pool).service.execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-snapshot-drop"),
    });
    const repository = new MySqlSnapshotRepository(database.pool, inventoryChannelKeys);
    const materializer = new MySqlInventorySnapshotMaterializer({
      pool: database.pool,
      repository,
      clock: { now: () => new Date(inventoryNow) },
      random: { uuidV7: inventoryUuid },
    });
    const created = await materializer.materialize({ streamId: fixture.source.streamId });

    expect(created.payload).toMatchObject({
      snapshotType: "inventory.snapshot.v1", characterId: fixture.source.id,
      inventoryVersion: "2", streamSequence: "2",
      stacks: [{ stackId: fixture.stackId, itemDefinitionId: fixture.itemDefinitionId, quantity: "8" }],
    });
    await expect(new SnapshotMacVerifier(inventoryChannelKeys).verify(created)).resolves.toBe(true);
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      replay: new MySqlSnapshotReplay(database.pool),
      verifier: new SnapshotMacVerifier(inventoryChannelKeys),
      clock: { now: () => new Date(inventoryNow) },
      random: { uuidV7: inventoryUuid },
    });
    await expect(provider.recover({
      serverId: fixture.serverId,
      streamId: fixture.source.streamId,
      expectedSequence: "1",
    })).resolves.toMatchObject({ snapshot: created, events: [] });
  }, 30_000);

  it("uses the production snapshot factory to recover wallet and inventory at one cursor", async () => {
    const fixture = await createInventoryFixture(database.pool);
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 2500, 3, ?, ?)",
      [uuidToBuffer(fixture.source.id), inventoryNow, inventoryNow],
    );
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    await inventoryService(database.pool).service.execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-combined-snapshot-drop"),
    });
    const appModule = await import("../../../src/app.js");
    expect(appModule.createAuthoritativeSnapshotProvider).toBeTypeOf("function");
    const provider = appModule.createAuthoritativeSnapshotProvider!({
      pool: database.pool,
      channelKeys: inventoryChannelKeys,
      clock: { now: () => new Date(inventoryNow) },
      random: { uuidV7: inventoryUuid },
    });
    const recovery = await provider.recover({
      serverId: fixture.serverId,
      streamId: fixture.source.streamId,
      expectedSequence: "1",
    });

    expect(recovery.snapshot).toMatchObject({
      throughSequence: "2",
      aggregateVersion: "2",
      payload: {
        snapshotType: "character.state.snapshot.v1",
        characterId: fixture.source.id,
        wallet: { balanceMinor: "2500", walletVersion: "3" },
        inventory: {
          inventoryVersion: "2",
          stacks: [{ stackId: fixture.stackId, itemDefinitionId: fixture.itemDefinitionId, quantity: "8" }],
        },
        streamSequence: "2",
      },
    });
    expect(recovery.events).toEqual([]);
  }, 30_000);

  it("does not reverse inventory and event-stream locks during combined recovery", async () => {
    const fixture = await createInventoryFixture(database.pool);
    await database.pool.execute(
      "INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at) VALUES (?, 2500, 3, ?, ?)",
      [uuidToBuffer(fixture.source.id), inventoryNow, inventoryNow],
    );
    const request = inventoryEnvelope(fixture, fixture.source, {
      actionType: "inventory.drop.v1", stackId: fixture.stackId, quantity: "2",
    });
    await inventoryService(database.pool).service.execute({
      envelope: request,
      server: inventoryServer(fixture, request, "inventory-snapshot-lock-order-drop"),
    });
    const appModule = await import("../../../src/app.js");
    const provider = appModule.createAuthoritativeSnapshotProvider!({
      pool: database.pool,
      channelKeys: inventoryChannelKeys,
      clock: { now: () => new Date(inventoryNow) },
      random: { uuidV7: inventoryUuid },
    });
    const mutation = await database.pool.getConnection();
    let recovery: ReturnType<typeof provider.recover> | undefined;
    await mutation.beginTransaction();
    try {
      await mutation.execute(
        "SELECT character_id FROM character_inventories WHERE character_id = ? FOR UPDATE",
        [uuidToBuffer(fixture.source.id)],
      );
      recovery = provider.recover({
        serverId: fixture.serverId,
        streamId: fixture.source.streamId,
        expectedSequence: "1",
      });
      await waitForWalletLock(fixture.source.id);
      await expect(mutation.execute(
        "SELECT id FROM character_event_streams WHERE id = ? FOR UPDATE",
        [uuidToBuffer(fixture.source.streamId)],
      )).resolves.toBeDefined();
      await mutation.commit();
      await expect(recovery).resolves.toMatchObject({
        snapshot: { throughSequence: "2", payload: { snapshotType: "character.state.snapshot.v1" } },
      });
    } finally {
      await mutation.rollback().catch(() => {});
      await recovery?.catch(() => {});
      mutation.release();
    }
  }, 30_000);
});
