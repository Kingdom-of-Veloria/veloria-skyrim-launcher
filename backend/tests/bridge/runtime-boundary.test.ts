import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { BridgeClock, BridgeRandom } from "../../src/bridge/types.js";

const random: BridgeRandom = {
  bytes: (length) => new Uint8Array(length),
  uuidV7: () => "01987056-0000-7000-8000-000000000000",
};

describe("SkyMP bridge runtime boundary", () => {
  it("provides an isolated in-memory Redis store for each test app", async () => {
    const app = await buildApp({ mode: "test", dependencies: { random } });
    const otherApp = await buildApp({ mode: "test", dependencies: { random } });

    expect(await app.bridgeDependencies.redis.setIfAbsent("nonce:synthetic", "used", 120)).toBe(true);
    expect(await otherApp.bridgeDependencies.redis.get("nonce:synthetic")).toBeNull();
    await app.close();
    await otherApp.close();
  });

  it("expires test Redis values from the injected clock without timers", async () => {
    let now = new Date("2026-08-03T00:00:00.000Z");
    const clock: BridgeClock = { now: () => now };
    const app = await buildApp({ mode: "test", dependencies: { clock, random } });

    expect(await app.bridgeDependencies.redis.setIfAbsent("nonce:synthetic", "used", 120)).toBe(true);
    now = new Date("2026-08-03T00:01:59.000Z");
    expect(await app.bridgeDependencies.redis.get("nonce:synthetic")).toBe("used");
    now = new Date("2026-08-03T00:02:00.000Z");
    expect(await app.bridgeDependencies.redis.get("nonce:synthetic")).toBeNull();
    expect(await app.bridgeDependencies.redis.setIfAbsent("nonce:synthetic", "used-again", 120)).toBe(
      true,
    );
    await app.bridgeDependencies.redis.delete("nonce:synthetic");
    expect(await app.bridgeDependencies.redis.get("nonce:synthetic")).toBeNull();
    await app.close();
  });

  it("provides a disposable in-memory Redis store in test mode", async () => {
    const app = await buildApp({ mode: "test", dependencies: { random } });

    expect(await app.bridgeDependencies.redis.ping()).toBe(true);
    expect(await app.bridgeDependencies.redis.get("missing")).toBeNull();
    await app.close();
  });
});
