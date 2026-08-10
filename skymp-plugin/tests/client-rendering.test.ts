import { describe, expect, it } from "vitest";
import type { SkyrimClientPort } from "../src/runtime/client-port.js";
import { createVeloriaClient } from "../src/client/veloria-client.js";

const stack = {
  stackId: "01900000-0000-7000-8000-000000000201",
  itemDefinitionId: "01900000-0000-7000-8000-000000000202",
  quantity: "3",
};
const drop = {
  dropId: "01900000-0000-7000-8000-000000000203",
  itemDefinitionId: stack.itemDefinitionId,
  quantity: "1",
  state: "available" as const,
  dropVersion: "1",
};

function harness() {
  let handler: ((payload: unknown) => void) | undefined;
  const wallet: string[] = [];
  const inventories: unknown[] = [];
  const drops: unknown[] = [];
  const durableInput: boolean[] = [];
  const approvals: string[] = [];
  const notifications: string[] = [];
  const port: SkyrimClientPort = {
    onServerMessage: (next) => { handler = next; },
    sendServerMessage: () => undefined,
    showNotification: (message) => { notifications.push(message); },
    setDurableInputEnabled: (enabled) => { durableInput.push(enabled); },
    renderWallet: (balance) => { wallet.push(balance); },
    renderInventory: (stacks) => { inventories.push(stacks); },
    renderDrop: (value) => { drops.push(value); },
    openApprovalPage: (url) => { approvals.push(url); },
  };
  const client = createVeloriaClient(port);
  client.start();
  return { client, deliver: (payload: unknown) => handler?.(payload), wallet, inventories, drops, durableInput, approvals, notifications };
}

describe("confirmed-only Skyrim client", () => {
  it("renders canonical confirmed wallet, inventory, and drop state", () => {
    const view = harness();
    view.deliver({ type: "wallet.confirmed.v1", balanceMinor: "9007199254740993", walletVersion: "4" });
    view.deliver({ type: "inventory.confirmed.v1", inventoryVersion: "2", stacks: [stack] });
    view.deliver({ type: "drop.confirmed.v1", drop });
    expect(view.wallet).toEqual(["9007199254740993"]);
    expect(view.inventories).toEqual([[stack]]);
    expect(view.drops).toEqual([drop]);
  });

  it("opens only the fixed public account approval URL", () => {
    const view = harness();
    view.deliver({
      type: "veloria.account-link.prompt.v1",
      schemaVersion: 1,
      userCode: "ABCD-EFGH",
      verificationUri: "https://account.kingdomsofveloria.com/link-game",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(view.approvals).toEqual(["https://account.kingdomsofveloria.com/link-game"]);
    expect(view.notifications).toEqual(["Link account with code ABCD-EFGH"]);
  });

  it("changes durable interaction input only from the trusted server signal", () => {
    const view = harness();
    view.deliver({ type: "veloria.durable-input.v1", enabled: false });
    view.deliver({ type: "veloria.durable-input.v1", enabled: true });
    expect(view.durableInput).toEqual([false, false, true]);
  });

  it("rejects unknown messages without invoking any engine-facing output", () => {
    const view = harness();
    expect(view.client.handle({ type: "inventory.add.v0", formId: 15, quantity: 99 })).toBe(false);
    expect([view.wallet, view.inventories, view.drops, view.durableInput, view.approvals, view.notifications])
      .toEqual([[], [], [], [false], [], []]);
  });
});
