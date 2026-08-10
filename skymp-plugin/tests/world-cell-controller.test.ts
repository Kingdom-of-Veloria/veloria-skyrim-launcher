import { describe, expect, it } from "vitest";
import { createWorldCellHarness } from "./helpers/world-cell-harness.js";

describe("trusted world-cell authority", () => {
  it("derives backend zone and cell keys only from the server catalog", async () => {
    const harness = createWorldCellHarness();
    await harness.enter();
    expect(harness.commands()[0]).toEqual({
      type: "acquire",
      intent: { zoneKey: "tamriel", cellKey: "arrival.01" },
    });
  });

  it("never accepts a client-selected cell key or lease material", async () => {
    const harness = createWorldCellHarness();
    await harness.enter();
    await expect(harness.clientMessage({
      type: "world.interact.request.v1",
      cellKey: "admin-cell",
      leaseId: "forged",
      objectKey: "arrival-gate",
      targetStateKey: "open",
    })).resolves.toBe(false);
    expect(harness.mutationCount()).toBe(0);
  });

  it("uses only the latest authoritative object version and fence", async () => {
    const harness = createWorldCellHarness();
    await harness.enter();
    await expect(harness.mutate("arrival-gate", "open")).resolves.toBe(true);
    expect(harness.commands()[1]).toEqual({
      type: "mutate",
      intent: expect.objectContaining({
        fencingToken: "7",
        expectedObjectVersion: "1",
        targetStateKey: "open",
      }),
    });
  });

  it("rejects uncatalogued objects and target states without a backend command", async () => {
    const harness = createWorldCellHarness();
    await harness.enter();
    await expect(harness.mutate("admin-door", "open")).resolves.toBe(false);
    await expect(harness.mutate("arrival-gate", "destroyed")).resolves.toBe(false);
    expect(harness.mutationCount()).toBe(0);
  });
});
