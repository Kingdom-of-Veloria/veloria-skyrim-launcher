import { describe, expect, it } from "vitest";
import { startDisposableRealm } from "../helpers/fake-skymp-runtime.js";

describe("plugin restart recovery", () => {
  it("replays only unseen authoritative state after a clean restart", async () => {
    const realm = await startDisposableRealm();
    const player = await realm.connectAndApprove("staff-session", "actor:staff");
    const before = player.appliedEvents();
    await realm.restartPlugin();
    await player.reconnect();
    expect(player.appliedEvents()).toBe(before);
    expect(player.state()).toBe("ready");
    await realm.stop();
  });
});
