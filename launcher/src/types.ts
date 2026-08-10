export type IntegrityStatus =
  | "valid"
  | "missing"
  | "size-mismatch"
  | "hash-mismatch"
  | "unsafe-path";

export type ProgressStage =
  | "scanning"
  | "hashing"
  | "downloading"
  | "promoting"
  | "complete";

export interface SelectedInstallation {
  installationId: string;
  skyrimRuntime: string | null;
  skseRuntime: string | null;
}

export interface ComponentVerification {
  component_id: string;
  relative_path: string;
  expected_size: number;
  observed_size: number | null;
  status: IntegrityStatus;
  repair_eligible: boolean;
}

export interface VerificationReport {
  components: ComponentVerification[];
}

export interface VerificationSummary {
  operationId: string;
  verificationId: string;
  report: VerificationReport;
  readiness: ClientReadiness;
  warnings?: string[];
}

export interface ClientReadiness {
  skseReady: boolean;
  skympReady: boolean;
  missingComponents: string[];
  blockingReasons: string[];
}

export interface ProgressEvent {
  sequence: number;
  stage: ProgressStage;
  completed: number;
  total: number;
}

export interface AccountSession {
  sessionId: string;
  username: string;
  role: string;
  whitelisted: boolean;
  approvedCharacter: boolean;
  refreshExpiresAt: string;
}

export interface LaunchReceipt {
  launched: boolean;
}

export interface GameLinkApproval {
  accepted: boolean;
}

export type UpdateGateState =
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "downloading"; version: string; downloaded: number; total: number | null }
  | { kind: "installing"; version: string }
  | { kind: "relaunching"; version: string }
  | { kind: "blocked"; message: string };

export interface UpdateAdapter {
  run(onState: (state: UpdateGateState) => void): Promise<"current" | "relaunching">;
}
