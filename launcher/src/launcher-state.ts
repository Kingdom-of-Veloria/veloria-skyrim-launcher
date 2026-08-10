import type {
  PrerequisiteSummary,
  ProgressEvent,
  VerificationSummary,
} from "./types";

export type LauncherOperation = "scan" | "verify" | "repair" | "install";

export type OperationState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "active";
      readonly operation: LauncherOperation;
      readonly lastSequence: number;
      readonly progress: ProgressEvent | null;
    }
  | { readonly kind: "failed"; readonly operation: LauncherOperation; readonly code: string }
  | { readonly kind: "complete"; readonly operation: LauncherOperation }
  | { readonly kind: "cancelled"; readonly operation: LauncherOperation };

export interface LauncherState {
  readonly operation: OperationState;
  readonly lastCompletedPrerequisites: PrerequisiteSummary | null;
  readonly lastCompletedVerification: VerificationSummary | null;
}

export const initialLauncherState: LauncherState = {
  operation: { kind: "idle" },
  lastCompletedPrerequisites: null,
  lastCompletedVerification: null,
};

export type LauncherStateEvent =
  | { readonly type: "operation_started"; readonly operation: LauncherOperation }
  | {
      readonly type: "progress_received";
      readonly operation: LauncherOperation;
      readonly progress: ProgressEvent;
    }
  | {
      readonly type: "operation_completed";
      readonly operation: LauncherOperation;
      readonly prerequisites?: PrerequisiteSummary;
      readonly verification?: VerificationSummary;
    }
  | {
      readonly type: "operation_failed";
      readonly operation: LauncherOperation;
      readonly code: string;
    }
  | { readonly type: "operation_cancelled"; readonly operation: LauncherOperation };

export function reduceLauncherState(
  state: LauncherState,
  event: LauncherStateEvent,
): LauncherState {
  if (event.type === "operation_started") {
    return {
      ...state,
      operation: {
        kind: "active",
        operation: event.operation,
        lastSequence: 0,
        progress: null,
      },
    };
  }

  if (event.type === "progress_received") {
    if (
      state.operation.kind !== "active"
      || state.operation.operation !== event.operation
      || event.progress.sequence <= state.operation.lastSequence
    ) {
      return state;
    }
    return {
      ...state,
      operation: {
        ...state.operation,
        lastSequence: event.progress.sequence,
        progress: event.progress,
      },
    };
  }

  if (state.operation.kind !== "active" || state.operation.operation !== event.operation) {
    return state;
  }

  if (event.type === "operation_completed") {
    return {
      operation: { kind: "complete", operation: event.operation },
      lastCompletedPrerequisites:
        event.prerequisites ?? state.lastCompletedPrerequisites,
      lastCompletedVerification:
        event.verification ?? state.lastCompletedVerification,
    };
  }
  if (event.type === "operation_failed") {
    return {
      ...state,
      operation: {
        kind: "failed",
        operation: event.operation,
        code: event.code,
      },
    };
  }
  return {
    ...state,
    operation: { kind: "cancelled", operation: event.operation },
  };
}
