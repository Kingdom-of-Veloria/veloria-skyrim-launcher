import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LOCAL_STAFF_SERVER_ID,
  loadLocalStaffConfig,
} from "../../src/local-staff/config.js";

const stateRoot = "C:\\Users\\Staff\\AppData\\Local\\Kingdoms of Veloria\\LocalWorld";

function validEnv(): NodeJS.ProcessEnv {
  return {
    VELORIA_LOCAL_MODE: "local_staff_test",
    VELORIA_LOCAL_API_ORIGIN: "http://127.0.0.1:33080",
    VELORIA_LOCAL_DATABASE_URL: "mysql://veloria:secret@127.0.0.1:33306/veloria_staff_alpha",
    VELORIA_LOCAL_REDIS_URL: "redis://127.0.0.1:36379",
    VELORIA_LOCAL_STATE_ROOT: stateRoot,
    VELORIA_LOCAL_SERVER_ID: LOCAL_STAFF_SERVER_ID,
    VELORIA_LOCAL_AUDIENCE: "skymp:development:veloria-one",
    VELORIA_LOCAL_SERVER_KEYS_FILE: path.join(stateRoot, "secrets", "server-keys.json"),
    VELORIA_LOCAL_CHANNEL_KEYS_FILE: path.join(stateRoot, "secrets", "channel-keys.json"),
    VELORIA_LOCAL_OPERATOR_KEYS_FILE: path.join(stateRoot, "secrets", "operator-keys.json"),
    VELORIA_LOCAL_INSTANCE_ID: "0123456789abcdef0123456789abcdef",
    VELORIA_LOCAL_INSTANCE_NONCE: "abcdefghijklmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUV0123456789_-",
  };
}

describe("local staff configuration", () => {
  it("accepts only the fixed loopback authority profile", () => {
    const config = loadLocalStaffConfig(validEnv());
    expect(config.serverId).toBe(LOCAL_STAFF_SERVER_ID);
    expect(config.apiOrigin).toBe("http://127.0.0.1:33080");
    expect(config.port).toBe(33080);
    expect(config.keyFiles.channel).toContain("LocalWorld");
    expect(Object.isFrozen(config)).toBe(true);
  });

  it.each([
    ["remote API", "VELORIA_LOCAL_API_ORIGIN", "https://74.208.126.158"],
    ["localhost alias", "VELORIA_LOCAL_API_ORIGIN", "http://localhost:33080"],
    ["remote database", "VELORIA_LOCAL_DATABASE_URL", "mysql://veloria:x@74.208.126.158:33306/veloria_staff_alpha"],
    ["remote redis", "VELORIA_LOCAL_REDIS_URL", "redis://74.208.126.158:36379"],
    ["wrong server", "VELORIA_LOCAL_SERVER_ID", "018f0000-0000-7000-8000-000000000099"],
    ["wrong audience", "VELORIA_LOCAL_AUDIENCE", "veloria-production"],
    ["weak instance id", "VELORIA_LOCAL_INSTANCE_ID", "staff"],
  ])("rejects %s", (_name, key, value) => {
    expect(() => loadLocalStaffConfig({ ...validEnv(), [key]: value })).toThrow("local_staff_configuration_invalid");
  });

  it("rejects key files outside the protected Local World state root", () => {
    expect(() => loadLocalStaffConfig({
      ...validEnv(),
      VELORIA_LOCAL_CHANNEL_KEYS_FILE: "F:\\Kingdoms-of-Veloria-Nanoid-Fix\\channel-keys.json",
    })).toThrow("local_staff_configuration_invalid");
  });

  it("rejects unknown local-profile variables and missing required fields", () => {
    expect(() => loadLocalStaffConfig({ ...validEnv(), VELORIA_LOCAL_SURPRISE: "1" })).toThrow("local_staff_configuration_invalid");
    const env = validEnv();
    delete env.VELORIA_LOCAL_CHANNEL_KEYS_FILE;
    expect(() => loadLocalStaffConfig(env)).toThrow("local_staff_configuration_invalid");
  });
});
