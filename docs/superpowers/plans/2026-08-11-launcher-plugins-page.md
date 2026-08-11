# Launcher Plugins Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an accessible Readiness/Plugins center-panel switcher that keeps account and Play controls visible, exposes safe per-plugin inspection/actions, and packages the result as launcher `0.0.31`.

**Architecture:** Keep native prerequisite scanning, signed package installation, managed-file verification, and launch authority unchanged. Add a pure TypeScript plugin-page projection and a small navigation reducer, then render both center panels from the existing launcher state while the right rail remains outside both tab panels. Reuse existing native commands for every action; the new page adds no filesystem or network authority.

**Tech Stack:** TypeScript, Vitest/jsdom, CSS, Tauri 2, Rust/Cargo, PowerShell, Python/pytest, NSIS.

## Global Constraints

- Target 1 supports direct and Vortex-deployed installations only; Mod Organizer 2 remains unsupported.
- Third-party files are read-only and may only expose reviewed official-page or rescan actions.
- Only signed, allow-listed Veloria-owned files may be installed, verified, or repaired automatically.
- The Account, Local World, and Play controls remain visible on both center tabs.
- The center panel, not the full window or right rail, owns vertical scrolling at 100% through 200% Windows scaling.
- Raw paths, hashes, tokens, account IDs, database IDs, and signing material never render.
- Existing launch-gate authority remains unchanged and fail-closed.
- Use Node `22.23.2` and pnpm `11.9.0` for release verification.
- Package version is exactly `0.0.31`.

---

### Task 1: Pure plugin catalog projection

**Files:**
- Create: `launcher/src/plugin-page-model.ts`
- Create: `launcher/src/plugin-page-model.test.ts`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Consumes: `ReadinessGateView`, `PrerequisiteSummary`, and whether managed files are repairable.
- Produces: `derivePluginPageView(input: PluginPageInput): PluginPageView` with ordered `needsAttention`, `required`, and `optional` groups.

- [ ] **Step 1: Write the failing projection tests**

```ts
it("groups attention before verified dependencies without exposing paths", () => {
  const view = derivePluginPageView({
    gates: [
      { id: "skyrim-platform", componentId: "skyrim-platform", label: "Skyrim Platform 2.9.0", summary: "Missing", remediation: "Install it.", tone: "blocked", statusText: "BLOCKED", action: "open-official-page" },
      { id: "veloria-bridge", componentId: "veloria-bridge", label: "Veloria bridge files", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
    ],
    prerequisites: { gates: [
      { componentId: "skyrim-platform", state: "missing", observedVersion: null, expectedVersion: "2.9.0", summary: "Missing", remediation: "Install it.", action: "open-official-page" },
    ] },
    hasRepairableManagedFiles: false,
  });
  expect(view.groups.map((group) => group.id)).toEqual(["needs-attention", "required"]);
  expect(view.groups[0]!.rows[0]).toMatchObject({
    id: "skyrim-platform",
    status: "Missing",
    expectedVersion: "2.9.0",
    action: { kind: "open-official-page", label: "Open Official Page" },
  });
  expect(JSON.stringify(view)).not.toContain("Data/");
});

it("keeps verified Veloria files independent from missing SkyMP", () => {
  const view = derivePluginPageView({
    gates: [
      { id: "skymp-client", componentId: "skymp-client", label: "Veloria SkyMP client", summary: "Missing", remediation: "Install it.", tone: "blocked", statusText: "BLOCKED", action: "install-signed-package" },
      { id: "veloria-bridge", componentId: "veloria-bridge", label: "Veloria bridge files", summary: "Verified", remediation: "No action required.", tone: "ready", statusText: "VERIFIED", action: "none" },
    ],
    prerequisites: { gates: [
      { componentId: "skymp-client", state: "download_available", summary: "Missing", remediation: "Install it.", action: "install-signed-package" },
    ] },
    hasRepairableManagedFiles: false,
  });
  const rows = view.groups.flatMap((group) => group.rows);
  expect(rows.find((row) => row.id === "veloria-bridge")?.status).toBe("Verified");
  expect(rows.find((row) => row.id === "skymp-client")?.action?.kind).toBe("install-signed-package");
});
```

- [ ] **Step 2: Run the focused tests and confirm RED**

Run from `launcher/`:

```powershell
npm.cmd test -- --run src/plugin-page-model.test.ts
```

Expected: failure because `plugin-page-model.ts` and its exported types do not exist.

- [ ] **Step 3: Implement the strict view types and projection**

