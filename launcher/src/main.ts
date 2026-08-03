import { Channel, invoke } from "@tauri-apps/api/core";

import "./styles.css";
import type {
  ProgressEvent,
  SelectedInstallation,
  VerificationSummary,
} from "./types";

export interface LauncherBridge {
  selectGameDirectory(): Promise<SelectedInstallation | null>;
  verifyInstallation(
    installationId: string,
    onProgress: (event: ProgressEvent) => void,
  ): Promise<VerificationSummary>;
  repairInstallation(
    installationId: string,
    verificationId: string,
    onProgress: (event: ProgressEvent) => void,
  ): Promise<VerificationSummary>;
}

interface LauncherView {
  dispose(): void;
}

interface ViewState {
  installation: SelectedInstallation | null;
  verification: VerificationSummary | null;
  progress: ProgressEvent | null;
  lastProgressSequence: number;
  busy: "select" | "verify" | "repair" | null;
  message: string;
  error: string;
}

export function createTauriBridge(): LauncherBridge {
  return {
    selectGameDirectory: () => invoke("select_game_directory"),
    verifyInstallation: async (installationId, onProgress) => {
      const [manifestResponse, signatureResponse] = await Promise.all([
        fetch("/manifest-v2.json", { cache: "no-store" }),
        fetch("/manifest-v2.sig", { cache: "no-store" }),
      ]);
      if (!manifestResponse.ok || !signatureResponse.ok) {
        throw new Error("Signed launcher data is unavailable in this development build.");
      }
      const progress = new Channel<ProgressEvent>();
      progress.onmessage = onProgress;
      return invoke("verify_installation", {
        installationId,
        manifestBytes: Array.from(new Uint8Array(await manifestResponse.arrayBuffer())),
        signatureBytes: Array.from(new Uint8Array(await signatureResponse.arrayBuffer())),
        progress,
      });
    },
    repairInstallation: async (installationId, verificationId, onProgress) => {
      const progress = new Channel<ProgressEvent>();
      progress.onmessage = onProgress;
      return invoke("repair_installation", {
        installationId,
        verificationId,
        progress,
      });
    },
  };
}

