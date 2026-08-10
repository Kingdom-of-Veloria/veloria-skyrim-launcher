import { describe, expect, it } from "vitest";
import { PendingAdmissionCredential } from "../src/server/connection-state.js";
import { SessionRegistry, type RetainedSession } from "../src/server/session-registry.js";

function session(overrides: Partial<RetainedSession> = {}): RetainedSession {
  return {
    connectionId: "connection-1",
    actorReference: "actor:7",
    bindingId: "01900000-0000-7000-8000-000000000001",
    characterId: "01900000-0000-7000-8000-000000000002",
    eventStreamId: "01900000-0000-7000-8000-000000000003",
    worldInstance: "world:tamriel",
    state: "synchronizing",
    ...overrides,
  };
}

describe("PendingAdmissionCredential", () => {
  it("zeroizes its private device credential", () => {
    const pending = new PendingAdmissionCredential("A".repeat(43));
    expect(pending.value()).toBe("A".repeat(43));
    pending.zeroize();
    expect(pending.isZeroized()).toBe(true);
    expect(() => pending.value()).toThrow("admission_credential_unavailable");
  });
});

describe("SessionRegistry", () => {
  it("retains only the durable session projection", () => {
    const registry = new SessionRegistry();
    registry.retain(session());

    expect(registry.get("connection-1")).toEqual(session());
    const serialized = JSON.stringify(registry.get("connection-1"));
    expect(serialized).not.toContain("deviceCode");
    expect(serialized).not.toContain("ticket");
  });

  it("rejects duplicate connections and cloned bindings", () => {
    const registry = new SessionRegistry();
    registry.retain(session());
    expect(() => registry.retain(session())).toThrow("session_already_exists");
    expect(() => registry.retain(session({ connectionId: "connection-2" }))).toThrow(
      "binding_already_retained",
    );
  });

  it("closes resources once and makes repeated close harmless", async () => {
    const registry = new SessionRegistry();
    let eventCloses = 0;
    let actionCancels = 0;
    registry.retain(session(), {
      closeEventChannel: async () => { eventCloses += 1; },
      cancelPreparedActions: async () => { actionCancels += 1; },
    });

    await Promise.all([registry.close("connection-1"), registry.close("connection-1")]);
    await registry.close("connection-1");

    expect(registry.size).toBe(0);
    expect(eventCloses).toBe(1);
    expect(actionCancels).toBe(1);
  });

  it("attempts both cleanup operations when one rejects", async () => {
    const registry = new SessionRegistry();
    let eventCloses = 0;
    registry.retain(session(), {
      closeEventChannel: async () => { eventCloses += 1; },
      cancelPreparedActions: async () => { throw new Error("cancel_failed"); },
    });

    await expect(registry.close("connection-1")).rejects.toThrow("cancel_failed");

    expect(registry.size).toBe(0);
    expect(eventCloses).toBe(1);
    await registry.close("connection-1");
    expect(eventCloses).toBe(1);
  });

  it("transitions only retained sessions", () => {
    const registry = new SessionRegistry();
    registry.retain(session());
    registry.transition("connection-1", "ready");
    expect(registry.get("connection-1")?.state).toBe("ready");
    expect(() => registry.transition("missing", "ready")).toThrow("session_not_found");
  });
});
