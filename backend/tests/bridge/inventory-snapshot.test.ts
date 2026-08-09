import { describe, expect, it } from "vitest";
import {
  createInventorySnapshotV1,
  isInventorySnapshotV1,
} from "../../src/bridge/events/inventory-snapshot.js";
import * as inventorySnapshots from "../../src/bridge/events/inventory-snapshot.js";

const characterId = "019b0000-0000-7000-8000-000000000201";
const lowerStackId = "019b0000-0000-7000-8000-000000000202";
const higherStackId = "019b0000-0000-7000-8000-000000000210";
const itemDefinitionId = "019b0000-0000-7000-8000-000000000203";

describe("absolute inventory snapshot", () => {
  it("accepts only a closed canonical snapshot ordered by binary stack id", () => {
    const snapshot = createInventorySnapshotV1({
      characterId,
      inventoryVersion: "4",
      stacks: [
        { stackId: lowerStackId, itemDefinitionId, quantity: "2" },
        { stackId: higherStackId, itemDefinitionId: "019b0000-0000-7000-8000-000000000204", quantity: "7" },
      ],
      streamSequence: "9",
      generatedAt: "2026-08-05T12:00:00.000Z",
    });

    expect(isInventorySnapshotV1(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.stacks)).toBe(true);
    expect(Object.isFrozen(snapshot.stacks[0])).toBe(true);
    expect(isInventorySnapshotV1({ ...snapshot, extra: true })).toBe(false);
    expect(isInventorySnapshotV1({ ...snapshot, stacks: [...snapshot.stacks].reverse() })).toBe(false);
    expect(isInventorySnapshotV1({ ...snapshot, stacks: [{ ...snapshot.stacks[0]!, quantity: "0" }] })).toBe(false);
  });

  it("allows an authoritative empty inventory without inventing a stack", () => {
    expect(createInventorySnapshotV1({
      characterId,
      inventoryVersion: "1",
      stacks: [],
      streamSequence: "0",
      generatedAt: "2026-08-05T12:00:00.000Z",
    })).toEqual({
      version: 1,
      snapshotType: "inventory.snapshot.v1",
      characterId,
      inventoryVersion: "1",
      stacks: [],
      streamSequence: "0",
      generatedAt: "2026-08-05T12:00:00.000Z",
    });
  });

  it("closes wallet and inventory over one signed recovery cursor", () => {
    const exports = inventorySnapshots as typeof inventorySnapshots & {
      createCharacterStateSnapshotV1?: (input: Record<string, unknown>) => Record<string, any>;
      isCharacterStateSnapshotV1?: (value: unknown) => boolean;
    };
    expect(exports.createCharacterStateSnapshotV1).toBeTypeOf("function");
    expect(exports.isCharacterStateSnapshotV1).toBeTypeOf("function");
    const createCharacterStateSnapshotV1 = exports.createCharacterStateSnapshotV1!;
    const isCharacterStateSnapshotV1 = exports.isCharacterStateSnapshotV1!;
    const snapshot = createCharacterStateSnapshotV1({
      characterId,
      wallet: { balanceMinor: "2500", walletVersion: "3" },
      inventory: {
        inventoryVersion: "4",
        stacks: [{ stackId: lowerStackId, itemDefinitionId, quantity: "2" }],
      },
      streamSequence: "9",
      generatedAt: "2026-08-05T12:00:00.000Z",
    });

    expect(isCharacterStateSnapshotV1(snapshot)).toBe(true);
    expect(snapshot).toEqual({
      version: 1,
      snapshotType: "character.state.snapshot.v1",
      characterId,
      wallet: { balanceMinor: "2500", walletVersion: "3" },
      inventory: {
        inventoryVersion: "4",
        stacks: [{ stackId: lowerStackId, itemDefinitionId, quantity: "2" }],
      },
      streamSequence: "9",
      generatedAt: "2026-08-05T12:00:00.000Z",
    });
    expect(isCharacterStateSnapshotV1({ ...snapshot, extra: true })).toBe(false);
    expect(isCharacterStateSnapshotV1({
      ...snapshot,
      inventory: { ...snapshot.inventory, stacks: [{ ...snapshot.inventory.stacks[0]!, quantity: "0" }] },
    })).toBe(false);
  });
});
