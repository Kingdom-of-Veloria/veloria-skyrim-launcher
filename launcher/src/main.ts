import { Channel, invoke } from "@tauri-apps/api/core";

import "./styles.css";
import {
  initialLauncherState,
  reduceLauncherState,
  type LauncherOperation,
  type LauncherState as LauncherOperationState,
} from "./launcher-state";
import { deriveLocalLauncherView, type ReadinessGateView } from "./local-view-model";
import {
  initialLauncherNavigation,
  reduceLauncherNavigation,
  type LauncherNavigationEvent,
} from "./launcher-navigation";
import { derivePluginPageView } from "./plugin-page-model";
import { buildLocalWorldView } from "./local-world-model";
import { SessionBootstrap } from "./session-bootstrap";
import { deriveVerificationState, shouldAutoVerify } from "./verification-state";
import type {
  AccountSession,
  GameLinkApproval,
  LaunchReceipt,
  LaunchGateSnapshot,
  LocalStackReadiness,
  LocalWorldSnapshot,
  PrerequisiteSummary,
  ProgressEvent,
  SelectedInstallation,
  VerificationSummary,
} from "./types";

export interface LauncherBridge {
  restoreSession(): Promise<AccountSession | null>;
  login(identity: string, password: string, remember: boolean): Promise<AccountSession>;
  logout(sessionId: string): Promise<void>;
  selectGameDirectory(): Promise<SelectedInstallation | null>;
  restoreGameDirectory?(): Promise<SelectedInstallation | null>;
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
  openPrerequisiteAction(componentId: string): Promise<void>;
  installSignedPrerequisite(
    installationId: string,
    componentId: string,
    onProgress: (event: ProgressEvent) => void,
  ): Promise<PrerequisiteSummary>;
  scanPrerequisites(
    installationId: string,
    onProgress: (event: ProgressEvent) => void,
  ): Promise<PrerequisiteSummary>;
  checkLocalStack(): Promise<LocalStackReadiness>;
  getLaunchGate(
    sessionId: string,
    installationId: string,
    verificationId: string,
  ): Promise<LaunchGateSnapshot>;
  getLocalWorld(): Promise<LocalWorldSnapshot>;
  startLocalWorld(): Promise<LocalWorldSnapshot>;
  retryLocalWorld(): Promise<LocalWorldSnapshot>;
  stopLocalWorld(): Promise<LocalWorldSnapshot>;
  provisionLocalStaff(alicePassword: string, bobPassword: string): Promise<{ accounts: [string, string] }>;
}

interface LauncherView {
  dispose(): void;
}

interface ViewState {
  session: AccountSession | null;
  installation: SelectedInstallation | null;
  verification: VerificationSummary | null;
  progress: ProgressEvent | null;
  operationState: LauncherOperationState;
  busy: "auth" | "select" | "scan" | "verify" | "repair" | "prerequisite-action" | "install-prerequisite" | "local-world" | "launch" | "approve" | null;
  gameLaunched: boolean;
  prerequisites: PrerequisiteSummary | null;
  localStack: LocalStackReadiness | null;
  localWorld: LocalWorldSnapshot | null;
  launchGate: LaunchGateSnapshot | null;
  officialActionCompletedId: string | null;
  message: string;
  error: string;
}

export function createTauriBridge(): LauncherBridge {
  return {
    restoreSession: () => invoke("restore_session"),
    login: (identity, password, remember) => invoke("login", { identity, password, remember }),
    logout: (sessionId) => invoke("logout", { sessionId }),
    selectGameDirectory: () => invoke("select_game_directory"),
    restoreGameDirectory: () => invoke("restore_game_directory"),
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
    openPrerequisiteAction: (componentId) => invoke("open_prerequisite_action", { componentId }),
    installSignedPrerequisite: async (installationId, componentId, onProgress) => {
      const progress = new Channel<ProgressEvent>();
      progress.onmessage = onProgress;
      return invoke("install_signed_prerequisite", { installationId, componentId, progress });
    },
    scanPrerequisites: async (installationId, onProgress) => {
      const progress = new Channel<ProgressEvent>();
      progress.onmessage = onProgress;
      return invoke("scan_prerequisites", { installationId, progress });
    },
    checkLocalStack: () => invoke("check_local_stack"),
    getLaunchGate: (sessionId, installationId, verificationId) => invoke("get_launch_gate", {
      sessionId,
      installationId,
      verificationId,
    }),
    getLocalWorld: () => invoke("get_local_world"),
    startLocalWorld: () => invoke("start_local_world"),
    retryLocalWorld: () => invoke("retry_local_world"),
    stopLocalWorld: () => invoke("stop_local_world"),
    provisionLocalStaff: (alicePassword, bobPassword) => invoke("provision_local_staff", { alicePassword, bobPassword }),
  };
}

