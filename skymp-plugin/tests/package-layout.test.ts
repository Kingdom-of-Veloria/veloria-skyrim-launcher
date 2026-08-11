import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackageInMemory } from "../packaging/build-package.mjs";
import { writeClientPackage, writePackage } from "../packaging/write-package.mjs";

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

  it("packages the executable SkyMP gamemode bootstrap instead of an exports-only library", async () => {
    const layout = await buildPackageInMemory({ sourceDateEpoch: 1_723_168_800 });
    const server = layout.artifacts.find((entry) => entry.path === "server/VeloriaBridgeServer.js");
    expect(server).toBeDefined();
    expect(new TextDecoder().decode(server!.contents)).toContain("veloria_packaged_runtime_started");
  });

  it("writes deterministic separated client and server artifacts atomically", async () => {
    const root = await mkdtemp(join(tmpdir(), "veloria-package-"));
    const first = join(root, "nested", "first");
    const second = join(root, "second");
    await writePackage({ outputDirectory: first, sourceDateEpoch: 1_723_168_800 });
    await writePackage({ outputDirectory: second, sourceDateEpoch: 1_723_168_800 });

    expect(await readFile(join(first, "package-inventory.json"), "utf8"))
      .toBe(await readFile(join(second, "package-inventory.json"), "utf8"));
    expect(await readFile(join(first, "Data/Platform/Plugins/VeloriaBridge.js"), "utf8"))
      .not.toMatch(/SKYMP_(?:SERVER|CHANNEL)_KEYS_FILE|privateKey/u);
    await expect(readFile(join(first, "Data/Platform/Plugins/VeloriaBridgeServer.js")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(join(first, "server/VeloriaBridgeServer.js"))).byteLength).toBeGreaterThan(0);
  });

  it("writes a deterministic client-only package with no server artifact", async () => {
    const root = await mkdtemp(join(tmpdir(), "veloria-client-package-"));
    const first = join(root, "first");
    const second = join(root, "second");
    const result = await writeClientPackage({
      outputDirectory: first,
      sourceDateEpoch: 1_723_168_800,
    });
    await writeClientPackage({ outputDirectory: second, sourceDateEpoch: 1_723_168_800 });

    expect(result.files.map((entry) => entry.path)).toEqual([
      "Data/Platform/Plugins/VeloriaBridge-settings.txt",
      "Data/Platform/Plugins/VeloriaBridge.js",
    ]);
    expect(await readdir(first)).toEqual(["Data", "package-inventory.json"]);
    await expect(readFile(join(first, "server/VeloriaBridgeServer.js")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(first, "package-inventory.json"), "utf8"))
      .toBe(await readFile(join(second, "package-inventory.json"), "utf8"));
  });
});
