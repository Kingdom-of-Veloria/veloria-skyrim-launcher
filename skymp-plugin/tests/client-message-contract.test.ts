import { describe, expect, it } from "vitest";
import { decodeServerMessageV1 } from "../src/client/message-contract.js";

const stackId = "01900000-0000-7000-8000-000000000201";
const itemDefinitionId = "01900000-0000-7000-8000-000000000202";

describe("strict public server-message contract", () => {
  it("preserves canonical decimal strings beyond JavaScript safe integers", () => {
    expect(decodeServerMessageV1({
      type: "wallet.confirmed.v1",
      balanceMinor: "9007199254740993",
      walletVersion: "4",
    })).toEqual({
      type: "wallet.confirmed.v1",
      balanceMinor: "9007199254740993",
      walletVersion: "4",
    });
  });

  it.each([
    { type: "wallet.confirmed.v1", balanceMinor: "01", walletVersion: "4" },
    { type: "inventory.confirmed.v1", inventoryVersion: "1", stacks: [{ stackId: "bad", itemDefinitionId, quantity: "1" }] },
    { type: "veloria.durable-input.v1", enabled: true, extra: "forged" },
    { type: "veloria.account-link.prompt.v1", schemaVersion: 1, userCode: "ABCD-EFGH", verificationUri: "http://evil.test", expiresAt: "2030-01-01T00:00:00.000Z" },
    { type: "inventory.add.v0", formId: 15, quantity: 99 },
    null,
    [],
  ])("rejects malformed, expanded, or unsafe messages", (payload) => {
    expect(() => decodeServerMessageV1(payload)).toThrow("server_message_invalid");
  });

  it("accepts an exact absolute inventory message", () => {
    expect(decodeServerMessageV1({
      type: "inventory.confirmed.v1",
      inventoryVersion: "2",
      stacks: [{ stackId, itemDefinitionId, quantity: "3" }],
    })).toEqual({
      type: "inventory.confirmed.v1",
      inventoryVersion: "2",
      stacks: [{ stackId, itemDefinitionId, quantity: "3" }],
    });
  });
});