```ts
export type PluginStatus = "Verified" | "Missing" | "Needs Review" | "Checking" | "Locked";
export type PluginActionKind = PrerequisiteAction | "verify-managed" | "repair-managed";

export interface PluginRowView {
  readonly id: ReadinessGateView["id"];
  readonly componentId: string;
  readonly label: string;
  readonly summary: string;
  readonly remediation: string;
  readonly status: PluginStatus;
  readonly observedVersion: string | null;
  readonly expectedVersion: string | null;
  readonly action: { readonly kind: PluginActionKind; readonly label: string } | null;
}

export interface PluginPageView {
  readonly groups: readonly {
    readonly id: "needs-attention" | "required" | "optional";
    readonly label: "Needs Attention" | "Required" | "Optional";
    readonly rows: readonly PluginRowView[];
  }[];
}
```

Implement one fixed dependency-order table. Map native states as follows: `ready` to `Verified`; `missing`, `download_available`, and `manual_install_required` to `Missing`; `order_invalid`, `incompatible`, and `unsupported_manager` to `Needs Review`; active progress to `Checking`; other blocked states to `Locked`. Give a repairable Veloria bridge row `repair-managed`; otherwise give it `verify-managed`. Do not copy `relative_path` from verification results into this model.

The current prerequisite contract contains required components only, so this release does not render an empty Optional group. A later optional registry must extend the typed component contract before optional rows can appear; unknown component identifiers remain unrendered.

- [ ] **Step 4: Run focused tests and existing view-model tests**

```powershell
npm.cmd test -- --run src/plugin-page-model.test.ts src/local-view-model.test.ts
```

Expected: all tests pass.

- [ ] **Step 5: Commit Task 1**

```powershell
git add launcher/src/plugin-page-model.ts launcher/src/plugin-page-model.test.ts launcher/src/types.ts
git commit -m "feat: project launcher plugin catalog"
```

---

### Task 2: Accessible center-page navigation state

**Files:**
- Create: `launcher/src/launcher-navigation.ts`
- Create: `launcher/src/launcher-navigation.test.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`

**Interfaces:**
- Consumes: tab click/keyboard events, plugin row toggles, and readiness-gate navigation.
- Produces: `reduceLauncherNavigation(state, event): LauncherNavigationState` with `activePage`, `expandedPluginId`, and `focusPluginId`.

- [ ] **Step 1: Write reducer and DOM behavior tests first**

```ts
const initialNavigation: LauncherNavigationState = {
  activePage: "readiness",
  expandedPluginId: null,
  focusPluginId: null,
};

it("opens the matching plugin from a readiness gate", () => {
  expect(reduceLauncherNavigation(initialNavigation, {
    type: "readiness_plugin_requested",
    pluginId: "skyrim-platform",
  })).toEqual({
    activePage: "plugins",
    expandedPluginId: "skyrim-platform",
    focusPluginId: "skyrim-platform",
  });
});

it("switches tabs with ArrowRight and keeps account controls mounted", async () => {
  renderLauncher(fakeBridge(), root());
  const readiness = tab("Readiness");
  readiness.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(tab("Plugins").getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector('[data-testid="account-card"]')).toBeTruthy();
  expect(document.querySelector('[data-action="play"]')).toBeTruthy();
});
```

Add this exact DOM test helper next to the existing `click()` helper in `main.test.ts`:

```ts
function tab(label: "Readiness" | "Plugins"): HTMLButtonElement {
  const result = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find((candidate) => candidate.textContent?.trim() === label);
  if (!result) throw new Error(`Missing tab: ${label}`);
  return result;
}
```

- [ ] **Step 2: Run focused tests and confirm RED**

```powershell
npm.cmd test -- --run src/launcher-navigation.test.ts src/main.test.ts -t "tab|matching plugin"
```

Expected: missing reducer plus missing tablist and tab panels.

- [ ] **Step 3: Implement navigation reducer and ARIA tab shell**

```ts
export interface LauncherNavigationState {
  readonly activePage: "readiness" | "plugins";
  readonly expandedPluginId: ReadinessGateView["id"] | null;
  readonly focusPluginId: ReadinessGateView["id"] | null;
}

export type LauncherNavigationEvent =
  | { readonly type: "page_selected"; readonly page: LauncherNavigationState["activePage"] }
  | { readonly type: "tab_key_pressed"; readonly key: "ArrowLeft" | "ArrowRight" | "Home" | "End" }
  | { readonly type: "plugin_toggled"; readonly pluginId: ReadinessGateView["id"] }
  | { readonly type: "readiness_plugin_requested"; readonly pluginId: ReadinessGateView["id"] }
  | { readonly type: "plugin_focus_consumed" };
```

