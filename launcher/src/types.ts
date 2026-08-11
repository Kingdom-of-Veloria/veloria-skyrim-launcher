export type IntegrityStatus =
  | "valid"
  | "missing"
  | "size-mismatch"
  | "hash-mismatch"
  | "unsafe-path";

export type ProgressStage =
  | "preparing"
  | "scanning"
  | "hashing"
  | "downloading"
  | "staging"
  | "promoting"
  | "complete"
  | "failed"
  | "cancelled";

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
  validUntil: string;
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
  awaitingGameLink?: boolean;
}

export interface GameLinkApproval {
  accepted: boolean;
}

export type PrerequisiteGateState =
  | "checking"
  | "ready"
  | "missing"
  | "incompatible"
  | "order_invalid"
  | "unsupported_manager"
  | "download_available"
  | "manual_install_required"
  | "failed";

export type PrerequisiteAction =
  | "none"
  | "install-skyrim"
  | "open-official-page"
  | "install-signed-package"
  | "scan-again";

export interface PrerequisiteGate {
  componentId: string;
  state: PrerequisiteGateState;
  observedVersion?: string | null;
  expectedVersion?: string | null;
  summary: string;
  remediation: string;
  action?: PrerequisiteAction;
}

export interface PrerequisiteSummary {
  gates: PrerequisiteGate[];
  managedFilesPresent?: boolean;
}

export type LocalServiceState = "online" | "not_ready" | "unavailable" | "profile_expired";

export interface LocalStackReadiness {
  backend: LocalServiceState;
  skymp: LocalServiceState;
  observedAt: string;
  validUntil: string;
}

export type LocalComponentId =
  | "mariadb"
  | "redis"
  | "fastify"
  | "artifact_server"
  | "skymp";

export type LocalComponentState =
  | "stopped"
  | "starting"
  | "ready"
  | "needs_attention"
  | "stopping";

export type LocalWorldState = LocalComponentState;

export type LocalWorldRemediationCode =
  | "profile_invalid"
  | "runtime_invalid"
  | "docker_unavailable"
  | "database_unavailable"
  | "cache_unavailable"
  | "backend_unavailable"
  | "artifact_server_unavailable"
  | "skymp_unavailable"
  | "operation_in_progress"
  | "stop_incomplete";

export interface LocalComponentSnapshot {
  componentId: LocalComponentId;
  label: string;
  state: LocalComponentState;
  remediationCode: LocalWorldRemediationCode | null;
}

export interface LocalWorldSnapshot {
  operationId: string | null;
  state: LocalWorldState;
  components: readonly LocalComponentSnapshot[];
  observedAt: string;
  validUntil: string;
}

export interface LaunchGateSnapshot {
  profileReady: boolean;
  localStackReady: boolean;
  accountReady: boolean;
  prerequisitesReady: boolean;
  veloriaFilesReady: boolean;
  verificationFresh: boolean;
  blockingCodes: string[];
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
