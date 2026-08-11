import { describe, expect, it } from "vitest";

import {
  initialLauncherState,
  reduceLauncherState,
  type LauncherState,
} from "./launcher-state";
import type { PrerequisiteSummary, VerificationSummary } from "./types";

const prerequisites: PrerequisiteSummary = {
  gates: [{
    componentId: "skyrim-runtime",
    state: "ready",
    summary: "Ready",
    remediation: "None",
  }],
};

const verification: VerificationSummary = {
  operationId: "operation-1",
  verificationId: "verification-1",
  validUntil: "2099-08-11T16:30:00Z",
  report: { components: [] },
  readiness: {
    skseReady: true,
    skympReady: true,
    missingComponents: [],
    blockingReasons: [],
  },
};

function verifiedState(): LauncherState {
  return {
    ...initialLauncherState,
    lastCompletedPrerequisites: prerequisites,
    lastCompletedVerification: verification,
  };
}

describe("launcher operation reducer", () => {
  it("preserves completed results when a new operation starts and then fails", () => {
    const active = reduceLauncherState(verifiedState(), {
      type: "operation_started",
      operation: "verify",
    });
    const failed = reduceLauncherState(active, {
      type: "operation_failed",
      operation: "verify",
      code: "manifest_rejected",
    });

    expect(active.lastCompletedPrerequisites).toEqual(prerequisites);
    expect(active.lastCompletedVerification).toEqual(verification);
    expect(failed.lastCompletedPrerequisites).toEqual(prerequisites);
    expect(failed.lastCompletedVerification).toEqual(verification);
    expect(failed.operation).toEqual({
      kind: "failed",
      operation: "verify",
      code: "manifest_rejected",
    });
  });

  it("ignores stale or cross-operation progress", () => {
    const active = reduceLauncherState(initialLauncherState, {
      type: "operation_started",
      operation: "scan",
    });
    const current = reduceLauncherState(active, {
      type: "progress_received",
      operation: "scan",
      progress: { sequence: 4, stage: "scanning", completed: 3, total: 8 },
    });
    const stale = reduceLauncherState(current, {
      type: "progress_received",
      operation: "scan",
      progress: { sequence: 3, stage: "scanning", completed: 2, total: 8 },
    });
    const foreign = reduceLauncherState(current, {
      type: "progress_received",
      operation: "verify",
      progress: { sequence: 5, stage: "hashing", completed: 1, total: 1 },
    });

    expect(stale).toBe(current);
    expect(foreign).toBe(current);
  });

  it("records completed results only on successful terminal events", () => {
    const scanning = reduceLauncherState(initialLauncherState, {
      type: "operation_started",
      operation: "scan",
    });
    const scanComplete = reduceLauncherState(scanning, {
      type: "operation_completed",
      operation: "scan",
      prerequisites,
    });
    const verifying = reduceLauncherState(scanComplete, {
      type: "operation_started",
      operation: "verify",
    });
    const verifyComplete = reduceLauncherState(verifying, {
      type: "operation_completed",
      operation: "verify",
      verification,
    });

    expect(scanComplete.operation).toEqual({ kind: "complete", operation: "scan" });
    expect(scanComplete.lastCompletedPrerequisites).toEqual(prerequisites);
    expect(verifyComplete.operation).toEqual({ kind: "complete", operation: "verify" });
    expect(verifyComplete.lastCompletedVerification).toEqual(verification);
  });

  it("moves every active operation to an explicit failed, complete, or cancelled terminal", () => {
    for (const terminal of [
      { type: "operation_failed" as const, operation: "scan" as const, code: "scan_failed" },
      { type: "operation_completed" as const, operation: "scan" as const, prerequisites },
      { type: "operation_cancelled" as const, operation: "scan" as const },
    ]) {
      const active = reduceLauncherState(initialLauncherState, {
        type: "operation_started",
        operation: "scan",
      });
      const ended = reduceLauncherState(active, terminal);
      expect(ended.operation.kind).not.toBe("active");
      expect(["failed", "complete", "cancelled"]).toContain(ended.operation.kind);
    }
  });
});
