import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { establishPackagedBackendHandshake, startPackagedSkyMpRuntime } from "../src/server/index.js";

const roots: string[] = [];
const serverId = "018f0000-0000-7000-8000-000000000001";
const secret = Buffer.alloc(32, 0x41);

async function fixture() {
  const root = path.join(process.cwd(), ".tmp-tests", `server-${process.pid}-${roots.length}`);
  roots.push(root);
  await mkdir(path.join(root, "secrets"), { recursive: true });
  const keyFile = path.join(root, "secrets", "server-keys.json");
  await writeFile(keyFile, `${JSON.stringify({
    schemaVersion: 1,
    servers: [{ serverId, current: { version: "local-v1", secret: secret.toString("base64url") } }],
  })}\n`, "utf8");
  return {
    root,
    environment: {
      SKYMP_ENVIRONMENT: "local",
      SKYMP_API_ORIGIN: "http://127.0.0.1:33080",
      SKYMP_SERVER_ID: serverId,
      SKYMP_SERVER_KEYS_FILE: keyFile,
      SKYMP_STATE_DIRECTORY: root,
      SKYMP_LOCAL_INSTANCE_NONCE: "abcdefghijklmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUV0123456789_-",
    },
  };
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map(async (root) => rm(root, { recursive: true, force: true })));
});

describe("packaged SkyMP local runtime", () => {
  it("performs a real HMAC-authenticated backend channel handshake", async () => {
    const test = await fixture();
    const result = await establishPackagedBackendHandshake(test.environment, async (url, init) => {
      expect(String(url)).toBe("http://127.0.0.1:33080/internal/skymp/v1/channels");
      const headers = init?.headers as Record<string, string>;
      expect(headers["x-kov-server-id"]).toBe(serverId);
      expect(headers["x-kov-key-version"]).toBe("local-v1");
      expect(headers["x-kov-signature"]).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      return new Response(JSON.stringify({
        credential: Buffer.alloc(32, 0x42).toString("base64url"),
        expiresAt: "2026-08-11T18:00:30.000Z",
        scopes: ["events:read", "events:ack"],
      }), { status: 201, headers: { "content-type": "application/json" } });
    }, { now: () => new Date("2026-08-11T18:00:00.000Z"), nonce: () => Buffer.alloc(24, 0x43).toString("base64url") });
    expect(result).toEqual({ serverId, keyVersion: "local-v1" });
  });

  it("writes readiness only after the authenticated backend handshake and runtime start", async () => {
    const test = await fixture();
    const calls: string[] = [];
    const runtime = await startPackagedSkyMpRuntime(test.environment, {
      establishBackendHandshake: async (config) => {
        calls.push("handshake");
        return { serverId: config.serverId, keyVersion: "local-v1" };
      },
      startRuntime: async () => {
        calls.push("runtime");
        return { stop: async () => { calls.push("stop-runtime"); } };
      },
      now: () => new Date("2026-08-11T18:00:00.000Z"),
    });
    expect(calls).toEqual(["handshake", "runtime"]);
    const receipt = JSON.parse(await readFile(path.join(test.root, "skymp-readiness.json"), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ schemaVersion: 1, serverId, keyVersion: "local-v1", port: 7777 });
    expect(receipt.pid).toBe(process.pid);
    const canonical = `veloria:local-skymp-ready:v1\n${serverId}\nlocal-v1\n${test.environment.SKYMP_LOCAL_INSTANCE_NONCE}\n7777\n${receipt.pid}\n${receipt.expiresAtUnix}`;
    expect(receipt.mac).toBe(createHmac("sha256", secret).update(canonical).digest("base64url"));
    await runtime.stop();
    await expect(readFile(path.join(test.root, "skymp-readiness.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(calls.at(-1)).toBe("stop-runtime");
  });

  it("fails closed before runtime startup for a rejected server or key version", async () => {
    const test = await fixture();
    let started = false;
    await expect(startPackagedSkyMpRuntime(test.environment, {
      establishBackendHandshake: async () => ({ serverId, keyVersion: "retired-v0" }),
      startRuntime: async () => { started = true; return { stop: async () => undefined }; },
    })).rejects.toThrow("skymp_backend_handshake_invalid");
    expect(started).toBe(false);
    await expect(readFile(path.join(test.root, "skymp-readiness.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
