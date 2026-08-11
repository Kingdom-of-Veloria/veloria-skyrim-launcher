import type { VerificationSummary } from "./types";

export interface VerificationStateInput {
  readonly verification: VerificationSummary | null;
  readonly nowMs: number;
}

export interface VerificationStateView {
  readonly valid: boolean;
  readonly fresh: boolean;
  readonly repairable: boolean;
  readonly validCount: number;
  readonly totalCount: number;
}

export interface AutoVerifyInput extends VerificationStateInput {
  readonly installationId: string | null;
  readonly scannedInstallationId: string | null;
  readonly managedFilesPresent: boolean;
}

export function deriveVerificationState(input: VerificationStateInput): VerificationStateView {
  const components = input.verification?.report.components ?? [];
  const expiresAt = input.verification ? Date.parse(input.verification.validUntil) : Number.NaN;
  const fresh = Number.isFinite(expiresAt) && expiresAt > input.nowMs;
  const validCount = components.filter((component) => component.status === "valid").length;
  return Object.freeze({
    valid: fresh && validCount === components.length,
    fresh,
    repairable: components.some(
      (component) => component.status !== "valid" && component.repair_eligible,
    ),
    validCount,
    totalCount: components.length,
  });
}

export function shouldAutoVerify(input: AutoVerifyInput): boolean {
  if (
    !input.installationId
    || input.scannedInstallationId !== input.installationId
    || !input.managedFilesPresent
  ) return false;
  return !deriveVerificationState(input).fresh;
}