Initialize navigation once inside `renderLauncher()` and do not persist it. Render `role="tablist"`, two `role="tab"` buttons, and two labelled `role="tabpanel"` containers. Use `hidden` on the inactive panel. Keep `.side-rail` outside both panels. Implement Left/Right wrap, Home to Readiness, End to Plugins, and focus the newly selected tab.

- [ ] **Step 4: Make readiness rows navigate instead of expanding inline**

On readiness gate click, dispatch `readiness_plugin_requested`, repaint, then focus the element selected with ``[data-plugin-id="${pluginId}"]``. Do not render the existing large readiness remediation card after this task; remediation belongs to the expanded plugin row.

- [ ] **Step 5: Run navigation and existing accessibility tests**

```powershell
npm.cmd test -- --run src/launcher-navigation.test.ts src/main.test.ts
```

Expected: all tests pass, including existing login/game-link tests.

- [ ] **Step 6: Commit Task 2**

```powershell
git add launcher/src/launcher-navigation.ts launcher/src/launcher-navigation.test.ts launcher/src/main.ts launcher/src/main.test.ts
git commit -m "feat: add launcher readiness and plugins tabs"
```

---

### Task 3: Plugin rows and safe action routing

**Files:**
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/plugin-page-model.ts`
- Modify: `launcher/src/plugin-page-model.test.ts`

**Interfaces:**
- Consumes: `PluginPageView`, existing `LauncherBridge` methods, and existing operation state.
- Produces: expandable plugin rows with one allow-listed action each and no new native commands.

- [ ] **Step 1: Write failing UI action tests**

Extend the existing type import in `main.test.ts`:

```ts
import type { PrerequisiteSummary, ProgressEvent, VerificationSummary } from "./types";
```

Reuse the `tab()` helper from Task 2 and add this exact scan helper beside the existing `click()` helper:

```ts
async function openPlugin(label: string): Promise<void> {
  if (tab("Plugins").getAttribute("aria-selected") !== "true") await click("Plugins");
  await click(label);
}

async function selectAndScan(): Promise<void> {
  await click("Select Skyrim");
  await click("Scan Installed Files");
}
```

```ts
it("renders one expanded row and routes only its reviewed action", async () => {
  const open = vi.fn(async () => undefined);
  renderLauncher(fakeBridge({ openPrerequisiteAction: open }), root());
  await selectAndScan();
  await click("Plugins");
  await click("Skyrim Platform 2.9.0");
  expect(document.querySelectorAll('[data-testid="plugin-details"]')).toHaveLength(1);
  await click("Open Official Page");
  expect(open).toHaveBeenCalledWith("skyrim-platform");
});

