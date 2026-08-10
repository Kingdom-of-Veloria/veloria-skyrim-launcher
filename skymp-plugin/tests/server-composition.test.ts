import { describe, expect, it } from "vitest";
import { composePlayableVeloriaServer, composeVeloriaServer } from "../src/server/index.js";

describe("server composition lifecycle", () => {
  it("starts only after every fail-closed dependency is ready and shuts down in order", async () => {
    const calls: string[] = [];
    const server = await composeVeloriaServer({
      initialize: async () => { calls.push("initialize"); },
      startAdmission: () => { calls.push("start-admission"); },
      stopAdmission: async () => { calls.push("stop-admission"); },
      closeSessions: async () => { calls.push("close-sessions"); },
      flushState: async () => { calls.push("flush-state"); },
      releaseRuntime: async () => { calls.push("release-runtime"); },
    });
    expect(calls).toEqual(["initialize", "start-admission"]);
    await server.stop();
    await server.stop();
    expect(calls).toEqual([
      "initialize", "start-admission", "stop-admission", "close-sessions", "flush-state", "release-runtime",
    ]);
  });

  it("never starts admission when initialization fails", async () => {
    let admitted = false;
    await expect(composeVeloriaServer({
      initialize: async () => { throw new Error("startup_invalid"); },
      startAdmission: () => { admitted = true; },
      stopAdmission: async () => undefined,
      closeSessions: async () => undefined,
      flushState: async () => undefined,
      releaseRuntime: async () => undefined,
    })).rejects.toThrow("startup_invalid");
    expect(admitted).toBe(false);
  });
});

describe("playable server composition", () => {
  it("validates durable state before admission, routes durable input, and shuts down in order", async () => {
    const calls: string[] = [];
    let messageHandler: ((connectionId: string, payload: unknown) => Promise<void>) | undefined;
    const server = await composePlayableVeloriaServer({
      validateRuntime: async () => { calls.push("validate-runtime"); },
      initializeState: async () => { calls.push("initialize-state"); },
      port: {
        onClientMessage: (handler) => { messageHandler = handler; },
        sendClientMessage: async (connectionId, payload) => { calls.push(`send:${connectionId}:${JSON.stringify(payload)}`); },
      },
      admission: { start: () => { calls.push("start-admission"); }, stop: async () => { calls.push("stop-admission"); } },
      registry: { closeAll: async () => { calls.push("close-sessions"); } },
      actions: { handle: async () => ({ outcome: "accepted" }) },
      worldCells: { handleClientMessage: async (payload) => (payload as { type?: unknown }).type === "world.interact.request.v1" },
      flushState: async () => { calls.push("flush-state"); },
      releaseRuntime: async () => { calls.push("release-runtime"); },
      onError: (error) => { throw error; },
    });
    expect(calls).toEqual(["validate-runtime", "initialize-state", "start-admission"]);
    await messageHandler?.("42", { type: "economy.transfer.request.v1" });
    await messageHandler?.("42", { type: "world.interact.request.v1" });
    expect(calls.some((entry) => entry.includes("veloria.action.result.v1"))).toBe(true);
    expect(calls.some((entry) => entry.includes("veloria.world.result.v1"))).toBe(true);
    await server.stop();
    expect(calls.slice(-4)).toEqual(["stop-admission", "close-sessions", "flush-state", "release-runtime"]);
  });

  it("does not register handlers when state validation fails", async () => {
    let registered = false;
    await expect(composePlayableVeloriaServer({
      validateRuntime: async () => undefined,
      initializeState: async () => { throw new Error("state_invalid"); },
      port: { onClientMessage: () => { registered = true; }, sendClientMessage: async () => undefined },
      admission: { start: () => undefined, stop: async () => undefined },
      registry: { closeAll: async () => undefined }, actions: { handle: async () => undefined },
      worldCells: { handleClientMessage: async () => false }, flushState: async () => undefined,
      releaseRuntime: async () => undefined, onError: () => undefined,
    })).rejects.toThrow("state_invalid");
    expect(registered).toBe(false);
  });
});
