import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { buildApp, buildLocalStaffApp as buildLocalAuthorityApp } from "../../../src/app.js";
import { buildLocalStaffApp } from "../../../src/local-staff/bootstrap.js";
import { LOCAL_STAFF_AUDIENCE, LOCAL_STAFF_SERVER_ID, loadLocalStaffConfig } from "../../../src/local-staff/config.js";

const root = "C:\\Users\\Staff\\AppData\\Local\\Kingdoms of Veloria\\LocalWorld";

function config() {
  return loadLocalStaffConfig({
    VELORIA_LOCAL_MODE: "local_staff_test",
    VELORIA_LOCAL_API_ORIGIN: "http://127.0.0.1:33080",
    VELORIA_LOCAL_DATABASE_URL: "mysql://veloria:secret@127.0.0.1:33306/veloria_staff_alpha",
    VELORIA_LOCAL_REDIS_URL: "redis://127.0.0.1:36379",
    VELORIA_LOCAL_STATE_ROOT: root,
    VELORIA_LOCAL_SERVER_ID: LOCAL_STAFF_SERVER_ID,
    VELORIA_LOCAL_AUDIENCE: LOCAL_STAFF_AUDIENCE,
    VELORIA_LOCAL_SERVER_KEYS_FILE: path.join(root, "secrets", "server.json"),
    VELORIA_LOCAL_CHANNEL_KEYS_FILE: path.join(root, "secrets", "channel.json"),
    VELORIA_LOCAL_OPERATOR_KEYS_FILE: path.join(root, "secrets", "operator.json"),
    VELORIA_LOCAL_INSTANCE_ID: "0123456789abcdef0123456789abcdef",
    VELORIA_LOCAL_INSTANCE_NONCE: "abcdefghijklmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUV0123456789_-",
  });
}

describe("local staff authoritative bootstrap", () => {
  it("cannot be selected through the normal application builder", async () => {
    await expect(buildApp({ mode: "local_staff_test" })).rejects.toThrow("bridge_dependencies_required");
  });

  it("opens the dedicated local builder with authoritative adapters and loopback Redis only", async () => {
    const pool = { end: vi.fn(async () => undefined) } as never;
    const app = await buildLocalAuthorityApp({
      authoritativeSkyMpAuthentication: {
        databasePool: pool,
        serverKeysFile: path.join(root, "secrets", "server.json"),
        channelKeysFile: path.join(root, "secrets", "channel.json"),
        redisUrl: "redis://127.0.0.1:36379",
        redisClientFactory: () => ({
          set: async () => "OK" as const,
          get: async () => null,
          del: async () => 0,
          ping: async () => "PONG" as const,
          quit: async () => "OK" as const,
        }),
      },
      authoritativeSkyMpAdmission: {
        databasePool: pool,
        ticketDigestKey: Buffer.alloc(32, 0x61),
        audience: LOCAL_STAFF_AUDIENCE,
      },
      authoritativeBridgeOperations: {
        databasePool: pool,
        operatorKeysFile: path.join(root, "secrets", "operator.json"),
      },
    });
    expect(app.hasPlugin("kov-skymp-auth")).toBe(true);
    await app.close();
  });

  it("composes every authority adapter over one owned pool", async () => {
    const pool = { end: vi.fn(async () => undefined) } as never;
    let captured: Parameters<Parameters<typeof buildLocalStaffApp>[1]["build"]>[0] | undefined;
    const app = { close: vi.fn(async () => undefined) } as never;
    const result = await buildLocalStaffApp(config(), {
      createPool: () => pool,
      build: async (options) => { captured = options; return app; },
    });
    expect(result).toBe(app);
    expect(captured?.authoritativeSkyMpAuthentication?.databasePool).toBe(pool);
    expect(captured?.authoritativeSkyMpAdmission?.databasePool).toBe(pool);
    expect(captured?.authoritativeBridgeOperations?.databasePool).toBe(pool);
    expect(captured?.launcherAuth).toBeDefined();
    expect(captured?.gameTickets?.audience).toBe(LOCAL_STAFF_AUDIENCE);
    expect(captured).not.toHaveProperty("mode");
  });

  it("registers the local readiness guard before Fastify finalizes its routes", async () => {
    const pool = { end: vi.fn(async () => undefined) } as never;
    let captured: Parameters<Parameters<typeof buildLocalStaffApp>[1]["build"]>[0] | undefined;
    await buildLocalStaffApp(config(), {
      createPool: () => pool,
      build: async (options) => {
        captured = options;
        return { close: vi.fn(async () => undefined) } as never;
      },
    });

    const app = Fastify({ logger: false });
    app.get("/readyz", async () => ({ status: "ready" }));
    await captured?.registerRoutes?.(app);
    await app.ready();
    try {
      expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(404);
      expect((await app.inject({
        method: "GET",
        url: "/readyz",
        headers: { "x-veloria-local-instance": config().instanceNonce },
      })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("closes the pool and returns one sanitized error if composition fails", async () => {
    const end = vi.fn(async () => undefined);
    await expect(buildLocalStaffApp(config(), {
      createPool: () => ({ end } as never),
      build: async () => { throw new Error("mysql://veloria:secret@127.0.0.1"); },
    })).rejects.toThrow("local_staff_bootstrap_failed");
    expect(end).toHaveBeenCalledOnce();
  });
});
