import { describe, expect, it } from "vitest";
import { EventController } from "../src/server/event-controller.js";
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

describe("EventController tamper handling", () => {
  it("propagates fail-closed signed-event rejection without publishing state", async () => {
    const sent: unknown[] = [];
    const controller = new EventController({
      port: { sendClientMessage: async (_connectionId, payload) => { sent.push(payload); } },
      sessions: {
        get: () => ({
          connect: async () => { throw new Error("event_mac_invalid"); },
        }),
      },
      timeoutMs: 30_000,
    });

    await expect(controller.synchronize(session, new AbortController().signal))
      .rejects.toThrow("event_mac_invalid");
    expect(sent).toEqual([]);
  });

  it("rejects a missing binding-scoped event session", async () => {
    const controller = new EventController({
      port: { sendClientMessage: async () => undefined },
      sessions: { get: () => undefined },
      timeoutMs: 30_000,
    });
    await expect(controller.synchronize(session, new AbortController().signal))
      .rejects.toThrow("event_session_missing");
  });

  it("rejects recovery outside synchronizing or reconnecting state", async () => {
    const controller = new EventController({
      port: { sendClientMessage: async () => undefined },
      sessions: { get: () => ({ connect: async () => ({ close: async () => undefined }) }) },
      timeoutMs: 30_000,
    });
    await expect(controller.synchronize({ ...session, state: "ready" }, new AbortController().signal))
      .rejects.toThrow("session_not_synchronizing");
  });
});
