import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { ActionRegistry } from "../../src/bridge/actions/action-registry.js";
import { createNoopObservationRegistration } from "../../src/bridge/actions/noop-observation.js";
import * as actionEnvelope from "../../src/bridge/protocol/action-envelope.js";
import * as actionResult from "../../src/bridge/protocol/action-result.js";

const ids = {
  binding: "019b0000-0000-7000-8000-000000000001",
  idempotency: "019b0000-0000-7000-8000-000000000002",
  correlation: "019b0000-0000-7000-8000-000000000003",
  stack: "019b0000-0000-7000-8000-000000000004",
  drop: "019b0000-0000-7000-8000-000000000005",
  definition: "019b0000-0000-7000-8000-000000000006",
  mutation: "019b0000-0000-7000-8000-000000000007",
} as const;

const observation = {
  actorReference: "actor:source-01",
  worldInstance: "world:synthetic-one",
  observedAt: "2026-08-05T12:00:00.000Z",
} as const;

const dropEnvelope = {
  contractVersion: 1,
  actionVersion: 1,
  bindingId: ids.binding,
  idempotencyKey: ids.idempotency,
  correlationId: ids.correlation,
  actionType: "inventory.drop.v1",
  targets: [{ type: "entity", reference: ids.stack }],
  observation,
  intent: { quantity: "2" },
} as const;

const claimEnvelope = {
  ...dropEnvelope,
  actionType: "inventory.claim-drop.v1",
  targets: [{ type: "world", reference: ids.drop }],
  intent: {},
} as const;

async function inventoryContract(): Promise<Record<string, any>> {
  const modulePath = new URL("../../src/bridge/actions/inventory-contract.js", import.meta.url).href;
  return await import(/* @vite-ignore */ modulePath) as Record<string, any>;
}

function inventoryRegistration(contract: Record<string, any>, actionType: "inventory.drop.v1" | "inventory.claim-drop.v1") {
  const base = createNoopObservationRegistration({} as never);
  const drop = actionType === "inventory.drop.v1";
  return {
    ...base,
    type: actionType,
    intentSchema: drop ? contract.InventoryDropIntentV1Schema : contract.InventoryClaimDropIntentV1Schema,
    intentValidator: drop ? contract.isInventoryDropIntentV1 : contract.isInventoryClaimDropIntentV1,
    resultSchema: drop ? contract.InventoryDropAcceptedResultV1Schema : contract.InventoryClaimDropAcceptedResultV1Schema,
    resultValidator: drop ? contract.isInventoryDropAcceptedResultV1 : contract.isInventoryClaimDropAcceptedResultV1,
    rejectionSchema: contract.InventoryRejectedResultV1Schema,
    rejectionValidator: contract.isInventoryRejectedResultV1,
    requiredCapabilities: ["actions", "inventory.mutate"],
    handler: { ...base.handler, type: actionType },
  };
}

