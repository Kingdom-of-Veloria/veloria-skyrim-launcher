import { describe, expect, it } from "vitest";

import { createUpdateAdapter } from "./updater";

describe("mandatory update coordinator", () => {
  it("reports current when no update is available", async () => {
    const states: unknown[] = [];
    const adapter = createUpdateAdapter({
      check: async () => null,
      relaunch: async () => undefined,
    });

    await expect(adapter.run((state) => states.push(state))).resolves.toBe("current");

    expect(states).toEqual([{ kind: "checking" }, { kind: "current" }]);
  });

  it("downloads, installs, and relaunches a detected update without a bypass", async () => {
    const states: unknown[] = [];
    let relaunched = false;
    const adapter = createUpdateAdapter({
      check: async () => ({
        version: "0.2.1",
        downloadAndInstall: async (onEvent) => {
          onEvent({ event: "Started", data: { contentLength: 10 } });
          onEvent({ event: "Progress", data: { chunkLength: 4 } });
          onEvent({ event: "Progress", data: { chunkLength: 6 } });
          onEvent({ event: "Finished" });
        },
      }),
      relaunch: async () => {
        relaunched = true;
      },
    });

    await expect(adapter.run((state) => states.push(state))).resolves.toBe("relaunching");

    expect(states).toEqual([
      { kind: "checking" },
      { kind: "downloading", version: "0.2.1", downloaded: 0, total: 10 },
      { kind: "downloading", version: "0.2.1", downloaded: 4, total: 10 },
      { kind: "downloading", version: "0.2.1", downloaded: 10, total: 10 },
      { kind: "installing", version: "0.2.1" },
      { kind: "relaunching", version: "0.2.1" },
    ]);
    expect(relaunched).toBe(true);
  });

  it("fails closed with a redacted error when checking throws", async () => {
    const states: unknown[] = [];
    const adapter = createUpdateAdapter({
      check: async () => {
        throw new Error("https://updates.example.test?token=secret-token");
      },
      relaunch: async () => undefined,
    });

    await expect(adapter.run((state) => states.push(state))).rejects.toThrow("update gate blocked");

    expect(states).toEqual([
      { kind: "checking" },
      { kind: "blocked", message: "Update check failed — Retry" },
    ]);
    expect(JSON.stringify(states)).not.toContain("secret-token");
    expect(JSON.stringify(states)).not.toContain("updates.example.test");
  });

  it("fails closed when the initial state listener throws", async () => {
    const states: unknown[] = [];
    const adapter = createUpdateAdapter({
      check: async () => null,
      relaunch: async () => undefined,
    });

    const error = await adapter
      .run((state) => {
        states.push(state);
        if (state.kind === "checking") {
          throw new Error("listener-secret-token");
        }
      })
      .catch((cause: unknown) => cause);

    expect(error).toMatchObject({ message: "update gate blocked" });
    expect(String(error)).not.toContain("listener-secret-token");
    expect(states).toEqual([
      { kind: "checking" },
      { kind: "blocked", message: "Update check failed — Retry" },
    ]);
  });

  it("keeps the standardized rejection when a listener also rejects the blocked state", async () => {
    let notifications = 0;
    const adapter = createUpdateAdapter({
      check: async () => null,
      relaunch: async () => undefined,
    });

    const error = await adapter
      .run(() => {
        notifications += 1;
        throw new Error("listener-secret-token");
      })
      .catch((cause: unknown) => cause);

    expect(error).toMatchObject({ message: "update gate blocked" });
    expect(String(error)).not.toContain("listener-secret-token");
    expect(notifications).toBe(2);
  });
});