export function renderLauncher(bridge: LauncherBridge, root: HTMLElement): LauncherView {
  let disposed = false;
  const state: ViewState = {
    session: null,
    installation: null,
    verification: null,
    progress: null,
    operationState: initialLauncherState,
    busy: null,
    gameLaunched: false,
    prerequisites: null,
    localStack: null,
    localWorld: null,
    launchGate: null,
    officialActionCompletedId: null,
    message: "Select your Skyrim installation to begin.",
    error: "",
  };

  const acceptProgress = (event: ProgressEvent): void => {
    const operation = trackedOperation(state.busy);
    if (disposed || !operation) return;
    const next = reduceLauncherState(state.operationState, {
      type: "progress_received",
      operation,
      progress: event,
    });
    if (next === state.operationState) return;
    state.operationState = next;
    state.progress = next.operation.kind === "active" ? next.operation.progress : state.progress;
    paint();
  };
  const sessionBootstrap = new SessionBootstrap();
  let localWorldPoll: ReturnType<typeof setInterval> | null = null;
  let localWorldExpiry: ReturnType<typeof setTimeout> | null = null;

  const applyLocalWorld = (snapshot: LocalWorldSnapshot): void => {
    if (localWorldExpiry !== null) clearTimeout(localWorldExpiry);
    localWorldExpiry = null;
    state.localWorld = snapshot;
    const view = buildLocalWorldView(snapshot, Date.now());
    const component = (id: "fastify" | "skymp") => view.components.find((entry) => entry.componentId === id);
    const service = (id: "fastify" | "skymp") => {
      const value = component(id);
      return value?.tone === "ready" ? "online" as const
        : value?.tone === "attention" || value?.tone === "working" ? "not_ready" as const
          : "unavailable" as const;
    };
    state.localStack = {
      backend: service("fastify"),
      skymp: service("skymp"),
      observedAt: snapshot.observedAt,
      validUntil: snapshot.validUntil,
    };
    const validUntil = Date.parse(snapshot.validUntil);
    if (Number.isFinite(validUntil)) {
      const delay = Math.min(Math.max(validUntil - Date.now() + 1, 0), 2_147_000_000);
      localWorldExpiry = setTimeout(() => {
        localWorldExpiry = null;
        if (disposed) return;
        state.localStack = {
          backend: "unavailable",
          skymp: "unavailable",
          observedAt: snapshot.observedAt,
          validUntil: snapshot.validUntil,
        };
        paint();
      }, delay);
    }
  };

  const authoritativeLocalStack = (fallback: LocalStackReadiness): LocalStackReadiness => {
    if (state.localWorld && buildLocalWorldView(state.localWorld, Date.now()).ready) {
      return {
        backend: "online",
        skymp: "online",
        observedAt: state.localWorld.observedAt,
        validUntil: state.localWorld.validUntil,
      };
    }
    return fallback;
  };

  const stopLocalWorldPolling = (): void => {
    if (localWorldPoll !== null) clearInterval(localWorldPoll);
    localWorldPoll = null;
  };

  const startLocalWorldPolling = (): void => {
    stopLocalWorldPolling();
    let polling = false;
    localWorldPoll = setInterval(() => {
      if (disposed || polling) return;
      polling = true;
      void bridge.getLocalWorld().then(async (snapshot) => {
        if (!disposed) {
          const previousView = buildLocalWorldView(state.localWorld, Date.now());
          applyLocalWorld(snapshot);
          const currentView = buildLocalWorldView(state.localWorld, Date.now());
          if (JSON.stringify(previousView) !== JSON.stringify(currentView)) {
            // Refresh the native gate's authoritative stack snapshot as well as
            // the display snapshot.  The local-world supervisor can become
            // ready after the initial stack probe; without this second probe
            // the UI shows READY while the native Play gate still sees the
            // earlier not-ready result.
            state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
            await refreshLaunchGate();
            paint();
          }
        }
      }).catch(() => undefined).finally(() => { polling = false; });
    }, 500);
  };

  const refreshLocalWorld = (): void => {
    if (disposed) return;
    void bridge.getLocalWorld().then(async (snapshot) => {
      if (!disposed) {
        applyLocalWorld(snapshot);
        await refreshLaunchGate();
        paint();
        void restoreRememberedSessionIfReady().catch(() => undefined);
      }
    }).catch(() => undefined);
  };

  const handleWindowFocus = (): void => refreshLocalWorld();

  const restoreRememberedSessionIfReady = async (): Promise<void> => {
    if (disposed || state.session) return;
    let session: AccountSession | null;
    try {
      session = await sessionBootstrap.restore(
        bridge,
        state.localStack?.backend === "online",
      );
    } catch {
      return;
    }
    if (!disposed && !state.session && session) {
      state.session = session;
      state.message = `Welcome back, ${session.username}.`;
      paint();
    }
  };
  let navigation = initialLauncherNavigation;

  const refreshLaunchGate = async (): Promise<void> => {
    if (!state.session || !state.installation || !state.verification) {
      state.launchGate = null;
      return;
    }
    if (state.localWorld !== null) {
      // Sign-in can happen after the supervisor becomes ready. Refresh the
      // native snapshot before evaluating the gate so Play matches the UI.
      try {
        state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
      } catch {
        // Keep the last visible state; the native gate will remain fail-closed.
      }
    }
    state.launchGate = await bridge.getLaunchGate(
      state.session.sessionId,
      state.installation.installationId,
      state.verification.verificationId,
    );
    if (state.launchGate.blockingCodes.length > 0) {
      state.message = `Readiness blocked: ${state.launchGate.blockingCodes.join(", ")}.`;
    }
  };

  const integrityValid = (): boolean =>
    deriveVerificationState({ verification: state.verification, nowMs: Date.now() }).valid;

  const clientReady = (): boolean =>
    integrityValid()
    && state.verification?.readiness.skseReady === true
    && state.verification?.readiness.skympReady === true;

  const accountReady = (): boolean =>
    Boolean(state.session?.whitelisted && state.session?.approvedCharacter);

  const hasRepairable = (): boolean =>
    deriveVerificationState({ verification: state.verification, nowMs: Date.now() }).repairable;

  const run = async (kind: NonNullable<ViewState["busy"]>, action: () => Promise<void>) => {
    if (disposed || state.busy) return;
    state.busy = kind;
    state.error = "";
    state.message = "";
    state.progress = null;
    const operation = trackedOperation(kind);
    if (operation) {
      state.operationState = reduceLauncherState(state.operationState, {
        type: "operation_started",
        operation,
      });
    }
    paint();
    try {
      await action();
    } catch (error) {
      if (!disposed) {
        state.error = safeError(error);
        if (operation) {
          state.operationState = reduceLauncherState(state.operationState, {
            type: "operation_failed",
            operation,
            code: safeErrorCode(error),
          });
          const currentProgress = state.progress as ProgressEvent | null;
          if (currentProgress && !["complete", "failed", "cancelled"].includes(currentProgress.stage)) {
            state.progress = null;
          }
        }
      }
    } finally {
      if (!disposed) {
        if (
          operation
          && state.operationState.operation.kind === "active"
          && state.operationState.operation.operation === operation
        ) {
          state.operationState = reduceLauncherState(state.operationState, {
            type: "operation_cancelled",
            operation,
          });
        }
        state.busy = null;
        paint();
      }
    }
  };

  const scanInstalledFiles = (): void => {
    if (!state.installation) return;
    const installationId = state.installation.installationId;
    void run("scan", async () => {
      const prerequisites = await bridge.scanPrerequisites(
        installationId,
        acceptProgress,
      );
      state.operationState = reduceLauncherState(state.operationState, {
        type: "operation_completed",
        operation: "scan",
        prerequisites,
      });
      state.prerequisites = state.operationState.lastCompletedPrerequisites;
      state.officialActionCompletedId = null;
      state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
      await restoreRememberedSessionIfReady();
    }).then(() => autoVerifyAfterScan(installationId));
  };

  const autoVerifyAfterScan = async (scannedInstallationId: string): Promise<void> => {
    if (!shouldAutoVerify({
      installationId: state.installation?.installationId ?? null,
      scannedInstallationId,
      managedFilesPresent: state.prerequisites?.managedFilesPresent === true,
      verification: state.verification,
      nowMs: Date.now(),
    })) return;
    await run("verify", async () => {
      const verification = await bridge.verifyInstallation(scannedInstallationId, acceptProgress);
      state.operationState = reduceLauncherState(state.operationState, {
        type: "operation_completed",
        operation: "verify",
        verification,
      });
      state.verification = state.operationState.lastCompletedVerification;
      state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
      await restoreRememberedSessionIfReady();
      await refreshLaunchGate();
      state.message = integrityValid()
        ? "All required managed files passed verification."
        : "Managed files need repair. Use Install / Verify Veloria Files.";
    });
  };

  const installSignedComponent = (componentId: string): void => {
    if (!state.installation) return;
    void run("install-prerequisite", async () => {
      const prerequisites = await bridge.installSignedPrerequisite(
        state.installation!.installationId,
        componentId === "skymp-settings" ? "skymp-client" : componentId,
        acceptProgress,
      );
      state.operationState = reduceLauncherState(state.operationState, {
        type: "operation_completed",
        operation: "install",
        prerequisites,
      });
      state.prerequisites = state.operationState.lastCompletedPrerequisites;
      state.verification = null;
      state.launchGate = null;
      state.officialActionCompletedId = null;
    });
  };

  const openOfficialComponent = (componentId: string): void => {
    void run("prerequisite-action", async () => {
      await bridge.openPrerequisiteAction(componentId);
      state.officialActionCompletedId = componentId;
    });
  };

  const installOrVerifyManagedFiles = (): void => {
    if (!state.installation) return;
    void run("verify", async () => {
      const installationId = state.installation!.installationId;
      const initialVerification = await bridge.verifyInstallation(
        installationId,
        acceptProgress,
      );
      const repairable = initialVerification.report.components.some(
        (component) => component.status !== "valid" && component.repair_eligible,
      );
      let verification = initialVerification;
      if (repairable) {
        state.operationState = reduceLauncherState(state.operationState, {
          type: "operation_completed",
          operation: "verify",
          verification: initialVerification,
        });
        state.operationState = reduceLauncherState(state.operationState, {
          type: "operation_started",
          operation: "verify",
        });
        state.progress = null;
        paint();
        verification = await bridge.repairInstallation(
          installationId,
          initialVerification.verificationId,
          acceptProgress,
        );
      }
      state.operationState = reduceLauncherState(state.operationState, {
        type: "operation_completed",
        operation: "verify",
        verification,
      });
      state.verification = state.operationState.lastCompletedVerification;
      state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
      await restoreRememberedSessionIfReady();
      await refreshLaunchGate();
      state.message = integrityValid()
        ? repairable
          ? "Veloria files were installed and all managed files are valid."
          : "All required managed files passed verification."
        : "Managed files are still blocked after installation and verification.";
    });
  };

  const paint = (): void => {
    if (disposed) return;
    const readField = (selector: string): string =>
      (root.querySelector(selector) as HTMLInputElement | null)?.value ?? "";
    const previousForm = {
      identity: readField('[data-field="identity"]'),
      password: readField('[data-field="password"]'),
      alicePassword: readField('[data-field="alice-password"]'),
      bobPassword: readField('[data-field="bob-password"]'),
      remember: (root.querySelector('[data-field="remember"]') as HTMLInputElement | null)?.checked ?? true,
    };
    const verificationState = deriveVerificationState({
      verification: state.verification,
      nowMs: Date.now(),
    });
    const validCount = verificationState.validCount;
    const totalCount = verificationState.totalCount;
    const warnings = state.verification?.warnings ?? [];
    const ready = clientReady();
    const launchGate = state.launchGate ? {
      ...state.launchGate,
      accountReady: state.launchGate.accountReady && accountReady(),
      prerequisitesReady: state.launchGate.prerequisitesReady
        && Boolean(state.prerequisites?.gates.every((gate) => gate.state === "ready"))
        && state.verification?.readiness.skseReady === true
        && state.verification?.readiness.skympReady === true,
      veloriaFilesReady: state.launchGate.veloriaFilesReady && integrityValid(),
    } : null;
    const localWorldView = buildLocalWorldView(state.localWorld, Date.now());
    const localView = deriveLocalLauncherView({
      launchGate: launchGate ? { ...launchGate, localStackReady: launchGate.localStackReady && localWorldView.ready } : null,
      prerequisites: state.prerequisites,
      localStack: state.localStack,
      account: state.session,
      progress: state.progress,
      gameLaunched: state.gameLaunched,
      verificationValid: verificationState.valid,
      verificationFresh: verificationState.fresh,
    });
    const pluginPage = derivePluginPageView({
      gates: localView.gates,
      prerequisites: state.prerequisites,
      hasRepairableManagedFiles: hasRepairable(),
    });
    const integrityTitle = ready ? "Ready" : hasRepairable()
      ? "Required Repair"
      : integrityValid() ? "Client Not Ready" : "Awaiting Verification";
    const expandedPlugin = pluginPage.groups
      .flatMap((group) => group.rows)
      .find((row) => row.id === navigation.expandedPluginId) ?? null;
    const expandedPluginAction = expandedPlugin?.action
      && state.officialActionCompletedId === expandedPlugin.componentId
      && (expandedPlugin.action.kind === "open-official-page" || expandedPlugin.action.kind === "install-skyrim")
      ? { kind: "scan-again" as const, label: "Scan Again" }
      : expandedPlugin?.action ?? null;
    const pendingPrerequisite = state.prerequisites?.gates.find(
      (gate) => gate.componentId !== "skyrim-runtime"
        && gate.state !== "ready"
        && gate.action !== undefined
        && gate.action !== "none"
        && gate.action !== "scan-again",
    ) ?? null;
    const patchRows = pluginPage.groups
      .flatMap((group) => group.rows)
      .filter((row) => row.id === "skymp-client" || row.id === "skymp-settings");
    const pendingPatch = patchRows.find((row) => row.status !== "Verified");
    const installPrerequisiteLabel = state.operationState.operation.kind === "failed"
      && state.operationState.operation.operation === "install"
      ? "FAILED — RETRY"
      : "Install Prerequisites";

    root.innerHTML = `
      <div class="launcher-shell local-command-center" data-testid="local-command-center">
        <div class="wallpaper" aria-hidden="true"></div>
        <div class="atmosphere" aria-hidden="true"></div>
        <header class="brand-status" data-testid="brand-status">
          <h1>KINGDOMS OF<br>VELORIA</h1>
          <p>LOCAL STAFF TEST</p>
          <div class="server-status" data-testid="server-live-status" aria-live="polite">
            <span class="status-dot ${localView.serverLabel === "LOCAL SERVER ONLINE" ? "online" : "offline"}" aria-hidden="true"></span>
            ${localView.serverLabel}
          </div>
        </header>

        <main class="command-layout">
          <div class="center-workspace" data-testid="center-workspace">
          <section class="realm-readiness glass-panel" data-testid="realm-readiness">
            <div role="tablist" aria-label="Launcher pages">
              <button id="launcher-tab-readiness" role="tab" type="button" aria-selected="${navigation.activePage === "readiness"}" aria-controls="launcher-panel-readiness" tabindex="${navigation.activePage === "readiness" ? "0" : "-1"}" data-page="readiness">Readiness</button>
              <button id="launcher-tab-patches" role="tab" type="button" aria-selected="${navigation.activePage === "patches"}" aria-controls="launcher-panel-patches" tabindex="${navigation.activePage === "patches" ? "0" : "-1"}" data-page="patches">Patches Needed${pendingPatch ? " *" : ""}</button>
              <button id="launcher-tab-plugins" role="tab" type="button" aria-selected="${navigation.activePage === "plugins"}" aria-controls="launcher-panel-plugins" tabindex="${navigation.activePage === "plugins" ? "0" : "-1"}" data-page="plugins">Plugins</button>
            </div>
            <div id="launcher-panel-readiness" class="center-scroll-region" role="tabpanel" aria-labelledby="launcher-tab-readiness" ${navigation.activePage === "readiness" ? "" : "hidden"}>
            <p class="panel-kicker">REALM READINESS</p>
            <h2 id="readiness-title">${localView.playEnabled ? "Your path is ready." : "Your path is nearly ready."}</h2>
            <div class="gate-stack">
              ${localView.gates.map((gate) => `
                <button class="readiness-gate tone-${gate.tone}" data-testid="readiness-gate" data-gate-id="${gate.id}" type="button">
                  <span class="gate-icon" aria-hidden="true">${gate.tone === "ready" ? "✓" : gate.tone === "checking" ? "…" : "!"}</span>
                  <span class="gate-copy"><strong>${escapeHtml(gate.label)}</strong><small>${escapeHtml(gate.summary)}</small>${gate.tone !== "checking" ? "" : `<span class="inline-progress${gate.progressIndeterminate ? " indeterminate" : ""}" role="progressbar" aria-label="${escapeHtml(stageLabel(state.progress!.stage))}" aria-valuemin="0" aria-valuemax="100" ${gate.progressPercent === undefined ? "" : `aria-valuenow="${gate.progressPercent}"`}><i${gate.progressPercent === undefined ? "" : ` style="width:${gate.progressPercent}%"`}></i></span><span data-testid="progress-stage" class="sr-only">${stageLabel(state.progress!.stage)}</span>`}</span>
                  <span class="gate-status" data-status-text>${gate.statusText}</span>
                </button>
              `).join("")}
            </div>
            <div class="integrity-compat">
              <div data-testid="integrity-summary"><strong class="status-title ${ready ? "ready" : hasRepairable() ? "blocked" : ""}">${integrityTitle}</strong><small>${totalCount ? `${validCount} of ${totalCount} managed components valid` : integrityValid() ? "Signed development manifest verified; required SkyMP assets are not published." : "Signed managed files have not been checked."}</small></div>
              <div data-testid="compatibility-warnings"><strong>${warnings.length ? `${warnings.length} warning${warnings.length === 1 ? "" : "s"}` : "No warnings"}</strong><small>${state.verification?.readiness.blockingReasons.length ? escapeHtml(state.verification.readiness.blockingReasons.join(" · ")) : warnings.length ? escapeHtml(warnings.join(" · ")) : "Direct / Vortex Target 1"}</small></div>
            </div>
            <div class="verification-actions">
              <button class="button secondary" data-action="select" type="button" aria-busy="${state.busy === "select"}">Select Skyrim</button>
              <button class="button secondary" data-action="install-skyrim" type="button" aria-busy="${state.busy === "prerequisite-action"}" ${state.busy ? "disabled" : ""}>Install Skyrim</button>
              <button class="button secondary" data-action="install-prerequisites" type="button" aria-busy="${state.busy === "prerequisite-action" || state.busy === "install-prerequisite"}" ${!state.installation || !pendingPrerequisite || state.busy ? "disabled" : ""}>${installPrerequisiteLabel}</button>
              <button class="button secondary" data-action="scan-prerequisites" type="button" aria-busy="${state.busy === "scan"}" ${!state.installation || state.busy ? "disabled" : ""}>Scan Installed Files</button>
              <button class="button primary" data-action="verify" type="button" aria-busy="${state.busy === "verify"}" ${!state.installation || state.busy ? "disabled" : ""}>Install / Verify Veloria Files</button>
            </div>
            </div>
            <div id="launcher-panel-patches" class="center-scroll-region" role="tabpanel" aria-labelledby="launcher-tab-patches" ${navigation.activePage === "patches" ? "" : "hidden"}>
              <p class="panel-kicker">SIGNED PATCHES</p>
              <h2>${pendingPatch ? "Patches needed" : "Client is patched"}</h2>
              <p class="panel-intro">Veloria repairs these SkyMP files from the approved signed package. No third-party files are changed.</p>
              <div class="patch-list" data-testid="patch-list">
                ${patchRows.map((row) => `<div class="patch-row"><div><strong>${escapeHtml(row.label)}</strong><small>${escapeHtml(row.status === "Verified" ? "Verified and ready." : "Missing or needs repair.")}</small></div><span class="patch-status ${row.status === "Verified" ? "ready" : "attention"}">${escapeHtml(row.status)}</span></div>`).join("")}
              </div>
              <div class="verification-actions patch-actions">
                <button class="button primary" data-action="install-patches" type="button" aria-busy="${state.busy === "install-prerequisite"}" ${!state.installation || !pendingPatch || state.busy ? "disabled" : ""}>${pendingPatch ? "Repair SkyMP Patches" : "Patches Verified"}</button>
                <button class="button secondary" data-action="scan-prerequisites" type="button" aria-busy="${state.busy === "scan"}" ${!state.installation || state.busy ? "disabled" : ""}>Scan Patches</button>
              </div>
            </div>
            <div id="launcher-panel-plugins" class="center-scroll-region" role="tabpanel" aria-labelledby="launcher-tab-plugins" ${navigation.activePage === "plugins" ? "" : "hidden"}>
              <p class="panel-kicker">PLUGIN CATALOG</p>
              <h2>Required plugins</h2>
              ${pluginPage.groups.map((group) => `
                <section aria-labelledby="plugin-group-${group.id}">
                  <h3 id="plugin-group-${group.id}">${group.label}</h3>
                  <div class="plugin-list">
                    ${group.rows.map((row) => `
                      <div class="plugin-row">
                        <button class="plugin-row-toggle" data-plugin-id="${row.id}" type="button" aria-expanded="${expandedPlugin?.id === row.id}" aria-controls="plugin-detail-${row.id}">
                          <span class="plugin-row-label">${escapeHtml(row.label)}</span>
                          <span class="plugin-row-status">${escapeHtml(row.status)}</span>
                          <span class="plugin-row-indicator" aria-hidden="true">${expandedPlugin?.id === row.id ? "&#9660;" : "&#9654;"}</span>
                        </button>
                        ${expandedPlugin?.id === row.id ? `<div id="plugin-detail-${row.id}" class="plugin-remediation" data-testid="plugin-details" role="region" aria-live="polite"><p>${escapeHtml(row.summary)}</p><p>${escapeHtml(row.remediation)}</p>${row.observedVersion ? `<p>Installed version: ${escapeHtml(row.observedVersion)}</p>` : ""}${row.expectedVersion ? `<p>Required version: ${escapeHtml(row.expectedVersion)}</p>` : ""}${expandedPluginAction && !state.installation ? `<p class="plugin-action-reason" id="plugin-action-reason-${row.id}">Select Skyrim before this action is available.</p>` : ""}${expandedPluginAction ? `<button class="button secondary" data-action="plugin-action" type="button" ${!state.installation || state.busy ? "disabled" : ""}${!state.installation ? ` aria-describedby="plugin-action-reason-${row.id}"` : ""}>${escapeHtml(expandedPluginAction.label)}</button>` : ""}</div>` : ""}
                      </div>
                    `).join("")}
                  </div>
                </section>
              `).join("")}
            </div>
          </section>
          </div>

          <aside class="side-rail" data-testid="side-rail">
            <section class="side-card glass-panel" data-testid="account-card">
              <p class="panel-kicker">ACCOUNT</p>
              ${state.session ? `<strong>${escapeHtml(state.session.username)} · ${escapeHtml(titleCase(state.session.role))}</strong><small>${accountReady() ? "Paired security" : state.session.whitelisted ? "Approved character required" : "Whitelist required"}</small><button class="text-button" data-action="logout" type="button" aria-busy="${state.busy === "auth"}">Sign out</button>` : `<form class="compact-login" data-action="login"><input data-field="identity" autocomplete="username" maxlength="320" placeholder="StaffAlice or StaffBob" aria-label="Username or email" required><input data-field="password" type="password" autocomplete="current-password" maxlength="1024" placeholder="Password" aria-label="Password" required><label class="remember"><input data-field="remember" type="checkbox" checked> Remember securely</label><button class="button primary" type="submit" aria-busy="${state.busy === "auth"}">Sign in</button></form><details class="staff-setup"><summary>First-time test account setup</summary><form class="compact-login" data-action="provision-staff"><input data-field="alice-password" type="password" autocomplete="new-password" maxlength="1024" placeholder="Choose StaffAlice password" aria-label="Choose StaffAlice password" required><input data-field="bob-password" type="password" autocomplete="new-password" maxlength="1024" placeholder="Choose StaffBob password" aria-label="Choose StaffBob password" required><button class="button" type="submit" ${state.localStack?.backend === "online" ? "" : "disabled"}>Create test accounts</button></form></details>`}
            </section>
            <section class="side-card glass-panel" data-testid="local-world-card">
              <details class="local-world-details" open>
                <summary><span class="panel-kicker">LOCAL WORLD</span><strong>${escapeHtml(localWorldView.statusText)}</strong></summary>
                <div class="local-world-services" data-testid="local-world-components">
                  ${localWorldView.components.map((component) => `<div class="local-world-service local-world-${component.tone}"><span>${escapeHtml(component.label)}</span><strong>${escapeHtml(component.statusText)}</strong>${component.remediation ? `<small>${escapeHtml(component.remediation)}</small>` : ""}</div>`).join("")}
                </div>
                <div class="local-world-actions">
                  <button class="button" data-action="start-local-world" type="button" ${localWorldView.startEnabled ? "" : "disabled"}>Start</button>
                  <button class="button" data-action="retry-local-world" type="button" ${localWorldView.retryEnabled ? "" : "disabled"}>Retry</button>
                  <button class="button" data-action="stop-local-world" type="button" ${localWorldView.stopEnabled ? "" : "disabled"}>Stop</button>
                </div>
              </details>
            </section>
          </aside>

          <section class="play-zone"><button class="play-control" data-action="play" type="button" aria-busy="${state.busy === "launch"}" ${!localView.playEnabled || state.busy ? "disabled" : ""}>${localView.playLabel}</button></section>
          ${localView.showGameLink && state.session ? `<form class="game-link-panel glass-panel" data-action="approve-game-link"><div><p class="panel-kicker">APPROVE GAME LINK</p><strong>Enter the one-time code shown inside Skyrim</strong><small>The code is cleared before network approval and is never saved.</small></div><div class="game-link-controls"><input data-field="game-link-code" maxlength="9" pattern="[A-Z0-9]{4}-[A-Z0-9]{4}" autocomplete="off" placeholder="XXXX-XXXX" aria-label="One-time game link code" required><button class="button primary" type="submit" aria-busy="${state.busy === "approve"}" ${state.busy ? "disabled" : ""}>Approve</button></div></form>` : ""}
          <p class="message" role="status" aria-live="polite">${escapeHtml(
            state.launchGate?.blockingCodes.length
              ? `Readiness blocked: ${state.launchGate.blockingCodes.join(", ")}.`
              : state.error || state.message,
          )}</p>
        </main>
        <footer>Only signed Veloria-owned files can be repaired. Third-party prerequisites remain read-only.</footer>
      </div>
    `;

    if (!state.session) {
      const identity = root.querySelector('[data-field="identity"]') as HTMLInputElement | null;
      const password = root.querySelector('[data-field="password"]') as HTMLInputElement | null;
      const alicePassword = root.querySelector('[data-field="alice-password"]') as HTMLInputElement | null;
      const bobPassword = root.querySelector('[data-field="bob-password"]') as HTMLInputElement | null;
      const remember = root.querySelector('[data-field="remember"]') as HTMLInputElement | null;
      if (identity) identity.value = previousForm.identity;
      if (password) password.value = previousForm.password;
      if (alicePassword) alicePassword.value = previousForm.alicePassword;
      if (bobPassword) bobPassword.value = previousForm.bobPassword;
      if (remember) remember.checked = previousForm.remember;
    }

    const dispatchNavigation = (event: LauncherNavigationEvent): void => {
      navigation = reduceLauncherNavigation(navigation, event);
    };
    root.querySelectorAll<HTMLButtonElement>('[role="tab"]').forEach((tab) => {
      tab.addEventListener("click", () => {
        dispatchNavigation({ type: "page_selected", page: tab.dataset.page as "readiness" | "patches" | "plugins" });
        paint();
        root.querySelector<HTMLButtonElement>(`#launcher-tab-${navigation.activePage}`)?.focus();
      });
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        dispatchNavigation({
          type: "tab_key_pressed",
          key: event.key as "ArrowLeft" | "ArrowRight" | "Home" | "End",
        });
        paint();
        root.querySelector<HTMLButtonElement>(`#launcher-tab-${navigation.activePage}`)?.focus();
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-gate-id]").forEach((gate) => {
      gate.addEventListener("click", () => {
        dispatchNavigation({
          type: "readiness_plugin_requested",
          pluginId: gate.dataset.gateId as ReadinessGateView["id"],
        });
        paint();
        const pluginId = navigation.focusPluginId;
        if (pluginId) {
          root.querySelector<HTMLButtonElement>(`[data-plugin-id="${pluginId}"]`)?.focus();
          dispatchNavigation({ type: "plugin_focus_consumed" });
        }
      });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-plugin-id]").forEach((plugin) => {
      plugin.addEventListener("click", () => {
        const pluginId = plugin.dataset.pluginId as ReadinessGateView["id"];
        dispatchNavigation({
          type: "plugin_toggled",
          pluginId,
        });
        paint();
        root.querySelector<HTMLButtonElement>(`[data-plugin-id="${pluginId}"]`)?.focus();
      });
    });

    root.querySelector('[data-action="install-skyrim"]')?.addEventListener("click", () => {
      openOfficialComponent("skyrim-runtime");
    });
    root.querySelector('[data-action="install-prerequisites"]')?.addEventListener("click", () => {
      if (!pendingPrerequisite) return;
      if (pendingPrerequisite.action === "install-signed-package") {
        installSignedComponent(pendingPrerequisite.componentId);
      } else if (pendingPrerequisite.action === "open-official-page") {
        openOfficialComponent(pendingPrerequisite.componentId);
      }
    });
    root.querySelector('[data-action="install-patches"]')?.addEventListener("click", () => {
      if (pendingPatch) installSignedComponent(pendingPatch.componentId);
    });


    root.querySelector('[data-action="select"]')?.addEventListener("click", () => {
      let selectedInstallationId: string | null = null;
      void run("select", async () => {
        const selected = await bridge.selectGameDirectory();
        if (disposed || !selected) return;
        selectedInstallationId = selected.installationId;
        state.installation = selected;
        state.verification = null;
        state.launchGate = null;
        state.officialActionCompletedId = null;
        const prerequisites = await bridge.scanPrerequisites(selected.installationId, acceptProgress);
        state.operationState = reduceLauncherState(state.operationState, {
          type: "operation_completed",
          operation: "scan",
          prerequisites,
        });
        state.prerequisites = state.operationState.lastCompletedPrerequisites;
        state.officialActionCompletedId = null;
        state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
        await restoreRememberedSessionIfReady();
        state.message = "Installation selected and installed files scanned.";
      }).then(async () => {
        if (selectedInstallationId) await autoVerifyAfterScan(selectedInstallationId);
      });
    });
    root.querySelector('[data-action="scan-prerequisites"]')?.addEventListener("click", () => {
      scanInstalledFiles();
    });
    const runLocalWorld = (intent: "start" | "retry" | "stop"): void => {
      if (intent === "stop" && !window.confirm("Stop the Local World and disconnect active local players?")) return;
      let reachedReady = false;
      let keepPolling = intent !== "stop";
      void run("local-world", async () => {
        startLocalWorldPolling();
        try {
          const snapshot = intent === "start" ? await bridge.startLocalWorld()
            : intent === "retry" ? await bridge.retryLocalWorld()
              : await bridge.stopLocalWorld();
          if (disposed) return;
          applyLocalWorld(snapshot);
          reachedReady = snapshot.state === "ready";
          keepPolling = intent !== "stop" && snapshot.state !== "stopped";
          await refreshLaunchGate();
          await restoreRememberedSessionIfReady();
          state.message = intent === "stop" ? "Local World stopped." : "Local World status updated.";
        } finally {
          if (!keepPolling) stopLocalWorldPolling();
        }
      }).then(() => {
        if (
          intent !== "stop"
          && reachedReady
          && state.installation
        ) {
          installOrVerifyManagedFiles();
        }
      });
    };
    root.querySelector('[data-action="start-local-world"]')?.addEventListener("click", () => runLocalWorld("start"));
    root.querySelector('[data-action="retry-local-world"]')?.addEventListener("click", () => runLocalWorld("retry"));
    root.querySelector('[data-action="stop-local-world"]')?.addEventListener("click", () => runLocalWorld("stop"));
    root.querySelector('[data-action="plugin-action"]')?.addEventListener("click", () => {
      if (!state.installation || !expandedPlugin || !expandedPluginAction) return;
      const action = expandedPluginAction.kind;
      if (action === "install-or-verify-managed") {
        installOrVerifyManagedFiles();
        return;
      }
      if (action === "scan-again") {
        scanInstalledFiles();
        return;
      }
      if (action === "install-signed-package") {
        installSignedComponent(expandedPlugin.componentId);
        return;
      }
      if (action === "open-official-page" || action === "install-skyrim") {
        openOfficialComponent(expandedPlugin.componentId);
      }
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
        await refreshLaunchGate();
        state.message = `Welcome, ${state.session.username}.`;
      });
    });
    root.querySelector('[data-action="logout"]')?.addEventListener("click", () => {
      if (!state.session) return;
      void run("auth", async () => {
        await bridge.logout(state.session!.sessionId);
        state.session = null;
        state.gameLaunched = false;
        state.launchGate = null;
        state.message = "Signed out securely.";
      });
    });
    root.querySelector('[data-action="verify"]')?.addEventListener("click", () => {
      installOrVerifyManagedFiles();
    });
    root.querySelector('[data-action="play"]')?.addEventListener("click", () => {
      if (!clientReady() || !state.session || !state.installation || !state.verification) return;
      void run("launch", async () => {
        state.localStack = await bridge.checkLocalStack();
        applyLocalWorld(await bridge.getLocalWorld());
        await refreshLaunchGate();
        if (!state.launchGate || state.launchGate.blockingCodes.length > 0) {
          throw new Error("Readiness changed. Complete the highlighted checks before playing.");
        }
        const receipt = await bridge.launchGame(
          state.session!.sessionId,
          state.installation!.installationId,
          state.verification!.verificationId,
        );
        state.gameLaunched = receipt.launched && receipt.awaitingGameLink !== false;
        state.message = "Skyrim started. Enter its link code here to approve this game session.";
      });
    });
    root.querySelector('[data-action="provision-staff"]')?.addEventListener("submit", (event) => {
      event.preventDefault();
      const aliceInput = root.querySelector('[data-field="alice-password"]') as HTMLInputElement;
      const bobInput = root.querySelector('[data-field="bob-password"]') as HTMLInputElement;
      const alicePassword = aliceInput.value;
      const bobPassword = bobInput.value;
      aliceInput.value = "";
      bobInput.value = "";
      void run("auth", async () => {
        await bridge.provisionLocalStaff(alicePassword, bobPassword);
        state.message = "StaffAlice and StaffBob are ready. Sign in with the password you chose.";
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
  window.addEventListener("focus", handleWindowFocus);
  void (async () => {
    if (bridge.restoreGameDirectory) {
      try {
        const selected = await bridge.restoreGameDirectory();
        if (disposed) return;
        if (selected) {
          state.installation = selected;
          state.message = "Saved Skyrim installation restored. Checking installed files.";
          paint();
          const prerequisites = await bridge.scanPrerequisites(
            selected.installationId,
            () => undefined,
          );
          if (disposed) return;
          state.prerequisites = prerequisites;
          state.localStack = authoritativeLocalStack(await bridge.checkLocalStack());
          paint();
          await autoVerifyAfterScan(selected.installationId);
        }
      } catch (error) {
        if (disposed) return;
        state.error = safeError(error);
        paint();
      }
    }

    try {
      const snapshot = await bridge.getLocalWorld();
      if (disposed) return;
      applyLocalWorld(snapshot);
      if (snapshot.state !== "stopped") startLocalWorldPolling();
      paint();
      await restoreRememberedSessionIfReady();
    } catch {
      try {
        const stack = await bridge.checkLocalStack();
        if (disposed) return;
        state.localStack = authoritativeLocalStack(stack);
        paint();
        await restoreRememberedSessionIfReady();
      } catch {
        // The safe restore error above remains visible when startup is unavailable.
      }
    }
  })();
  return {
    dispose: () => {
      disposed = true;
      stopLocalWorldPolling();
      if (localWorldExpiry !== null) clearTimeout(localWorldExpiry);
      localWorldExpiry = null;
      window.removeEventListener("focus", handleWindowFocus);
      root.replaceChildren();
    },
  };
}

function titleCase(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1).toLowerCase() : "Player";
}

function stageLabel(stage: ProgressEvent["stage"]): string {
  return {
    preparing: "Preparing",
    scanning: "Scanning",
    hashing: "Hashing",
    downloading: "Downloading",
    staging: "Staging",
    promoting: "Installing safely",
    complete: "Complete",
    failed: "Failed",
    cancelled: "Cancelled",
  }[stage];
}

function trackedOperation(
  busy: ViewState["busy"],
): LauncherOperation | null {
  if (busy === "select" || busy === "scan") return "scan";
  if (busy === "verify" || busy === "repair") return busy;
  if (busy === "install-prerequisite") return "install";
  return null;
}

function safeErrorCode(error: unknown): string {
  if (typeof error === "object" && error && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[a-z0-9_-]{1,64}$/.test(code)) return code;
  }
  return "operation_failed";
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
