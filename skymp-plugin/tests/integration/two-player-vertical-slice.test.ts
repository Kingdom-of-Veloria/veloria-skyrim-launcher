import { describe, expect, it } from "vitest";
import { startDisposableRealm } from "../helpers/fake-skymp-runtime.js";

describe("disposable two-player realm", () => {
  it("preserves durable state across two players, response loss, reconnect, and restart", async () => {
    const realm = await startDisposableRealm();
    const alice = await realm.connectAndApprove("alice-web-session", "actor:alice");
    const bob = await realm.connectAndApprove("bob-web-session", "actor:bob");
    await alice.transferGoldTo(bob, "25", { loseFirstResponse: true });
    const dropId = await alice.drop("alice-stack", "2");
    await bob.claim(dropId);
    await realm.interruptEventChannel(alice);
    await alice.reconcile();
    await realm.restartPlugin();
    await alice.reconnect();
    expect(await realm.totalGold()).toBe("1000");
    expect(await realm.totalItemQuantity("iron_ore")).toBe("8");
    expect(alice.state()).toBe("ready");
    expect(bob.state()).toBe("ready");
    expect(realm.effectCount("alice-transfer-1")).toBe(1);
    await realm.stop();
  });
});
