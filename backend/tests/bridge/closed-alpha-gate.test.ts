import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import {
  CLOSED_ALPHA_CAPABILITIES,
  CLOSED_ALPHA_CHECK_CODES,
  ClosedAlphaReportSchema,
  aggregateClosedAlphaReport,
  canonicalClosedAlphaReport,
  validateClosedAlphaCapabilities,
  validateClosedAlphaCohortBound,
} from "../../src/bridge/rollout/closed-alpha-gate.js";

const generatedAt = "2026-08-09T12:00:00.000Z";
const passingResults = () => CLOSED_ALPHA_CHECK_CODES.map((code) => ({
  code,
  status: "pass" as const,
  detail: { reason: "ok" },
}));

describe("closed-alpha gate contract", () => {
  it("accepts only the exact closed capability allow-list", () => {
    expect(validateClosedAlphaCapabilities([...CLOSED_ALPHA_CAPABILITIES])).toEqual(CLOSED_ALPHA_CAPABILITIES);
    expect(validateClosedAlphaCapabilities([...CLOSED_ALPHA_CAPABILITIES].reverse())).toEqual(CLOSED_ALPHA_CAPABILITIES);

    for (const capabilities of [
      [...CLOSED_ALPHA_CAPABILITIES, "movement"],
      CLOSED_ALPHA_CAPABILITIES.filter((value) => value !== "events"),
      [...CLOSED_ALPHA_CAPABILITIES, "events"],
      ["*", ...CLOSED_ALPHA_CAPABILITIES.slice(1)],
      ["admin", ...CLOSED_ALPHA_CAPABILITIES.slice(1)],
    ]) {
      expect(() => validateClosedAlphaCapabilities(capabilities)).toThrow("closed_alpha_capabilities_invalid");
    }
  });

  it("requires a positive safe cohort bound no greater than the configured maximum", () => {
    expect(validateClosedAlphaCohortBound(1, 25)).toBe(1);
    expect(validateClosedAlphaCohortBound(25, 25)).toBe(25);
    for (const value of [0, -1, 26, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(() => validateClosedAlphaCohortBound(value, 25)).toThrow("closed_alpha_cohort_invalid");
    }
  });

  it("requires every stable result code exactly once in canonical order and derives aggregate failure", () => {
    const results = passingResults();
    results[0] = { code: "migration_ledger", status: "fail", detail: { reason: "not_contiguous" } };
    const report = aggregateClosedAlphaReport({
      generatedAt,
      results,
    });

    expect(report.status).toBe("fail");
    expect(report.results.map(({ code }) => code)).toEqual(CLOSED_ALPHA_CHECK_CODES);
    expect(CLOSED_ALPHA_CHECK_CODES).toContain("inventory_conservation");
    expect(Value.Check(ClosedAlphaReportSchema, report)).toBe(true);
    const reversed = { ...report, results: [...report.results].reverse() };
    expect(Value.Check(ClosedAlphaReportSchema, reversed)).toBe(false);
    expect(() => aggregateClosedAlphaReport({ generatedAt, results: reversed.results })).toThrow("closed_alpha_report_invalid");
  });

  it("emits byte-stable canonical JSON containing only bounded sanitized detail", () => {
    const results = passingResults();
    results[1] = { code: "transport_security", status: "pass", detail: { reason: "tls_required" } };
    results[12] = { code: "outbox_depth", status: "pass", detail: { actual: "12", limit: "1000" } };
    const report = aggregateClosedAlphaReport({ generatedAt, results });

    const canonical = canonicalClosedAlphaReport(report);
    expect(canonical).toBe(`${JSON.stringify(report)}\n`);
    expect(JSON.parse(canonical).results).toHaveLength(16);

    for (const detail of [
      { token: "secret" },
      { accountId: "00000000-0000-4000-8000-000000000001" },
      { actual: "01" },
      { actual: "-1" },
      { reason: "contains whitespace" },
      { reason: "x".repeat(65) },
    ]) {
      const unsafe = passingResults();
      unsafe[0] = { code: "migration_ledger", status: "fail", detail } as never;
      expect(() => aggregateClosedAlphaReport({ generatedAt, results: unsafe })).toThrow("closed_alpha_report_invalid");
    }
  });

  it("rejects missing, duplicate, unknown, reordered, or malformed reports", () => {
    expect(() => aggregateClosedAlphaReport({ generatedAt, results: passingResults().slice(0, -1) }))
      .toThrow("closed_alpha_report_invalid");
    const duplicated = passingResults();
    duplicated[15] = { code: "migration_ledger", status: "pass", detail: { reason: "ok" } };
    expect(() => aggregateClosedAlphaReport({
      generatedAt,
      results: duplicated,
    })).toThrow("closed_alpha_report_invalid");
    const unknown = passingResults();
    unknown[0] = { code: "unknown", status: "pass", detail: { reason: "ok" } } as never;
    expect(() => aggregateClosedAlphaReport({ generatedAt, results: unknown })).toThrow("closed_alpha_report_invalid");
    expect(() => aggregateClosedAlphaReport({
      generatedAt: "today",
      results: passingResults(),
    })).toThrow("closed_alpha_report_invalid");
  });
});