describe("authoritative inventory action contracts", () => {
  it("accepts canonical positive signed-BIGINT quantities without Number conversion", async () => {
    const contract = await inventoryContract();
    expect(contract.parseInventoryQuantity("1")).toBe(1n);
    expect(contract.parseInventoryQuantity("9223372036854775807")).toBe(9_223_372_036_854_775_807n);
    for (const invalid of ["", "0", "-1", "+1", "01", "1.0", " 1", "9223372036854775808"]) {
      expect(() => contract.parseInventoryQuantity(invalid)).toThrow("request_invalid");
      expect(contract.isInventoryDropIntentV1({ quantity: invalid })).toBe(false);
    }
  });

  it("fails closed on extra fields, accessors, proxies, and polluted prototypes", async () => {
    const contract = await inventoryContract();
    expect(contract.isInventoryDropIntentV1({ quantity: "2" })).toBe(true);
    expect(contract.isInventoryClaimDropIntentV1({})).toBe(true);
    expect(contract.isInventoryDropIntentV1({ quantity: "2", characterId: ids.binding })).toBe(false);
    expect(contract.isInventoryClaimDropIntentV1({ characterId: ids.binding })).toBe(false);

    let accessed = false;
    const accessor = {} as Record<string, unknown>;
    Object.defineProperty(accessor, "quantity", {
      enumerable: true,
      get() { accessed = true; return "2"; },
    });
    expect(contract.isInventoryDropIntentV1(accessor)).toBe(false);
    expect(accessed).toBe(false);
    expect(contract.isInventoryDropIntentV1(new Proxy({ quantity: "2" }, {}))).toBe(false);
    expect(contract.isInventoryClaimDropIntentV1(new Proxy({}, {}))).toBe(false);
    expect(contract.isInventoryDropIntentV1(Object.assign(Object.create({ characterId: ids.binding }), { quantity: "2" }))).toBe(false);
  });

  it("accepts only exact one-target UUIDv7 action envelopes without client authority fields", () => {
    expect(Value.Check(actionEnvelope.ActionEnvelopeV1Schema, dropEnvelope)).toBe(true);
    expect(Value.Check(actionEnvelope.ActionEnvelopeV1Schema, claimEnvelope)).toBe(true);
    for (const invalid of [
      { ...dropEnvelope, actionVersion: 2 },
      { ...dropEnvelope, targets: [] },
      { ...dropEnvelope, targets: [dropEnvelope.targets[0], dropEnvelope.targets[0]] },
      { ...dropEnvelope, targets: [{ type: "world", reference: ids.stack }] },
      { ...dropEnvelope, targets: [{ type: "entity", reference: "019b0000-0000-4000-8000-000000000004" }] },
      { ...dropEnvelope, characterId: ids.binding },
      { ...dropEnvelope, serverId: ids.binding },
      { ...dropEnvelope, intent: { quantity: "2", characterId: ids.binding } },
      { ...claimEnvelope, targets: [{ type: "entity", reference: ids.drop }] },
      { ...claimEnvelope, targets: [{ type: "world", reference: "019b0000-0000-4000-8000-000000000005" }] },
      { ...claimEnvelope, intent: { quantity: "1" } },
    ]) expect(Value.Check(actionEnvelope.ActionEnvelopeV1Schema, invalid)).toBe(false);
  });

  it("validates exact accepted drop and claim result shapes", async () => {
    const contract = await inventoryContract();
    const drop = {
      mutationId: ids.mutation,
      dropId: ids.drop,
      itemDefinitionId: ids.definition,
      quantity: "2",
      remainingQuantity: "3",
      inventoryVersion: "2",
    };
    const claim = {
      mutationId: ids.mutation,
      dropId: ids.drop,
      itemDefinitionId: ids.definition,
      quantity: "2",
      stackId: ids.stack,
      stackQuantity: "5",
      inventoryVersion: "3",
    };
    expect(contract.isInventoryDropAcceptedResultV1(drop)).toBe(true);
    expect(contract.isInventoryClaimDropAcceptedResultV1(claim)).toBe(true);
    expect(contract.isInventoryDropAcceptedResultV1({ ...drop, remainingQuantity: "-1" })).toBe(false);
    expect(contract.isInventoryDropAcceptedResultV1({ ...drop, inventoryVersion: "0" })).toBe(false);
    expect(contract.isInventoryClaimDropAcceptedResultV1({ ...claim, stackQuantity: "0" })).toBe(false);
    expect(contract.isInventoryClaimDropAcceptedResultV1({ ...claim, metadata: {} })).toBe(false);
    expect(contract.isInventoryRejectedResultV1({})).toBe(true);
    expect(contract.isInventoryRejectedResultV1({ dropId: ids.drop })).toBe(false);
  });

  it("registers only the approved durable inventory rejection codes", async () => {
    const contract = await inventoryContract();
    const dropRegistry = new ActionRegistry([inventoryRegistration(contract, "inventory.drop.v1")]);
    const claimRegistry = new ActionRegistry([inventoryRegistration(contract, "inventory.claim-drop.v1")]);
    const cases = [
      [dropRegistry, "inventory.drop.v1", "item_unavailable"],
      [dropRegistry, "inventory.drop.v1", "inventory_limit_exceeded"],
      [claimRegistry, "inventory.claim-drop.v1", "drop_unavailable"],
      [claimRegistry, "inventory.claim-drop.v1", "inventory_limit_exceeded"],
    ] as const;
    for (const [registry, type, code] of cases) {
      expect(() => registry.validateResponse(registry.resolve(type, 1), {
        version: 1,
        code,
        actionType: type,
        actionVersion: 1,
        correlationId: ids.correlation,
        result: {},
      }, ids.correlation)).not.toThrow();
    }
    expect(() => dropRegistry.validateResponse(dropRegistry.resolve("inventory.drop.v1", 1), {
      version: 1,
      code: "drop_unavailable",
      actionType: "inventory.drop.v1",
      actionVersion: 1,
      correlationId: ids.correlation,
      result: {},
    }, ids.correlation)).toThrow("action_result_invalid");
  });

  it("owns canonical closed action-result union members for both actions", async () => {
    const contract = await inventoryContract();
    const acceptedDrop = {
      version: 1,
      code: "accepted",
      actionType: "inventory.drop.v1",
      actionVersion: 1,
      correlationId: ids.correlation,
      result: {
        mutationId: ids.mutation,
        dropId: ids.drop,
        itemDefinitionId: ids.definition,
        quantity: "2",
        remainingQuantity: "3",
        inventoryVersion: "2",
      },
    };
    const rejectedClaim = {
      version: 1,
      code: "drop_unavailable",
      actionType: "inventory.claim-drop.v1",
      actionVersion: 1,
      correlationId: ids.correlation,
      result: {},
    };
    expect(Value.Check((actionResult as Record<string, any>).InventoryDropAcceptedActionResultV1Schema, acceptedDrop)).toBe(true);
    expect(Value.Check((actionResult as Record<string, any>).InventoryClaimDropRejectedActionResultV1Schema, rejectedClaim)).toBe(true);
    expect(Value.Check(actionResult.ActionResultV1Schema, acceptedDrop)).toBe(true);
    expect(Value.Check(actionResult.ActionResultV1Schema, rejectedClaim)).toBe(true);
    expect(contract.isInventoryDropAcceptedResultV1(acceptedDrop.result)).toBe(true);
    const bytes = actionResult.stableJsonBytes(acceptedDrop);
    expect(bytes.toString("utf8")).toBe('{"actionType":"inventory.drop.v1","actionVersion":1,"code":"accepted","correlationId":"019b0000-0000-7000-8000-000000000003","result":{"dropId":"019b0000-0000-7000-8000-000000000005","inventoryVersion":"2","itemDefinitionId":"019b0000-0000-7000-8000-000000000006","mutationId":"019b0000-0000-7000-8000-000000000007","quantity":"2","remainingQuantity":"3"},"version":1}');
  });
});
