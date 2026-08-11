import type {
  LocalComponentId,
  LocalComponentSnapshot,
  LocalComponentState,
  LocalWorldRemediationCode,
  LocalWorldSnapshot,
} from "./types";

const COMPONENTS: readonly { componentId: LocalComponentId; label: string }[] = [
  { componentId: "mariadb", label: "MariaDB" },
  { componentId: "redis", label: "Redis" },
  { componentId: "fastify", label: "Fastify Backend" },
  { componentId: "artifact_server", label: "Artifact Server" },
  { componentId: "skymp", label: "SkyMP Server" },
];

const REMEDIATION: Readonly<Record<LocalWorldRemediationCode, string>> = {
  profile_invalid: "The Local Staff Test profile is invalid or expired.",
  runtime_invalid: "A required local runtime needs attention.",
  docker_unavailable: "Docker Desktop needs attention. Start it, then retry the Local World.",
  database_unavailable: "MariaDB needs attention. Retry the Local World.",
  cache_unavailable: "Redis needs attention. Retry the Local World.",
  backend_unavailable: "The local backend needs attention. Retry the Local World.",
  artifact_server_unavailable: "The local artifact server needs attention. Retry the Local World.",
  skymp_unavailable: "The local SkyMP server needs attention. Retry the Local World.",
  operation_in_progress: "A Local World operation is already in progress.",
  stop_incomplete: "The Local World did not stop cleanly. Retry Stop.",
};

export interface LocalWorldComponentView {
  componentId: LocalComponentId;
  label: string;
  statusText: string;
  remediation: string | null;
  tone: "ready" | "working" | "attention" | "stopped";
}

export interface LocalWorldView {
  ready: boolean;
  statusText: string;
  components: readonly LocalWorldComponentView[];
  startEnabled: boolean;
  retryEnabled: boolean;
  stopEnabled: boolean;
  busy: boolean;
}

function stateText(state: LocalComponentState): string {
  switch (state) {
    case "ready": return "Ready";
    case "starting": return "Starting";
    case "stopping": return "Stopping";
    case "needs_attention": return "Needs Attention";
    case "stopped": return "Stopped";
  }
}

function stateTone(state: LocalComponentState): LocalWorldComponentView["tone"] {
  if (state === "ready") return "ready";
  if (state === "starting" || state === "stopping") return "working";
  if (state === "needs_attention") return "attention";
  return "stopped";
}

function validSnapshot(snapshot: LocalWorldSnapshot | null, nowMs: number): boolean {
  if (!snapshot) return false;
  const observed = Date.parse(snapshot.observedAt);
  const validUntil = Date.parse(snapshot.validUntil);
  return Number.isFinite(observed)
    && Number.isFinite(validUntil)
    && observed <= nowMs
    && nowMs < validUntil
    && validUntil > observed
    && snapshot.components.length === COMPONENTS.length
    && COMPONENTS.every((expected, index) => {
      const actual = snapshot.components[index];
      return actual?.componentId === expected.componentId && actual.label === expected.label;
    });
}

export function buildLocalWorldView(
  snapshot: LocalWorldSnapshot | null,
  nowMs: number,
): LocalWorldView {
  const valid = validSnapshot(snapshot, nowMs);
  const byId = new Map<LocalComponentId, LocalComponentSnapshot>();
  if (valid && snapshot) {
    for (const component of snapshot.components) byId.set(component.componentId, component);
  }

  const invalidState: LocalComponentState = snapshot ? "needs_attention" : "stopped";
  const components = COMPONENTS.map((expected): LocalWorldComponentView => {
    const component = byId.get(expected.componentId);
    const state = component?.state ?? invalidState;
    return {
      ...expected,
      statusText: stateText(state),
      remediation: component?.remediationCode ? REMEDIATION[component.remediationCode] : null,
      tone: stateTone(state),
    };
  });
  const busy = valid && (snapshot?.state === "starting" || snapshot?.state === "stopping");
  const ready = valid
    && snapshot?.state === "ready"
    && components.every((component) => component.statusText === "Ready");
  const stopped = valid && snapshot?.state === "stopped";

  return {
    ready,
    statusText: ready ? "Ready" : busy ? stateText(snapshot!.state) : stopped || !snapshot ? "Stopped" : "Needs Attention",
    components,
    startEnabled: !snapshot || stopped,
    retryEnabled: Boolean(snapshot) && !ready && !busy && !stopped,
    stopEnabled: Boolean(snapshot) && (ready || busy || snapshot?.state === "needs_attention"),
    busy,
  };
}
