import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

async function profile(name: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(`../packaging/${name}`, import.meta.url), "utf8")) as unknown;
}

describe("closed mod profiles", () => {
  it("records exactly the ten reviewed staff-alpha foundations", async () => {
    const value = await profile("base-profile.json") as {
      profileId: string;
      enabledByDefault: boolean;
      foundations: readonly { name: string }[];
      ownedFiles: readonly string[];
    };
    expect(value.profileId).toBe("veloria-staff-alpha-base-v1");
    expect(value.enabledByDefault).toBe(true);
    expect(value.foundations.map((entry) => entry.name)).toEqual([
      "SkyMP",
      "SkyrimPlatform",
      "SKSE64",
      "Address Library",
      "SSE Engine Fixes",
      "Crash Logger SSE AE VR",
      "SSE Display Tweaks",
      "Animation Queue Fix",
      "More Informative Console",
      "SkyUI",
    ]);
    expect(value.ownedFiles).toEqual([
      "KingdomsOfVeloria.esm",
      "KingdomsOfVeloria.bsa",
      "VeloriaBridge.js",
      "VeloriaBridge-settings.txt",
    ]);
  });

  it("keeps every immersion compatibility mod disabled and independently classified", async () => {
    const value = await profile("immersion-lab-profile.json") as {
      profileId: string;
      enabledByDefault: boolean;
      signedManifest: boolean;
      mods: readonly { id: number; classification: string; enabled: boolean }[];
    };
    expect(value.profileId).toBe("veloria-immersion-lab-v1");
    expect(value.enabledByDefault).toBe(false);
    expect(value.signedManifest).toBe(false);
    expect(value.mods.map((entry) => entry.id)).toEqual([173, 87707, 11309, 62861]);
    expect(value.mods.every((entry) => entry.enabled === false)).toBe(true);
    expect(new Set(value.mods.map((entry) => entry.classification)).size).toBe(4);
  });
});
