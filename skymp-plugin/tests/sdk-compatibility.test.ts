import { describe, expect, it } from "vitest";
import {
  PINNED_SKYMP_REVISION,
  SKYRIM_PLATFORM_VERSION,
} from "../src/runtime/pinned-sdk.js";
import type { SkyMpServerPort } from "../src/runtime/server-port.js";
import type { SkyrimClientPort } from "../src/runtime/client-port.js";
import type { VeloriaBackendContract } from "../src/server/backend-contract.js";

describe("pinned SkyMP contract", () => {
  it("pins the reviewed runtime", () => {
    expect(PINNED_SKYMP_REVISION).toBe("d85f18d808f877401c4e20484d2c2f6f73cf9caa");
    expect(SKYRIM_PLATFORM_VERSION).toBe("2.9.0");
  });

  it("keeps server and client capabilities separate", () => {
    const server: keyof SkyMpServerPort = "onConnection";
    const client: keyof SkyrimClientPort = "showNotification";
    expect([server, client]).toEqual(["onConnection", "showNotification"]);
  });

  it("uses the supported backend adapter export", () => {
    const boundary: keyof VeloriaBackendContract = "adapter";
    expect(boundary).toBe("adapter");
  });
});
