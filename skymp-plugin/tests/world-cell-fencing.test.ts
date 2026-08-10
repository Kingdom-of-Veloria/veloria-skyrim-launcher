import { describe, expect, it } from "vitest";
import { createWorldCellHarness } from "./helpers/world-cell-harness.js";

describe("world-cell fencing", () => {
  it("stops all mutation immediately after lease renewal fails", async () => {
    const harness = createWorldCellHarness({ renewRejected: true });
    await harness.enter();
    await expect(harness.renew()).resolves.toBe(false);
    await expect(harness.mutate("arrival-gate", "open")).resolves.toBe(false);
    expect(harness.mutationCount()).toBe(0);
  });

  it("renews using the exact latest accepted lease and fence", async () => {
    const harness = createWorldCellHarness();
    await harness.enter();
    await expect(harness.renew()).resolves.toBe(true);
    expect(harness.commands()[1]).toEqual({
      type: "renew",
      intent: expect.objectContaining({ fencingToken: "7" }),
    });
  });
});
