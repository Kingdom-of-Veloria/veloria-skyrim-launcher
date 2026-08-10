import type { AuthoritativeEventHandler } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { describe, expect, it } from "vitest";
import { AuthoritativeState } from "../src/server/authoritative-state.js";
import { EventController } from "../src/server/event-controller.js";
import type { FileSequenceTransaction } from "../src/server/file-sequence-store.js";
import type { RetainedSession } from "../src/server/session-registry.js";

const session: RetainedSession = {
  connectionId: "connection-1",
  actorReference: "actor:7",
  bindingId: "01900000-0000-7000-8000-000000000001",
  characterId: "01900000-0000-7000-8000-000000000002",
  eventStreamId: "01900000-0000-7000-8000-000000000003",
  worldInstance: "world:tamriel",
  state: "synchronizing",
};

function walletEvent() {
  return {
    eventType: "economy.transfer.committed.v1",
    payload: { characterId: session.characterId, balanceMinor: "975", walletVersion: "4" },
  } as Parameters<AuthoritativeEventHandler<FileSequenceTransaction>["applyEvent"]>[0];
}

describe("AuthoritativeState", () => {
  it("publishes absolute confirmed state only after durable commit", async () => {
    const sent: unknown[] = [];
    const callbacks: Array<() => void | Promise<void>> = [];
    const state = new AuthoritativeState({
      connectionId: session.connectionId,
      characterId: session.characterId,
      send: async (_connectionId, payload) => { sent.push(payload); },
    });
    const transaction = { afterCommit: (callback: () => void | Promise<void>) => { callbacks.push(callback); } };

    await state.applyEvent(walletEvent(), transaction);
    expect(sent).toEqual([]);
    await Promise.all(callbacks.map(async (callback) => callback()));
    expect(sent).toEqual([{ type: "wallet.confirmed.v1", balanceMinor: "975", walletVersion: "4" }]);
  });

  it("retains committed state when the client disappears during post-commit delivery", async () => {
    const sent: unknown[] = [];
    const callbacks: Array<() => void | Promise<void>> = [];
    let unavailable = true;
    const state = new AuthoritativeState({
      connectionId: session.connectionId,
      characterId: session.characterId,
      send: async (_connectionId, payload) => {
        if (unavailable) throw new Error("client_unavailable");
        sent.push(payload);
      },
    });
    await state.applyEvent(walletEvent(), {
      afterCommit: (callback: () => void | Promise<void>) => { callbacks.push(callback); },
    });

    await expect(Promise.all(callbacks.map(async (callback) => callback()))).resolves.toBeDefined();
    unavailable = false;
    await state.publishCurrent();
    expect(sent).toEqual([{ type: "wallet.confirmed.v1", balanceMinor: "975", walletVersion: "4" }]);
  });
});

describe("EventController recovery boundary", () => {
  it("renders retained absolute state after a clean reconnect with no new events", async () => {
    const sent: unknown[] = [];
    const controller = new EventController({
      port: { sendClientMessage: async (_connectionId, payload) => { sent.push(payload); } },
      sessions: { get: () => ({
        connect: async () => ({ close: async () => undefined }),
        walletState: () => ({ characterId: session.characterId, balanceMinor: "500", walletVersion: "3" }),
        inventoryState: () => ({
          characterId: session.characterId,
          inventoryVersion: "2",
          stacks: [{
            stackId: "01900000-0000-7000-8000-000000000110",
            itemDefinitionId: "01900000-0000-7000-8000-000000000111",
            quantity: "4",
          }],
          drops: [{
            dropId: "01900000-0000-7000-8000-000000000112",
            itemDefinitionId: "01900000-0000-7000-8000-000000000111",
            quantity: "1",
            state: "available",
            dropVersion: "1",
          }],
        }),
      }) },
      timeoutMs: 30_000,
    });

    await controller.synchronize(session, new AbortController().signal);
    expect(sent).toEqual([
      { type: "wallet.confirmed.v1", balanceMinor: "500", walletVersion: "3" },
      {
        type: "inventory.confirmed.v1",
        inventoryVersion: "2",
        stacks: [{
          stackId: "01900000-0000-7000-8000-000000000110",
          itemDefinitionId: "01900000-0000-7000-8000-000000000111",
          quantity: "4",
        }],
      },
      {
        type: "drop.confirmed.v1",
        drop: {
          dropId: "01900000-0000-7000-8000-000000000112",
          itemDefinitionId: "01900000-0000-7000-8000-000000000111",
          quantity: "1",
          state: "available",
          dropVersion: "1",
        },
      },
    ]);
  });

  it("returns closeable session resources after the trusted channel synchronizes", async () => {
    let closed = 0;
    const controller = new EventController({
      port: { sendClientMessage: async () => undefined },
      sessions: { get: () => ({ connect: async () => ({ close: async () => { closed += 1; } }) }) },
      timeoutMs: 30_000,
    });

    const resources = await controller.synchronize(session, new AbortController().signal);
    await resources.closeEventChannel();
    await resources.cancelPreparedActions();
    expect(closed).toBe(1);
  });

  it("fails closed when synchronization exceeds the recovery boundary", async () => {
    let resolveConnect!: (channel: { close(): Promise<void> }) => void;
    let closed = 0;
    const controller = new EventController({
      port: { sendClientMessage: async () => undefined },
      sessions: { get: () => ({
        connect: async () => await new Promise((resolve) => { resolveConnect = resolve; }),
      }) },
      timeoutMs: 1,
    });
    await expect(controller.synchronize(session, new AbortController().signal))
      .rejects.toThrow("authority_recovery_timeout");
    resolveConnect({ close: async () => { closed += 1; } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(1);
  });

  it("closes the event channel when confirmed-state publication fails", async () => {
    let closed = 0;
    const controller = new EventController({
      port: { sendClientMessage: async () => { throw new Error("client_unavailable"); } },
      sessions: { get: () => ({
        connect: async () => ({ close: async () => { closed += 1; } }),
        walletState: () => ({ characterId: session.characterId, balanceMinor: "1", walletVersion: "1" }),
      }) },
      timeoutMs: 30_000,
    });
    await expect(controller.synchronize(session, new AbortController().signal))
      .rejects.toThrow("client_unavailable");
    expect(closed).toBe(1);
  });
});