export function renderLauncher(bridge: LauncherBridge, root: HTMLElement): LauncherView {
  let disposed = false;
  const state: ViewState = {
    installation: null,
    verification: null,
    progress: null,
    lastProgressSequence: 0,
    busy: null,
    message: "Select your Skyrim installation to begin.",
    error: "",
  };

  const acceptProgress = (event: ProgressEvent): void => {
    if (disposed || event.sequence <= state.lastProgressSequence) return;
    state.lastProgressSequence = event.sequence;
    state.progress = event;
    paint();
  };

  const allValid = (): boolean =>
    Boolean(state.verification) &&
    state.verification!.report.components.every((component) => component.status === "valid");

  const hasRepairable = (): boolean =>
    Boolean(state.verification?.report.components.some(
      (component) => component.status !== "valid" && component.repair_eligible,
    ));

  const run = async (kind: NonNullable<ViewState["busy"]>, action: () => Promise<void>) => {
    if (disposed || state.busy) return;
    state.busy = kind;
    state.error = "";
    state.message = "";
    state.progress = null;
    state.lastProgressSequence = 0;
    paint();
    try {
      await action();
    } catch (error) {
      if (!disposed) state.error = safeError(error);
    } finally {
      if (!disposed) {
        state.busy = null;
        paint();
      }
    }
  };

  const paint = (): void => {
    if (disposed) return;
    const validCount = state.verification?.report.components.filter(
      (component) => component.status === "valid",
    ).length ?? 0;
    const totalCount = state.verification?.report.components.length ?? 0;
    const warnings = state.verification?.warnings ?? [];
    const ready = allValid();
    const progressPercent = state.progress && state.progress.total > 0
      ? Math.min(100, Math.round((state.progress.completed / state.progress.total) * 100))
      : 0;

    root.innerHTML = `
      <div class="launcher-shell">
        <header class="brand-bar">
          <div class="brand-mark" aria-hidden="true">V</div>
          <div>
            <p class="brand-name">Kingdoms of Veloria</p>
            <p class="brand-subtitle">Secure launcher foundation</p>
          </div>
          <span class="build-label">Development build</span>
        </header>

        <main class="workspace">
          <section class="intro" aria-labelledby="launcher-title">
            <p class="section-label">Installation integrity</p>
            <h1 id="launcher-title">Prepare your path into Veloria.</h1>
            <p class="intro-copy">Select Skyrim, authenticate the signed asset manifest, and repair only approved Veloria files.</p>
          </section>

          <section class="integrity-panel" aria-label="Integrity controls">
            <div class="selection-row">
              <div>
                <span class="field-label">Skyrim installation</span>
                <strong>${state.installation ? "Installation selected" : "No installation selected"}</strong>
                <small>Private directory paths never appear in the launcher interface.</small>
              </div>
              <button class="button secondary" data-action="select" type="button" aria-busy="${state.busy === "select"}">
                Select Skyrim
              </button>
            </div>

            <div class="status-grid">
              <div class="status-block" data-testid="integrity-summary">
                <span class="field-label">Integrity state</span>
                <strong class="status-title ${ready ? "ready" : hasRepairable() ? "blocked" : ""}">
                  ${ready ? "Ready" : hasRepairable() ? "Required repair" : "Awaiting verification"}
                </strong>
                <small>${totalCount ? `${validCount} of ${totalCount} managed components valid` : ready ? "Signed offline test manifest verified; no managed assets listed." : "Signed managed files have not been checked."}</small>
              </div>
              <div class="status-block" data-testid="compatibility-warnings">
                <span class="field-label">Compatibility</span>
                <strong class="status-title">${warnings.length ? `${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : "No warnings"}</strong>
                <small>${warnings.length ? escapeHtml(warnings.join(" · ")) : "Detect-only findings will appear here."}</small>
              </div>
            </div>

            ${state.progress ? `
              <div class="progress-block" aria-live="polite">
                <div class="progress-copy">
                  <span data-testid="progress-stage">${stageLabel(state.progress.stage)}</span>
                  <span>${progressPercent}%</span>
                </div>
                <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progressPercent}">
                  <span style="width: ${progressPercent}%"></span>
                </div>
              </div>
            ` : ""}

            <div class="actions">
              <button class="button primary" data-action="verify" type="button" aria-busy="${state.busy === "verify"}" ${!state.installation || state.busy ? "disabled" : ""}>Verify</button>
              <button class="button secondary" data-action="repair" type="button" aria-busy="${state.busy === "repair"}" ${!hasRepairable() || state.busy ? "disabled" : ""}>Repair eligible files</button>
              <button class="button play" data-action="play" type="button" ${!ready || state.busy ? "disabled" : ""}>Play</button>
            </div>

            <p class="message" role="status" aria-live="polite">${escapeHtml(state.error || state.message)}</p>
          </section>
        </main>

        <footer>Only signed, redistributable Veloria assets can be repaired.</footer>
      </div>
    `;

    root.querySelector('[data-action="select"]')?.addEventListener("click", () => {
      void run("select", async () => {
        const selected = await bridge.selectGameDirectory();
        if (disposed || !selected) return;
        state.installation = selected;
        state.verification = null;
        state.message = "Installation selected. Verification is ready.";
      });
    });
    root.querySelector('[data-action="verify"]')?.addEventListener("click", () => {
      if (!state.installation) return;
      void run("verify", async () => {
        state.verification = await bridge.verifyInstallation(
          state.installation!.installationId,
          acceptProgress,
        );
        state.message = allValid()
          ? "All required managed files passed verification."
          : "One or more required managed files need repair.";
      });
    });
    root.querySelector('[data-action="repair"]')?.addEventListener("click", () => {
      if (!state.installation || !state.verification) return;
      void run("repair", async () => {
        state.verification = await bridge.repairInstallation(
          state.installation!.installationId,
          state.verification!.verificationId,
          acceptProgress,
        );
        state.message = allValid()
          ? "Repair completed and all managed files are valid."
          : "Repair finished, but verification still reports a blocking issue.";
      });
    });
    root.querySelector('[data-action="play"]')?.addEventListener("click", () => {
      if (!allValid()) return;
      state.message = "Game launching is not enabled in this build.";
      paint();
    });
  };

  paint();
  return {
    dispose: () => {
      disposed = true;
      root.replaceChildren();
    },
  };
}

function stageLabel(stage: ProgressEvent["stage"]): string {
  return {
    scanning: "Scanning",
    hashing: "Hashing",
    downloading: "Downloading",
    promoting: "Installing safely",
    complete: "Complete",
  }[stage];
}

function safeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "The launcher could not complete that operation.";
}

function escapeHtml(value: string): string {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}

const app = document.querySelector<HTMLElement>("#app");
if (app) renderLauncher(createTauriBridge(), app);
