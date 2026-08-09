import { describe, expect, it } from "vitest";
import { CLOSED_ALPHA_CHECK_CODES, aggregateClosedAlphaReport } from "../../src/bridge/rollout/closed-alpha-gate.js";
import {
  loadClosedAlphaRuntime,
  runClosedAlphaPreflightCli,
  type ClosedAlphaPreflightRuntime,
} from "../../src/bridge/rollout/closed-alpha-preflight-cli.js";

const generatedAt = "2026-08-09T12:00:00.000Z";

function report(status: "pass" | "fail") {
  return aggregateClosedAlphaReport({
    generatedAt,
    results: CLOSED_ALPHA_CHECK_CODES.map((code) => ({
      code,
      status,
      detail: { reason: status === "pass" ? "ok" : "not_ready" },
    })),
  });
}

function runtime(result: ReturnType<typeof report> | Error): ClosedAlphaPreflightRuntime {
  return {
    evaluate: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
    close: async () => undefined,
  };
}

describe("closed-alpha preflight operator CLI", () => {
  it.each([
    ["pass", 0],
    ["fail", 1],
  ] as const)("prints one canonical %s report and returns the expected exit code", async (status, expectedCode) => {
    let output = "";
    const exitCode = await runClosedAlphaPreflightCli({
      env: {},
      stdout: { write: (chunk) => { output += chunk; } },
      createRuntime: async () => runtime(report(status)),
      clock: () => new Date(generatedAt),
    });
    expect(exitCode).toBe(expectedCode);
    expect(output.split("\n").filter(Boolean)).toHaveLength(1);
    expect(output).toBe(`${JSON.stringify(report(status))}\n`);
  });

  it.each(["configuration_invalid", "mysql://operator:database-secret@db.invalid/prod?token=nonce"])(
    "normalizes configuration and connection failure %s to one sanitized report",
    async (message) => {
      let output = "";
      const exitCode = await runClosedAlphaPreflightCli({
        env: { DATABASE_URL: message, TOKEN_PEPPER: "pepper-secret" },
        stdout: { write: (chunk) => { output += chunk; } },
        createRuntime: async () => { throw new Error(message); },
        clock: () => new Date(generatedAt),
      });
      expect(exitCode).toBe(2);
      expect(output.split("\n").filter(Boolean)).toHaveLength(1);
      expect(output).toContain('"reason":"preflight_unavailable"');
      expect(output).not.toContain(message);
      expect(output).not.toContain("pepper-secret");
      expect(output).not.toMatch(/mysql:\/\/|token|nonce|secret/iu);
    },
  );

  it("fails closed when an evaluator returns a partial pass report", async () => {
    let output = "";
    const partial = {
      version: 1 as const,
      status: "pass" as const,
      generatedAt,
      results: [{ code: "migration_ledger" as const, status: "pass" as const, detail: { reason: "ok" } }],
    };
    const exitCode = await runClosedAlphaPreflightCli({
      env: {}, stdout: { write: (chunk) => { output += chunk; } },
      createRuntime: async () => runtime(partial as never), clock: () => new Date(generatedAt),
    });
    expect(exitCode).toBe(2);
    expect(JSON.parse(output).results).toHaveLength(16);
    expect(output).toContain('"status":"fail"');
  });

  it("uses the existing validated app configuration plus bounded closed-alpha settings", () => {
    const env = {
      NODE_ENV: "test",
      DATABASE_URL: "mysql://operator:password@127.0.0.1/veloria_test",
      PUBLIC_ORIGIN: "https://api.kingdomsofveloria.com",
      CLOSED_ALPHA_CANARY_SERVER_ID: "019b3000-0000-7000-8000-000000000001",
      CLOSED_ALPHA_CANARY_CHARACTER_IDS: "019b3000-0000-7000-8000-000000000003,019b3000-0000-7000-8000-000000000004",
      CLOSED_ALPHA_CANARY_ZONE_ID: "019b3000-0000-7000-8000-000000000002",
      CLOSED_ALPHA_COHORT_BOUND: "2",
      CLOSED_ALPHA_MAX_COHORT: "25",
      CLOSED_ALPHA_MAX_SNAPSHOT_BYTES: "524288",
      CLOSED_ALPHA_MAX_OUTBOX_DEPTH: "1000",
      CLOSED_ALPHA_MAX_OUTBOX_AGE_SECONDS: "60",
    };
    expect(loadClosedAlphaRuntime(env).preflight).toMatchObject({
      cohortBound: 2,
      maximumCohort: 25,
      maximumSnapshotBytes: 524_288,
      maximumOutboxDepth: 1_000,
      maximumOutboxAgeSeconds: 60,
      productionLike: false,
      apiOrigin: "https://api.kingdomsofveloria.com",
    });
    for (const changed of [
      { CLOSED_ALPHA_COHORT_BOUND: "0" },
      { CLOSED_ALPHA_MAX_OUTBOX_DEPTH: "-1" },
      { CLOSED_ALPHA_CANARY_CHARACTER_IDS: "" },
      { CLOSED_ALPHA_CANARY_SERVER_ID: "raw-account-id" },
    ]) {
      expect(() => loadClosedAlphaRuntime({ ...env, ...changed })).toThrow("configuration_invalid");
    }
  });
});
