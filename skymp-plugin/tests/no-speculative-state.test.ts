import { describe, expect, it } from "vitest";
import { createActionHarness } from "./helpers/action-harness.js";

const stackId = "01900000-0000-7000-8000-000000000020";

describe("authoritative action application", () => {
  it("does not render a transfer before or after the authoritative response", async () => {
    const harness = createActionHarness({ holdTransferResponse: true });
    const pending = harness.send({
      type: "economy.transfer.request.v1",
      targetReference: "actor:8",
      amountMinor: "25",
    });
    await Promise.resolve();
    expect(harness.walletRenders()).toEqual([]);
    harness.releaseTransfer();
    await pending;
    expect(harness.walletRenders()).toEqual([]);
  });

  it("retries response loss with the same prepared action", async () => {
    const harness = createActionHarness({ loseFirstDropResponse: true });
    await harness.send({ type: "inventory.drop.request.v1", stackId, quantity: "1" });

    expect(harness.dropSubmissions()).toHaveLength(2);
    expect(harness.dropSubmissions()[0]).toBe(harness.dropSubmissions()[1]);
  });
});
