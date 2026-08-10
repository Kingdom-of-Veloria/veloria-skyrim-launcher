import { describe, expect, it } from "vitest";
import { decodeClientIntentV1 } from "../src/server/client-message-contract.js";
import { createActionHarness } from "./helpers/action-harness.js";

const stackId = "01900000-0000-7000-8000-000000000020";
const dropId = "01900000-0000-7000-8000-000000000021";

describe("client action contract", () => {
  it.each([
    { type: "economy.transfer.request.v1", targetReference: "actor:8", amountMinor: "01" },
    { type: "economy.transfer.request.v1", targetReference: "actor:8", amountMinor: "0" },
    { type: "inventory.drop.request.v1", stackId, quantity: "-1" },
    { type: "inventory.drop.request.v1", stackId: "not-a-uuid", quantity: "1" },
    { type: "inventory.claim.request.v1", dropId, worldInstance: "client:forged" },
    { type: "unknown.action.v1" },
    null,
    [],
  ])("rejects malformed, noncanonical, or expanded client intents", (payload) => {
    expect(() => decodeClientIntentV1(payload)).toThrow("client_intent_invalid");
  });

  it("accepts the exact closed action union", () => {
    expect(decodeClientIntentV1({
      type: "inventory.drop.request.v1",
      stackId,
      quantity: "2",
    })).toEqual({ type: "inventory.drop.request.v1", stackId, quantity: "2" });
  });
});

describe("ActionController authority checks", () => {
  it.each([
    ["missing session", createActionHarness(), "missing-connection", "session_missing"],
    ["non-ready session", createActionHarness({ state: "synchronizing" }), "connection-1", "session_not_ready"],
    ["stale world", createActionHarness({ liveWorld: "world:sovngarde" }), "connection-1", "world_stale"],
    ["missing action sessions", createActionHarness({ omitSessions: true }), "connection-1", "action_session_missing"],
  ] as const)("rejects %s", async (_label, harness, connectionId, code) => {
    await expect(harness.sendFor(connectionId, {
      type: "inventory.drop.request.v1",
      stackId,
      quantity: "1",
    })).rejects.toThrow(code);
  });

  it("rejects self-transfer before preparing an action", async () => {
    const harness = createActionHarness();
    await expect(harness.send({
      type: "economy.transfer.request.v1",
      targetReference: "actor:7",
      amountMinor: "25",
    })).rejects.toThrow("self_transfer");
    expect(harness.transferCommands()).toEqual([]);
  });

  it.each([
    { type: "economy.transfer.request.v1", targetReference: "actor:8", amountMinor: "25" },
    { type: "inventory.claim.request.v1", dropId },
  ])("rejects an out-of-range target", async (payload) => {
    const harness = createActionHarness({ inRange: false });
    await expect(harness.send(payload)).rejects.toThrow("proximity_failed");
  });

  it("builds commands from the trusted retained world", async () => {
    const harness = createActionHarness();
    await harness.send({ type: "inventory.drop.request.v1", stackId, quantity: "2" });
    await harness.send({ type: "inventory.claim.request.v1", dropId });

    expect(harness.dropCommands()).toEqual([{ stackId, quantity: "2", worldInstance: "world:tamriel" }]);
    expect(harness.claimCommands()).toEqual([{ dropId, worldInstance: "world:tamriel" }]);
  });
});
