import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

export const CLOSED_ALPHA_CAPABILITIES = [
  "admission",
  "actions",
  "economy.transfer",
  "events",
  "inventory.mutate",
  "world-drop.claim",
  "world-cells.lease",
  "world-cells.mutate",
] as const;

export const CLOSED_ALPHA_CHECK_CODES = [
  "migration_ledger",
  "transport_security",
  "canary_server",
  "canary_capabilities",
  "cohort_bound",
  "canary_aggregates",
  "world_zone_membership",
  "binding_conflicts",
  "snapshot_size",
  "quarantined_outbox",
  "unfinished_work",
  "corrupt_outcomes",
  "outbox_depth",
  "outbox_age",
  "economy_conservation",
  "inventory_conservation",
] as const;

const isoTimestampPattern = "^[0-9]{4}-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z$";
const decimalPattern = "^(0|[1-9][0-9]{0,19})$";
const reasonPattern = "^[a-z][a-z0-9_]{0,63}$";
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

const ClosedAlphaCheckCodeSchema = Type.Union(CLOSED_ALPHA_CHECK_CODES.map((code) => Type.Literal(code)));
export const ClosedAlphaResultDetailSchema = Type.Object({
  actual: Type.Optional(Type.String({ minLength: 1, maxLength: 20, pattern: decimalPattern })),
  limit: Type.Optional(Type.String({ minLength: 1, maxLength: 20, pattern: decimalPattern })),
  reason: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: reasonPattern })),
}, { additionalProperties: false });
export const ClosedAlphaCheckResultSchema = Type.Object({
  code: ClosedAlphaCheckCodeSchema,
  status: Type.Union([Type.Literal("pass"), Type.Literal("fail")]),
  detail: ClosedAlphaResultDetailSchema,
}, { additionalProperties: false });
const ClosedAlphaOrderedResultsSchema: TSchema = Type.Tuple(CLOSED_ALPHA_CHECK_CODES.map((code) => Type.Object({
  code: Type.Literal(code),
  status: Type.Union([Type.Literal("pass"), Type.Literal("fail")]),
  detail: ClosedAlphaResultDetailSchema,
}, { additionalProperties: false })));
export const ClosedAlphaReportSchema: TSchema = Type.Object({
  version: Type.Literal(1),
  status: Type.Union([Type.Literal("pass"), Type.Literal("fail")]),
  generatedAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoTimestampPattern }),
  results: ClosedAlphaOrderedResultsSchema,
}, { additionalProperties: false });

export type ClosedAlphaCheckCode = typeof CLOSED_ALPHA_CHECK_CODES[number];
export type ClosedAlphaResultDetail = Static<typeof ClosedAlphaResultDetailSchema>;
export type ClosedAlphaCheckResult = Static<typeof ClosedAlphaCheckResultSchema>;
export interface ClosedAlphaReport {
  version: 1;
  status: "pass" | "fail";
  generatedAt: string;
  results: ClosedAlphaCheckResult[];
}

export class ClosedAlphaContractError extends Error {
  constructor(code: "closed_alpha_capabilities_invalid" | "closed_alpha_cohort_invalid" | "closed_alpha_report_invalid") {
    super(code);
    this.name = "ClosedAlphaContractError";
  }
}

function isCanonicalDecimal(value: string): boolean {
  if (!/^(0|[1-9][0-9]{0,19})$/u.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed <= maximumUnsignedBigInt && parsed.toString() === value;
  } catch {
    return false;
  }
}

function hasOnlyOwnDataProperties(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !expected.includes(key))) return false;
  return keys.every((key) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && descriptor.enumerable && "value" in descriptor;
  });
}

export function validateClosedAlphaCapabilities(input: readonly string[]): typeof CLOSED_ALPHA_CAPABILITIES {
  if (input.length !== CLOSED_ALPHA_CAPABILITIES.length || new Set(input).size !== input.length) {
    throw new ClosedAlphaContractError("closed_alpha_capabilities_invalid");
  }
  const supplied = new Set(input);
  for (const capability of CLOSED_ALPHA_CAPABILITIES) {
    if (!supplied.has(capability)) throw new ClosedAlphaContractError("closed_alpha_capabilities_invalid");
  }
  return CLOSED_ALPHA_CAPABILITIES;
}

export function validateClosedAlphaCohortBound(value: number, maximum: number): number {
  if (!Number.isSafeInteger(maximum) || maximum <= 0 || !Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new ClosedAlphaContractError("closed_alpha_cohort_invalid");
  }
  return value;
}

export function aggregateClosedAlphaReport(input: {
  readonly generatedAt: string;
  readonly results: readonly ClosedAlphaCheckResult[];
}): ClosedAlphaReport {
  if (!hasOnlyOwnDataProperties(input, ["generatedAt", "results"]) ||
    !Array.isArray(input.results) ||
    input.results.length !== CLOSED_ALPHA_CHECK_CODES.length) {
    throw new ClosedAlphaContractError("closed_alpha_report_invalid");
  }
  const results: ClosedAlphaCheckResult[] = [];
  for (const [index, result] of input.results.entries()) {
    if (!hasOnlyOwnDataProperties(result, ["code", "status", "detail"]) ||
      !Value.Check(ClosedAlphaCheckResultSchema, result) ||
      result.code !== CLOSED_ALPHA_CHECK_CODES[index] ||
      !hasOnlyOwnDataProperties(result.detail, ["actual", "limit", "reason"]) ||
      (result.detail.actual !== undefined && !isCanonicalDecimal(result.detail.actual)) ||
      (result.detail.limit !== undefined && !isCanonicalDecimal(result.detail.limit))) {
      throw new ClosedAlphaContractError("closed_alpha_report_invalid");
    }
    results.push({ code: result.code, status: result.status, detail: { ...result.detail } });
  }
  const report: ClosedAlphaReport = {
    version: 1,
    status: results.every(({ status }) => status === "pass") ? "pass" : "fail",
    generatedAt: input.generatedAt,
    results,
  };
  if (!Value.Check(ClosedAlphaReportSchema, report)) throw new ClosedAlphaContractError("closed_alpha_report_invalid");
  return report;
}

export function canonicalClosedAlphaReport(report: ClosedAlphaReport): string {
  if (!Value.Check(ClosedAlphaReportSchema, report)) throw new ClosedAlphaContractError("closed_alpha_report_invalid");
  const canonical = {
    version: report.version,
    status: report.status,
    generatedAt: report.generatedAt,
    results: report.results.map((result) => ({
      code: result.code,
      status: result.status,
      detail: {
        ...(result.detail.actual === undefined ? {} : { actual: result.detail.actual }),
        ...(result.detail.limit === undefined ? {} : { limit: result.detail.limit }),
        ...(result.detail.reason === undefined ? {} : { reason: result.detail.reason }),
      },
    })),
  };
  return `${JSON.stringify(canonical)}\n`;
}
