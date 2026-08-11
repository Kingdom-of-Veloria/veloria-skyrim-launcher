import { describe, expect, it } from "vitest";

import { deriveVerificationState, shouldAutoVerify } from "./verification-state";
import type { VerificationSummary } from "./types";

const now = Date.parse("2026-08-11T16:00:00Z");
const validSummary: VerificationSummary = {
  operationId: "operation-1",
  verificationId: "verification-1",
  validUntil: "2026-08-11T16:30:00Z",
  report: {
    components: [{
      component_id: "veloria-core",
      relative_path: "Data/Platform/Plugins/VeloriaBridge.js",
      expected_size: 4,
      observed_size: 4,
      status: "valid",
      repair_eligible: true,
    }],
  },
  readiness: {
    skseReady: true,
    skympReady: true,
    missingComponents: [],
    blockingReasons: [],
  },
};

describe("verification state", () => {
  it("accepts a fresh valid verification without an account or launch gate", () => {
    expect(deriveVerificationState({ verification: validSummary, nowMs: now })).toEqual({
      valid: true,
      fresh: true,
      repairable: false,
      validCount: 1,
      totalCount: 1,
    });
  });

  it("does not trust an expired verification", () => {
    expect(deriveVerificationState({
      verification: { ...validSummary, validUntil: "2026-08-11T15:59:59Z" },
      nowMs: now,
    }).valid).toBe(false);
  });

  it("requests one fresh verification after a trusted scan finds managed files", () => {
    expect(shouldAutoVerify({
      installationId: "installation-1",
      scannedInstallationId: "installation-1",
      managedFilesPresent: true,
      verification: null,
      nowMs: now,
    })).toBe(true);
  });

  it("does not repeat a still-fresh verification", () => {
    expect(shouldAutoVerify({
      installationId: "installation-1",
      scannedInstallationId: "installation-1",
      managedFilesPresent: true,
      verification: validSummary,
      nowMs: now,
    })).toBe(false);
  });
});
