import { describe, expect, it } from "vitest";
import { createSkyMpServerPort, type PinnedScampNative } from "../src/runtime/skymp-server-adapter.js";

function harness() {
  const handlers = new Map<string, (...args: never[]) => void>();
  const sent: unknown[] = [];
  const kicked: number[] = [];
  const errors: unknown[] = [];
  const scamp: PinnedScampNative = {
    on: (event, handler) => { handlers.set(event, handler as (...args: never[]) => void); },
    getUserGuid: () => "76561198000000001",
    isConnected: () => true,
    getUserActor: (userId) => userId + 100,
    getActorPos: (actorId) => actorId === 107 ? [0, 0, 0] : [3, 4, 0],
    getActorCellOrWorld: () => 60,
    sendCustomPacket: (userId, content) => { sent.push([userId, JSON.parse(content) as unknown]); },
    kick: (userId) => { kicked.push(userId); },
  };
  return { port: createSkyMpServerPort(scamp, { onError: (error) => { errors.push(error); } }), handlers, sent, kicked, errors };
}

describe("pinned SkyMP server adapter", () => {
  it("derives connection authority only from scamp-native observations", async () => {
    const view = harness();
    const connected: unknown[] = [];
    view.port.onConnection(async (context) => { connected.push(context); });
    view.handlers.get("connect")?.(7 as never);
    await Promise.resolve();
    expect(connected).toEqual([{
      connectionId: "7",
      connectionGuid: "76561198000000001",
      actorReference: "107",
      worldInstance: "60",
    }]);
  });

  it("routes strict custom packets and engine-owned proximity observations", async () => {
    const view = harness();
    const messages: unknown[] = [];
    view.port.onClientMessage(async (connectionId, payload) => { messages.push([connectionId, payload]); });
    view.handlers.get("customPacket")?.(7 as never, JSON.stringify({ type: "safe" }) as never);
    await Promise.resolve();
    expect(messages).toEqual([["7", { type: "safe" }]]);
    await expect(view.port.isWithinInteractionRange("7", "108", 5)).resolves.toBe(true);
    await expect(view.port.isWithinInteractionRange("7", "108", 4)).resolves.toBe(false);
  });

  it("serializes public messages and maps disconnect to kick", async () => {
    const view = harness();
    await view.port.sendClientMessage("7", { type: "veloria.durable-input.v1", enabled: false });
    await view.port.disconnect("7", "admission_rejected");
    expect(view.sent).toEqual([[7, { type: "veloria.durable-input.v1", enabled: false }]]);
    expect(view.kicked).toEqual([7]);
  });
});
