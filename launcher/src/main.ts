import { Channel, invoke } from "@tauri-apps/api/core";

import "./styles.css";
import type {
  AccountSession,
  GameLinkApproval,
  LaunchReceipt,
  ProgressEvent,
  SelectedInstallation,
  VerificationSummary,
} from "./types";

export interface LauncherBridge {
  restoreSession(): Promise<AccountSession | null>;
  login(identity: string, password: string, remember: boolean): Promise<AccountSession>;
  logout(sessionId: string): Promise<void>;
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
  launchGame(
    sessionId: string,
    installationId: string,
    verificationId: string,
  ): Promise<LaunchReceipt>;
  approveGameLink(sessionId: string, userCode: string): Promise<GameLinkApproval>;
}

interface LauncherView {
  dispose(): void;
}

interface ViewState {
  session: AccountSession | null;
  installation: SelectedInstallation | null;
  verification: VerificationSummary | null;
  progress: ProgressEvent | null;
  lastProgressSequence: number;
  busy: "auth" | "select" | "verify" | "repair" | "launch" | "approve" | null;
  gameLaunched: boolean;
  message: string;
  error: string;
}

export function createTauriBridge(): LauncherBridge {
  return {
    restoreSession: () => invoke("restore_session"),
    login: (identity, password, remember) => invoke("login", { identity, password, remember }),
    logout: (sessionId) => invoke("logout", { sessionId }),
    selectGameDirectory: () => invoke("select_game_directory"),
    verifyInstallation: async (installationId, onProgress) => {
      const progress = new Channel<ProgressEvent>();
      progress.onmessage = onProgress;
      return invoke("verify_installation", {
        installationId,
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
    launchGame: (sessionId, installationId, verificationId) => invoke("launch_game", {
      sessionId,
      installationId,
      verificationId,
    }),
    approveGameLink: (sessionId, userCode) => invoke("approve_game_link", { sessionId, userCode }),
  };
}

export function renderLauncher(bridge: LauncherBridge, root: HTMLElement): LauncherView {
  let disposed = false;
  const state: ViewState = {
    session: null,
    installation: null,
    verification: null,
    progress: null,
    lastProgressSequence: 0,
    busy: null,
    gameLaunched: false,
    message: "Select your Skyrim installation to begin.",
    error: "",
  };

  const acceptProgress = (event: ProgressEvent): void => {
    if (disposed || event.sequence <= state.lastProgressSequence) return;
    state.lastProgressSequence = event.sequence;
    state.progress = event;
    paint();
  };

  const integrityValid = (): boolean =>
    Boolean(state.verification) &&
    state.verification!.report.components.every((component) => component.status === "valid");

  const clientReady = (): boolean =>
    integrityValid()
    && state.verification?.readiness.skseReady === true
    && state.verification?.readiness.skympReady === true;

  const accountReady = (): boolean =>
    Boolean(state.session?.whitelisted && state.session?.approvedCharacter);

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
    const ready = clientReady();
    const launchReady = ready && accountReady();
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
            <div class="selection-row account-row">
              ${state.session ? `
                <div>
                  <span class="field-label">Account</span>
                  <strong>${escapeHtml(state.session.username)} · ${escapeHtml(titleCase(state.session.role))}</strong>
                  <small>${state.session.whitelisted ? state.session.approvedCharacter ? "Account and character approved" : "Approved character required" : "Whitelist required"}</small>
                </div>
                <button class="button secondary" data-action="logout" type="button" ${state.busy ? "disabled" : ""}>Sign out</button>
              ` : `
                <form class="login-form" data-action="login">
                  <div>
                    <span class="field-label">Account sign in</span>
                    <div class="login-fields">
                      <input data-field="identity" autocomplete="username" maxlength="320" placeholder="Username or email" required>
                      <input data-field="password" type="password" autocomplete="current-password" maxlength="1024" placeholder="Password" required>
                    </div>
                    <label class="remember"><input data-field="remember" type="checkbox" checked> Remember me securely for up to 30 days</label>
                  </div>
                  <button class="button primary" type="submit" aria-busy="${state.busy === "auth"}">Sign in</button>
                </form>
              `}
            </div>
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
                  ${ready ? "Ready" : hasRepairable() ? "Required Repair" : integrityValid() ? "Client Not Ready" : "Awaiting Verification"}
                </strong>
                <small>${totalCount ? `${validCount} of ${totalCount} managed components valid` : integrityValid() ? "Signed development manifest verified; required SkyMP assets are not published." : "Signed managed files have not been checked."}</small>
              </div>
              <div class="status-block" data-testid="compatibility-warnings">
                <span class="field-label">Compatibility</span>
                <strong class="status-title">${warnings.length ? `${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : "No warnings"}</strong>
                <small>${state.verification?.readiness.blockingReasons.length
                  ? escapeHtml(state.verification.readiness.blockingReasons.join(" · "))
                  : warnings.length
                    ? escapeHtml(warnings.join(" · "))
                    : "Detect-only findings will appear here."}</small>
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
              <button class="button play" data-action="play" type="button" ${!launchReady || state.busy ? "disabled" : ""}>Play</button>
            </div>

            ${state.gameLaunched && state.session ? `
              <form class="game-link-panel" data-action="approve-game-link">
                <div>
                  <span class="field-label">Approve Game Link</span>
                  <strong>Enter the code shown inside Skyrim</strong>
                  <small>The code is used once and is never saved by the launcher.</small>
                </div>
                <div class="game-link-controls">
                  <input data-field="game-link-code" maxlength="9" pattern="[A-Z0-9]{4}-[A-Z0-9]{4}" autocomplete="off" placeholder="XXXX-XXXX" required>
                  <button class="button primary" type="submit" aria-busy="${state.busy === "approve"}" ${state.busy ? "disabled" : ""}>Approve</button>
                </div>
              </form>
            ` : ""}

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
    root.querySelector('[data-action="login"]')?.addEventListener("submit", (event) => {
      event.preventDefault();
      const identity = (root.querySelector('[data-field="identity"]') as HTMLInputElement).value;
      const passwordInput = root.querySelector('[data-field="password"]') as HTMLInputElement;
      const password = passwordInput.value;
      const remember = (root.querySelector('[data-field="remember"]') as HTMLInputElement).checked;
      passwordInput.value = "";
      void run("auth", async () => {
        state.session = await bridge.login(identity, password, remember);
        state.message = `Welcome, ${state.session.username}.`;
      });
    });
    root.querySelector('[data-action="logout"]')?.addEventListener("click", () => {
      if (!state.session) return;
      void run("auth", async () => {
        await bridge.logout(state.session!.sessionId);
        state.session = null;
        state.gameLaunched = false;
        state.message = "Signed out securely.";
      });
    });
    root.querySelector('[data-action="verify"]')?.addEventListener("click", () => {
      if (!state.installation) return;
      void run("verify", async () => {
        state.verification = await bridge.verifyInstallation(
          state.installation!.installationId,
          acceptProgress,
        );
        state.message = integrityValid()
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
        state.message = integrityValid()
          ? "Repair completed and all managed files are valid."
          : "Repair finished, but verification still reports a blocking issue.";
      });
    });
    root.querySelector('[data-action="play"]')?.addEventListener("click", () => {
      if (!clientReady() || !state.session || !state.installation || !state.verification) return;
      void run("launch", async () => {
        await bridge.launchGame(
          state.session!.sessionId,
          state.installation!.installationId,
          state.verification!.verificationId,
        );
        state.gameLaunched = true;
        state.message = "Skyrim started. Enter its link code here to approve this game session.";
      });
    });
    root.querySelector('[data-action="approve-game-link"]')?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!state.session) return;
      const input = root.querySelector('[data-field="game-link-code"]') as HTMLInputElement;
      const userCode = input.value;
      input.value = "";
      void run("approve", async () => {
        const approval = await bridge.approveGameLink(state.session!.sessionId, userCode);
        state.message = approval.accepted
          ? "Game linked. Return to Skyrim to enter the realm."
          : "That code was not accepted. Check the code shown in Skyrim and try again.";
      });
    });
  };

  paint();
  void bridge
    .restoreSession()
    .then((session) => {
      if (!disposed && session) {
        state.session = session;
        state.message = `Welcome back, ${session.username}.`;
        paint();
      }
    })
    .catch(() => undefined);
  return {
    dispose: () => {
      disposed = true;
      root.replaceChildren();
    },
  };
}

function titleCase(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1).toLowerCase() : "Player";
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
