import { describe, expect, it } from "vitest";
import { decodeClientConfig } from "../src/config/client-config.js";
import { loadServerConfig } from "../src/config/server-config.js";

const validServerEnvironment = {
  SKYMP_API_ORIGIN: "https://api.kingdomsofveloria.com",
  SKYMP_SERVER_ID: "veloria-staging-1",
  SKYMP_ENVIRONMENT: "staging",
  SKYMP_SERVER_KEYS_FILE: "C:\\Veloria\\secrets\\server-keys.json",
  SKYMP_STATE_DIRECTORY: "C:\\Veloria\\state",
} as const;

describe("server configuration boundary", () => {
  it("loads the fixed operational settings without loading key material", () => {
    const config = loadServerConfig({
      ...validServerEnvironment,
      SKYMP_REQUEST_SECRET: "must-not-be-returned",
    });

    expect(config).toEqual({
      apiOrigin: new URL("https://api.kingdomsofveloria.com"),
      serverId: "veloria-staging-1",
      environment: "staging",
      hmacKeyFile: "C:\\Veloria\\secrets\\server-keys.json",
      reconnectTimeoutMs: 30_000,
      maxInteractionUnits: 256,
      stateDirectory: "C:\\Veloria\\state",
    });
    expect(JSON.stringify(config)).not.toContain("must-not-be-returned");
  });

  it("allows HTTP only for an explicitly local environment", () => {
    expect(loadServerConfig({
      ...validServerEnvironment,
      SKYMP_API_ORIGIN: "http://127.0.0.1:3000",
      SKYMP_ENVIRONMENT: "local",
    }).apiOrigin.href).toBe("http://127.0.0.1:3000/");

    expect(() => loadServerConfig({
      ...validServerEnvironment,
      SKYMP_API_ORIGIN: "http://api.kingdomsofveloria.com",
    })).toThrow("server_config_invalid");
  });

  it.each([
    ["unknown environment", { SKYMP_ENVIRONMENT: "production" }],
    ["empty server identity", { SKYMP_SERVER_ID: "   " }],
    ["empty key path", { SKYMP_SERVER_KEYS_FILE: "" }],
    ["empty state directory", { SKYMP_STATE_DIRECTORY: "" }],
    ["URL credentials", { SKYMP_API_ORIGIN: "https://user:password@api.kingdomsofveloria.com" }],
  ])("rejects %s with a stable sanitized error", (_label, override) => {
    expect(() => loadServerConfig({ ...validServerEnvironment, ...override })).toThrow(
      "server_config_invalid",
    );
  });
});

describe("client configuration boundary", () => {
  it("accepts only the closed public display contract", () => {
    expect(decodeClientConfig({
      displayName: "Kingdoms of Veloria",
      showWallet: true,
      showInventory: false,
    })).toEqual({
      displayName: "Kingdoms of Veloria",
      showWallet: true,
      showInventory: false,
    });
  });

  it.each([
    { displayName: "Veloria", showWallet: true, showInventory: true },
    { displayName: "Kingdoms of Veloria", showWallet: true },
    { displayName: "Kingdoms of Veloria", showWallet: true, showInventory: true, hmacKey: "secret" },
    { displayName: "Kingdoms of Veloria", showWallet: "yes", showInventory: true },
    null,
    [],
  ])("rejects invalid or secret-bearing client input", (value) => {
    expect(() => decodeClientConfig(value)).toThrow("client_config_invalid");
  });
});