it("uses existing signed install and managed verification commands", async () => {
  const installedSummary: PrerequisiteSummary = { gates: [
    { componentId: "skymp-client", state: "ready", summary: "Prerequisite verified.", remediation: "No action required.", action: "none" },
    { componentId: "skymp-settings", state: "ready", summary: "Prerequisite verified.", remediation: "No action required.", action: "none" },
  ] };
  const install = vi.fn(async () => installedSummary);
  const verify = vi.fn(async () => validSummary);
  renderLauncher(fakeBridge({ installSignedPrerequisite: install, verifyInstallation: verify }), root());
  await selectAndScan();
  await openPlugin("Veloria SkyMP client");
  await click("Install Signed Package");
  expect(install).toHaveBeenCalledWith("installation-1", "skymp-client", expect.any(Function));
  await openPlugin("Veloria bridge files");
  await click("Verify Veloria Files");
  expect(verify).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 2: Run focused tests and confirm RED**

```powershell
npm.cmd test -- --run src/main.test.ts -t "expanded row|signed install"
```

Expected: plugin rows/actions are absent.

- [ ] **Step 3: Extract reusable operation functions before rendering**

Inside `renderLauncher()`, retain one implementation each for:

```ts
const scanInstalledFiles = (): void => {
  if (!state.installation) return;
  void run("scan", async () => {
    const prerequisites = await bridge.scanPrerequisites(
      state.installation!.installationId,
      acceptProgress,
    );
    state.operationState = reduceLauncherState(state.operationState, {
      type: "operation_completed",
      operation: "scan",
      prerequisites,
    });
    state.prerequisites = state.operationState.lastCompletedPrerequisites;
    state.officialActionCompletedId = null;
    state.localStack = await bridge.checkLocalStack();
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

const verifyManagedFiles = (): void => {
  if (!state.installation) return;
  void run("verify", async () => {
    const verification = await bridge.verifyInstallation(
      state.installation!.installationId,
      acceptProgress,
    );
    state.operationState = reduceLauncherState(state.operationState, {
      type: "operation_completed",
      operation: "verify",
      verification,
    });
    state.verification = state.operationState.lastCompletedVerification;
    state.localStack = await bridge.checkLocalStack();
    await refreshLaunchGate();
    state.message = integrityValid()
      ? "All required managed files passed verification."
      : "One or more required managed files need repair.";
  });
};

const repairManagedFiles = (): void => {
  if (!state.installation || !state.verification) return;
  void run("repair", async () => {
    const verification = await bridge.repairInstallation(
      state.installation!.installationId,
      state.verification!.verificationId,
      acceptProgress,
    );
    state.operationState = reduceLauncherState(state.operationState, {
      type: "operation_completed",
      operation: "repair",
      verification,
    });
    state.verification = state.operationState.lastCompletedVerification;
    state.localStack = await bridge.checkLocalStack();
    await refreshLaunchGate();
    state.message = integrityValid()
      ? "Repair completed and all managed files are valid."
      : "Repair finished, but verification still reports a blocking issue.";
  });
};
```

Both the legacy bottom controls and plugin-row actions call these functions. Do not duplicate bridge invocations or state transitions.

- [ ] **Step 4: Render groups, rows, details, and action buttons**

Each row button gets `data-plugin-id`, `aria-expanded`, and `aria-controls`. Each open detail region gets `data-testid="plugin-details"`, the sanitized summary/remediation/version fields, and at most one action button. Render no empty Optional heading. Disable row actions whenever `state.busy` is non-null.

- [ ] **Step 5: Run plugin, main, and vertical-slice tests**

```powershell
npm.cmd test -- --run src/plugin-page-model.test.ts src/main.test.ts tests/local-launcher-vertical-slice.test.ts tests/prerequisite-downloader-vertical-slice.test.ts
```

Expected: all tests pass; existing response-loss and preserved-result flows remain green.

- [ ] **Step 6: Commit Task 3**

```powershell
git add launcher/src/main.ts launcher/src/main.test.ts launcher/src/plugin-page-model.ts launcher/src/plugin-page-model.test.ts
git commit -m "feat: add safe launcher plugin actions"
```

---

### Task 4: Fixed right rail and independently scrolling center panel

**Files:**
- Modify: `launcher/src/styles.css`
- Modify: `launcher/src/main.ts`
- Create: `launcher/src/layout-contract.test.ts`
- Modify: `launcher/src/main.test.ts`

**Interfaces:**
- Consumes: the Task 2 tab/panel DOM.
- Produces: a bounded `.center-workspace` and `.center-scroll-region` while `.side-rail` remains a sibling.

- [ ] **Step 1: Write DOM and stylesheet contract tests**

```ts
import { readFileSync } from "node:fs";

it("keeps the side rail outside the independently scrolling tab panels", () => {
  renderLauncher(fakeBridge(), root());
  const workspace = document.querySelector('[data-testid="center-workspace"]')!;
  const rail = document.querySelector('[data-testid="side-rail"]')!;
  expect(workspace.contains(rail)).toBe(false);
  expect(document.querySelectorAll(".center-scroll-region")).toHaveLength(2);
});

it("bounds center scrolling without making the desktop shell scroll", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.center-workspace[^}]*max-height:/s);
  expect(css).toMatch(/\.center-scroll-region[^}]*overflow-y:\s*auto/s);
  expect(css).toMatch(/body[^}]*overflow:\s*hidden/s);
});
```

- [ ] **Step 2: Run tests and confirm RED**

```powershell
npm.cmd test -- --run src/layout-contract.test.ts src/main.test.ts -t "side rail|center scrolling"
```

Expected: missing workspace/scroll-region structure and CSS rules.

- [ ] **Step 3: Implement the desktop grid and scroll boundaries**

Use `.center-workspace { grid-area: readiness; min-height: 0; max-height: calc(100vh - 96px); display: flex; flex-direction: column; }` and `.center-scroll-region { min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }`. Preserve the current wallpaper, gradients, right-rail width, and mobile breakpoint. At `max-width: 900px`, allow document scrolling and keep both panels in normal flow.

- [ ] **Step 4: Add focus, high-contrast, reduced-motion, and 200% scaling rules**

Tabs and expanders use visible `:focus-visible` outlines. Status retains text labels. Add no motion beyond existing UI; under `prefers-reduced-motion: reduce`, disable smooth scrolling if introduced. Ensure long remediation wraps and action buttons do not create horizontal overflow.

- [ ] **Step 5: Run all launcher UI tests and build**

```powershell
npm.cmd test -- --run
npm.cmd run build
```

Expected: all UI tests pass and Vite production build exits 0.

- [ ] **Step 6: Commit Task 4**

```powershell
git add launcher/src/styles.css launcher/src/main.ts launcher/src/main.test.ts launcher/src/layout-contract.test.ts
git commit -m "fix: keep launcher account rail visible"
```

---

### Task 5: Version 0.0.31 and release verification

**Files:**
- Modify: `launcher/package.json`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/Cargo.lock`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/scripts/audit-installer.ps1`
- Modify: `launcher/scripts/local_test_capsule.py`
- Modify: version assertions in `launcher/tests/test_local_test_capsule.py`

**Interfaces:**
- Consumes: the completed UI and existing local release pipeline.
- Produces: audited NSIS installer `Kingdoms of Veloria Launcher_0.0.31_x64-setup.exe`.

- [ ] **Step 1: Write the version-gate failures first**

Change test expectations to require `0.0.31` before changing production version files:

```py
assert manifest["minimum_launcher_version"] == "0.0.31"
```

Change the installer audit expectation to `0.0.31`, then run it against the current `0.0.30` config and confirm it fails with `The unified test installer version must be 0.0.31.`

- [ ] **Step 2: Update every authoritative version source**

Set exactly `0.0.31` in `package.json`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`, `audit-installer.ps1`, and `local_test_capsule.py`. Run:

```powershell
rg -n "0\.0\.30" launcher --glob "!node_modules/**" --glob "!src-tauri/target/**" --glob "!dist/**"
```

Expected: no output.

- [ ] **Step 3: Run the full launcher verification matrix**

```powershell
Set-Location launcher
npm.cmd test -- --run
npm.cmd run build
$env:VELORIA_LOCAL_TEST_PROFILE_PATH = (Resolve-Path 'src-tauri/tests/fixtures/local-test-profile.json').Path
cargo test --manifest-path src-tauri/Cargo.toml --features local-staff-test
Remove-Item Env:VELORIA_LOCAL_TEST_PROFILE_PATH
python -m pytest tests/test_local_test_capsule.py tests/test_build_skymp_client.py -q
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/audit-installer.ps1
```

Expected: UI, Rust, and Python tests pass; audit prints `VELORIA_INSTALLER_AUDIT_OK`.

- [ ] **Step 4: Build the fresh signed local-test capsule and NSIS installer**

Before running, move the prior ignored `.staff-alpha/local-release`, `.staff-alpha/local-client-package`, and `.staff-alpha/local-skymp-package` directories to timestamped ignored archive names so the release script's no-overwrite gate remains intact. Then run from the repository root:

```powershell
.\launcher\scripts\New-LocalTestRelease.ps1 `
  -NodePath 'F:\tools\node-v22.23.2-win-x64\node.exe' `
  -PnpmPath "$PWD\.staff-alpha\pnpm-11.9.cmd" `
  -PythonPath (Get-Command python).Source `
  -SkyrimRoot 'G:\SteamLibrary\steamapps\common\Skyrim Special Edition'
```

Expected: the script builds one NSIS installer, writes ignored `build-evidence.json`, retains no private key, and confirms production manifest/signature bytes are unchanged.

- [ ] **Step 5: Verify artifact identity and repository scope**

```powershell
$installer = Get-Item 'launcher\src-tauri\target\release\bundle\nsis\Kingdoms of Veloria Launcher_0.0.31_x64-setup.exe'
Get-FileHash -Algorithm SHA256 -LiteralPath $installer.FullName
git diff --check
git status --short
```

Expected: installer exists with a reported SHA-256; no generated package, credential, local profile, or signing material is tracked.

- [ ] **Step 6: Commit Task 5**

```powershell
git add launcher/package.json launcher/src-tauri/Cargo.toml launcher/src-tauri/Cargo.lock launcher/src-tauri/tauri.conf.json launcher/scripts/audit-installer.ps1 launcher/scripts/local_test_capsule.py launcher/tests/test_local_test_capsule.py
git commit -m "chore: release local launcher 0.0.31"
```

## Final Self-Review Gate

- Confirm every design requirement maps to a task above.
- Confirm no new Tauri capability, shell execution, arbitrary HTTP client, or filesystem authority was added.
- Confirm Account/Login, Local World, and Play are siblings of the tab workspace.
- Confirm third-party actions never call signed repair and Veloria actions never call arbitrary URLs.
- Confirm the bridge row can be verified while Play is locked.
- Confirm `git diff --check`, all test matrices, production build, installer audit, and artifact hash are fresh before reporting completion.
