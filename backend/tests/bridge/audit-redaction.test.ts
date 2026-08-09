import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GameplayAuditError,
  writeGameplayAudit,
  type GameplayAuditInput,
} from "../../src/bridge/audit/write-gameplay-audit.js";

const serverId = "01989c50-0000-7000-8000-000000000101";
const characterId = "01989c50-0000-7000-8000-000000000102";
const correlationId = "01989c50-0000-7000-8000-000000000103";
const auditId = "01989c50-0000-7000-8000-000000000104";
const createdAt = new Date("2026-08-04T12:00:00.000Z");

function validInput(): GameplayAuditInput {
  return {
    serverId,
    characterId,
    actionType: "bridge.observation.v1",
    aggregateType: "bridge-observation",
    aggregateId: characterId,
    beforeVersion: 0n,
    afterVersion: 1n,
    outcomeCode: "accepted",
    correlationId,
  };
}

function validEconomyInput(outcomeCode: "accepted" | "rejected" = "accepted"): GameplayAuditInput {
  return {
    serverId,
    characterId,
    actionType: "economy.transfer.v1",
    aggregateType: "character-wallet",
    aggregateId: characterId,
    beforeVersion: outcomeCode === "accepted" ? 7n : null,
    afterVersion: outcomeCode === "accepted" ? 8n : null,
    outcomeCode,
    correlationId,
  };
}

function compileFixture(name: string) {
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/lib/tsc.js", import.meta.url));
  const fixture = fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  return spawnSync(process.execPath, [
    tsc,
    "--ignoreConfig",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "--types", "node",
    "--target", "ES2024",
    "--module", "NodeNext",
    "--moduleResolution", "NodeNext",
    fixture,
  ], { encoding: "utf8" });
}

describe("allow-listed gameplay audit", () => {
  it("accepts the scalar contract at compile time and rejects secret-bearing fields", () => {
    const accepted = compileFixture("audit-input-valid.ts");
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);

    const rejected = compileFixture("audit-input-invalid.ts");
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).toMatch(/password.*does not exist/isu);
  }, 30_000);

  it("writes only explicit scalar fields through the caller-owned connection", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = {
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [{ affectedRows: 1 }];
      },
    };

    await expect(writeGameplayAudit(connection as never, validInput(), { id: auditId, createdAt }))
      .resolves.toEqual({ ...validInput(), id: auditId, createdAt });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("INSERT INTO gameplay_audit");
    expect(calls[0]?.values).toEqual([
      Buffer.from(auditId.replaceAll("-", ""), "hex"),
      Buffer.from(serverId.replaceAll("-", ""), "hex"),
      null,
      Buffer.from(characterId.replaceAll("-", ""), "hex"),
      "bridge.observation.v1",
      "bridge-observation",
      characterId,
      "0",
      "1",
      "accepted",
      Buffer.from(correlationId.replaceAll("-", ""), "hex"),
      createdAt,
    ]);
  });

  it.each(["accepted", "rejected"] as const)("allows the registered economy wallet %s projection without balances or actor references", async (outcomeCode) => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const connection = { execute: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return [{ affectedRows: 1 }]; } };
    await expect(writeGameplayAudit(connection as never, validEconomyInput(outcomeCode), { id: auditId, createdAt }))
      .resolves.toMatchObject({ actionType: "economy.transfer.v1", aggregateType: "character-wallet", outcomeCode });
    expect(JSON.stringify(calls)).not.toMatch(/actor|idempotency|balance_minor/iu);
  });

  it.each([
    "request", "response", "error", "headers", "account", "intent", "payload", "ticket",
    "password", "cookie", "authorization", "hmac", "databaseUrl", "redisUrl", "email", "ip",
    "nonce", "idempotencyDigest", "idempotencyKey", "actorReference", "balanceMinor", "inventory",
  ])("rejects the forbidden runtime field %s before SQL", async (forbiddenField) => {
    let sqlCalled = false;
    const connection = { execute: async () => { sqlCalled = true; return [{ affectedRows: 1 }]; } };
    const input = { ...validInput(), [forbiddenField]: `private-${forbiddenField}` } as GameplayAuditInput;

    await expect(writeGameplayAudit(connection as never, input, { id: auditId, createdAt }))
      .rejects.toBeInstanceOf(GameplayAuditError);
    expect(sqlCalled).toBe(false);
  });

  it("rejects symbol-keyed runtime data before SQL", async () => {
    let sqlCalled = false;
    const connection = { execute: async () => { sqlCalled = true; return [{ affectedRows: 1 }]; } };
    const input = validInput() as GameplayAuditInput & { [key: symbol]: unknown };
    input[Symbol("secret")] = "private-symbol-value";

    await expect(writeGameplayAudit(connection as never, input, { id: auditId, createdAt }))
      .rejects.toBeInstanceOf(GameplayAuditError);
    expect(sqlCalled).toBe(false);
  });

  it("rejects accessors and custom prototypes without reading or writing", async () => {
    let sqlCalled = false;
    let getterReads = 0;
    const connection = { execute: async () => { sqlCalled = true; return [{ affectedRows: 1 }]; } };
    const accessor = { ...validInput() };
    Object.defineProperty(accessor, "actionType", {
      enumerable: true,
      get: () => { getterReads += 1; return getterReads === 1 ? "bridge.observation.v1" : "secret-bearing-value"; },
    });
    await expect(writeGameplayAudit(connection as never, accessor as GameplayAuditInput, { id: auditId, createdAt }))
      .rejects.toBeInstanceOf(GameplayAuditError);
    expect(getterReads).toBe(0);
    expect(sqlCalled).toBe(false);

    const inherited = Object.assign(Object.create({ secret: "private" }) as object, validInput());
    await expect(writeGameplayAudit(connection as never, inherited as GameplayAuditInput, { id: auditId, createdAt }))
      .rejects.toBeInstanceOf(GameplayAuditError);
    expect(sqlCalled).toBe(false);
  });

  it("rejects a stateful Proxy before any field read or SQL", async () => {
    let sqlCalled = false;
    let reads = 0;
    const connection = { execute: async () => { sqlCalled = true; return [{ affectedRows: 1 }]; } };
    const input = new Proxy(validInput(), {
      get(target, property, receiver) {
        if (property === "aggregateId") {
          reads += 1;
          return reads % 2 === 1 ? Reflect.get(target, property, receiver) : correlationId;
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(writeGameplayAudit(connection as never, input, { id: auditId, createdAt }))
      .rejects.toBeInstanceOf(GameplayAuditError);
    expect(reads).toBe(0);
    expect(sqlCalled).toBe(false);
  });

  it.each([
    ["unregistered action", { actionType: "inventory.move.v1" }],
    ["unregistered aggregate", { aggregateType: "inventory" }],
    ["unstable outcome", { outcomeCode: "password=private" }],
    ["negative before version", { beforeVersion: -1n }],
    ["overflow after version", { afterVersion: 18_446_744_073_709_551_616n }],
    ["reverse versions", { beforeVersion: 2n, afterVersion: 1n }],
    ["invalid timestamp", { createdAt: new Date(Number.NaN) }],
  ])("fails closed for %s", async (_label, mutation) => {
    const connection = { execute: async () => [{ affectedRows: 1 }] };
    const trusted = { id: auditId, createdAt, ...("createdAt" in mutation ? mutation : {}) };
    const input = { ...validInput(), ...("createdAt" in mutation ? {} : mutation) } as GameplayAuditInput;
    await expect(writeGameplayAudit(connection as never, input, trusted))
      .rejects.toMatchObject({ code: "gameplay_audit_invalid" });
  });
});
