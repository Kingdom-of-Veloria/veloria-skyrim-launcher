import { describe, expect, it } from "vitest";
import { buildPackageInMemory } from "../packaging/build-package.mjs";

describe("deterministic staff-alpha package", () => {
  it("contains only public files in the client package", async () => {
    const layout = await buildPackageInMemory({ sourceDateEpoch: 1_723_168_800 });
    expect(layout.clientFiles).toEqual([
      "Data/Platform/Plugins/VeloriaBridge-settings.txt",
      "Data/Platform/Plugins/VeloriaBridge.js",
    ]);
    expect(layout.clientText).not.toMatch(/SKYMP_(?:SERVER|CHANNEL)_KEYS_FILE|requestSecret|privateKey/u);
    expect(layout.clientText).not.toMatch(/(?:from|import)\s+["']\.\//u);
  });

  it("produces identical names and digests for identical source input", async () => {
    const first = await buildPackageInMemory({ sourceDateEpoch: 1_723_168_800 });
    const second = await buildPackageInMemory({ sourceDateEpoch: 1_723_168_800 });
    expect(second.files).toEqual(first.files);
    expect(second.sha256).toEqual(first.sha256);
  });
});
