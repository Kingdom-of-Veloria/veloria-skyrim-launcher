# Kingdoms of Veloria Mandatory Launcher Updater Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a mandatory, signature-verified Tauri 2 startup updater backed by manually approved GitHub Releases and correct the launcher so it never reports client readiness before SKSE and signed SkyMP requirements pass.

**Architecture:** A focused TypeScript update coordinator owns the startup gate and wraps the official Tauri updater/process APIs behind an injectable interface. Tauri owns signature verification and installation using one embedded production public key; the corresponding private key exists only in the protected `launcher-production` GitHub Environment and an encrypted offline owner backup. A manually dispatched, SHA-pinned Windows workflow builds a draft signed release, validates `latest.json`, and publishes only after every local and release gate succeeds.

**Tech Stack:** Tauri 2, Rust 1.77.2+, TypeScript/Vite, Vitest, pnpm 11.9.0, `tauri-plugin-updater` 2.10.1, `tauri-plugin-process` 2.3.1, GitHub Actions, NSIS, PowerShell.

## Global Constraints

- Updater endpoint is exactly `https://github.com/gameforgecollective/kingdoms-of-veloria/releases/latest/download/latest.json`.
- Packaged builds provide no Skip, Later, offline bypass, downgrade, custom endpoint, or insecure transport option.
- All launcher controls remain disabled until the update check returns `current`.
- A detected update downloads and installs automatically, verifies through Tauri, and relaunches.
- Updater private key and password never enter Git, logs, artifacts, pull requests, fixtures, or the launcher bundle.
- Protected GitHub Environment secrets are named `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
- Updater artifacts and game-asset Manifest v2 remain separate trust domains.
- `Ready` requires valid integrity plus both `skseReady` and `skympReady`.
- Release workflow runs only through `workflow_dispatch` and publishes only after protected-environment approval.
- Third-party Actions use the full immutable SHAs recorded in Task 6.
- Batch 1 does not implement or claim live launcher login, production game assets, or SkyMP connectivity.

---

### Task 1: Correct Client Readiness Semantics

**Files:**
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/main.ts`

**Interfaces:**
- Consumes: `VerificationSummary.report`, `VerificationSummary.readiness.skseReady`, and `VerificationSummary.readiness.skympReady`.
- Produces: `clientReady(): boolean` and integrity labels `Ready`, `Client Not Ready`, `Required Repair`, or `Awaiting Verification`.

- [ ] **Step 1: Write the failing frontend tests**

Add assertions to `launcher/src/main.test.ts` proving an empty signed manifest and missing SkyMP contract never produce `Ready`:

```ts
it("labels a valid empty manifest as Client Not Ready", async () => {
  const summary: VerificationSummary = {
    ...validSummary,
    report: { components: [] },
    readiness: {
      skseReady: true,
      skympReady: false,
      missingComponents: ["Data/Platform/Plugins/skymp5-client.js"],
      blockingReasons: ["The signed manifest does not define the required SkyMP client."],
    },
  };
  renderLauncher(fakeBridge({ verifyInstallation: vi.fn(async () => summary) }), root());
  await click("Select Skyrim");
  await click("Verify");
  expect(integritySummary()).toContain("Client Not Ready");
  expect(integritySummary()).not.toMatch(/\bReady\b/);
});

it("labels a fully verified SKSE and SkyMP client as Ready", async () => {
  renderLauncher(fakeBridge(), root());
  await click("Select Skyrim");
  await click("Verify");
  expect(integritySummary()).toContain("Ready");
});
```

Use small local helpers `root()` and `integritySummary()` only if they reduce repeated DOM selectors; do not change production behavior in this step.

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `cd launcher && pnpm test -- --run src/main.test.ts`

Expected: FAIL because the current `ready` variable checks only component integrity and renders `Ready` for the empty development manifest.

- [ ] **Step 3: Implement the minimal readiness correction**

In `launcher/src/main.ts`, keep component integrity separate and derive readiness explicitly:

```ts
const integrityValid = (): boolean =>
  Boolean(state.verification) &&
  state.verification!.report.components.every((component) => component.status === "valid");

const clientReady = (): boolean =>
  integrityValid() &&
  state.verification?.readiness.skseReady === true &&
  state.verification?.readiness.skympReady === true;
```

Render `Ready` only for `clientReady()`. Render `Required Repair` before `Client Not Ready` when a repairable integrity failure exists. Replace the zero-asset success copy with `Signed development manifest verified; required SkyMP assets are not published.`

- [ ] **Step 4: Run frontend verification**

Run: `cd launcher && pnpm test`

Run: `cd launcher && pnpm build`

Expected: all frontend tests and the production build pass.

- [ ] **Step 5: Commit**

```bash
git add launcher/src/main.ts launcher/src/main.test.ts
git commit -m "fix: report actual client readiness"
```

---

### Task 2: Build the Testable Mandatory Update Coordinator

**Files:**
- Create: `launcher/src/updater.ts`
- Create: `launcher/src/updater.test.ts`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Produces:

```ts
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
```

- Consumes later: official `check()` and `relaunch()` functions through `createTauriUpdateAdapter()`.

- [ ] **Step 1: Write failing coordinator tests**

In `launcher/src/updater.test.ts`, use injected functions rather than mocking network traffic:

```ts
it("returns current when no signed update exists", async () => {
  const states: UpdateGateState[] = [];
  const adapter = createUpdateAdapter({
    check: async () => null,
    relaunch: async () => undefined,
  });
  await expect(adapter.run((state) => states.push(state))).resolves.toBe("current");
  expect(states).toEqual([{ kind: "checking" }, { kind: "current" }]);
});

it("downloads, installs, and relaunches a detected update without a skip path", async () => {
  const calls: string[] = [];
  const adapter = createUpdateAdapter({
    check: async () => fakeUpdate("0.3.0", calls),
    relaunch: async () => { calls.push("relaunch"); },
  });
  await expect(adapter.run(() => undefined)).resolves.toBe("relaunching");
  expect(calls).toEqual(["download-and-install", "relaunch"]);
});

it("fails closed with a redacted error", async () => {
  const states: UpdateGateState[] = [];
  const adapter = createUpdateAdapter({
    check: async () => { throw new Error("https://secret.invalid/update?token=leak"); },
    relaunch: async () => undefined,
  });
  await expect(adapter.run((state) => states.push(state))).rejects.toThrow("update gate blocked");
  expect(states.at(-1)).toEqual({ kind: "blocked", message: "Update check failed — Retry" });
  expect(JSON.stringify(states)).not.toContain("secret.invalid");
});
```

- [ ] **Step 2: Run tests and verify RED**

Run: `cd launcher && pnpm test -- --run src/updater.test.ts`

Expected: FAIL because `updater.ts`, `UpdateGateState`, and `createUpdateAdapter` do not exist.

- [ ] **Step 3: Implement the coordinator**

Create `launcher/src/updater.ts` with a narrow dependency boundary:

```ts
interface UpdateHandle {
  version: string;
  downloadAndInstall(onEvent: (event: DownloadEvent) => void): Promise<void>;
}

interface UpdateDependencies {
  check(): Promise<UpdateHandle | null>;
  relaunch(): Promise<void>;
}

export function createUpdateAdapter(dependencies: UpdateDependencies): UpdateAdapter {
  return {
    async run(onState) {
      onState({ kind: "checking" });
      try {
        const update = await dependencies.check();
        if (!update) {
          onState({ kind: "current" });
          return "current";
        }
        let downloaded = 0;
        let total: number | null = null;
        await update.downloadAndInstall((event) => {
          if (event.event === "Started") total = event.data.contentLength ?? null;
          if (event.event === "Progress") downloaded += event.data.chunkLength;
          onState({ kind: "downloading", version: update.version, downloaded, total });
        });
        onState({ kind: "installing", version: update.version });
        onState({ kind: "relaunching", version: update.version });
        await dependencies.relaunch();
        return "relaunching";
      } catch {
        onState({ kind: "blocked", message: "Update check failed — Retry" });
        throw new Error("update gate blocked");
      }
    },
  };
}
```

Import the official `DownloadEvent` type from `@tauri-apps/plugin-updater` and handle its three variants exhaustively: `Started` captures `contentLength`, `Progress` adds `chunkLength`, and `Finished` emits the installing state. Preserve the public interface above.

- [ ] **Step 4: Run focused and complete tests**

Run: `cd launcher && pnpm test -- --run src/updater.test.ts`

Run: `cd launcher && pnpm test`

Expected: all tests pass without network access.

- [ ] **Step 5: Commit**

```bash
git add launcher/src/updater.ts launcher/src/updater.test.ts launcher/src/types.ts
git commit -m "feat: add mandatory update coordinator"
```

---

### Task 3: Integrate the Startup Update Gate Into the Launcher UI

**Files:**
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/styles.css`

**Interfaces:**
- Consumes: `UpdateAdapter.run(onState)` and `UpdateGateState` from Task 2.
- Produces: `renderLauncher(bridge, updater, root)` with account and game controls gated until updater state is `current`.

- [ ] **Step 1: Write failing UI-gate tests**

Update test construction to inject an updater. Add these cases:

```ts
it("locks every operational control while checking for updates", () => {
  renderLauncher(fakeBridge(), pendingUpdater(), root());
  expect(button("Sign in").disabled).toBe(true);
  expect(button("Select Skyrim").disabled).toBe(true);
  expect(button("Verify").disabled).toBe(true);
  expect(button("Play").disabled).toBe(true);
});

it("unlocks the normal flow only after the launcher is current", async () => {
  renderLauncher(fakeBridge(), currentUpdater(), root());
  await screenContains("Launcher is current");
  expect(button("Select Skyrim").disabled).toBe(false);
});

it("keeps controls locked and exposes only Retry after an update failure", async () => {
  renderLauncher(fakeBridge(), blockedUpdater(), root());
  await screenContains("Update check failed");
  expect(button("Retry").disabled).toBe(false);
  expect(button("Play").disabled).toBe(true);
});
```

- [ ] **Step 2: Run tests and verify RED**

Run: `cd launcher && pnpm test -- --run src/main.test.ts`

Expected: FAIL because `renderLauncher` has no updater dependency and the controls render before an update decision.

- [ ] **Step 3: Implement update state and Retry**

Add `updateState` and `updateGateRunning` to the view state. Start the check immediately after the first paint. Gate login form submission, directory selection, Verify, Repair, and Play on `updateState.kind === "current"`. Retry calls the same updater adapter again and never changes endpoint or policy.

Render only safe update information:

```html
<section class="update-gate" aria-live="polite">
  <span class="field-label">Launcher update</span>
  <strong>Checking for launcher updates</strong>
  <small>Play remains locked until this launcher is current.</small>
</section>
```

For `blocked`, render the fixed safe message and one `Retry` button. For `downloading`, render authenticated version and bounded progress. Do not render release body HTML, URLs, signatures, or local paths.

- [ ] **Step 4: Run UI verification**

Run: `cd launcher && pnpm test`

Run: `cd launcher && pnpm build`

Expected: all tests pass and the production frontend compiles.

- [ ] **Step 5: Commit**

```bash
git add launcher/src/main.ts launcher/src/main.test.ts launcher/src/styles.css
git commit -m "feat: gate launcher startup on signed updates"
```

---

### Task 4: Bootstrap the Production Updater Key and Tauri Plugins

**Files:**
- Modify: `launcher/package.json`
- Modify: `launcher/pnpm-lock.yaml`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/Cargo.lock`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/capabilities/default.json`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Create: `launcher/scripts/verify-updater-config.ps1`

**Interfaces:**
- Consumes: Tauri updater public key generated by the owner bootstrap.
- Produces: configured Tauri updater 2.10.1, process 2.3.1, updater artifacts, passive Windows install, and minimal frontend permissions.

- [ ] **Step 1: Write the failing updater configuration audit**

Create `launcher/scripts/verify-updater-config.ps1`. It must parse configuration rather than grep generated bundles:

```powershell
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$expected = 'https://github.com/gameforgecollective/kingdoms-of-veloria/releases/latest/download/latest.json'
Assert ($config.bundle.createUpdaterArtifacts -eq $true) 'Updater artifacts are not enabled.'
Assert (@($config.plugins.updater.endpoints).Count -eq 1) 'Exactly one updater endpoint is required.'
Assert ($config.plugins.updater.endpoints[0] -ceq $expected) 'Updater endpoint is not approved.'
Assert ($config.plugins.updater.pubkey.Length -ge 80) 'Updater public key is missing or too short.'
Assert (-not $config.plugins.updater.dangerousInsecureTransportProtocol) 'Insecure updater transport is forbidden.'
Assert ($config.plugins.updater.windows.installMode -ceq 'passive') 'Windows updater must use passive mode.'
```

Also assert `updater:default` and `process:allow-restart` are the only new plugin permissions, and reject `shell:`, generic `http:`, generic filesystem scopes, and `process:allow-exit` if present.

- [ ] **Step 2: Run the audit and verify RED**

Run: `cd launcher && powershell -ExecutionPolicy Bypass -File scripts/verify-updater-config.ps1`

Expected: FAIL because updater dependencies, endpoint, public key, artifacts, and capabilities are absent.

- [ ] **Step 3: Generate the updater signing key outside the repository**

Run interactively from `launcher/`:

```powershell
$keyDirectory = Join-Path $env:LOCALAPPDATA 'KingdomsOfVeloria\Signing'
New-Item -ItemType Directory -Force -Path $keyDirectory | Out-Null
pnpm tauri signer generate -- -w (Join-Path $keyDirectory 'launcher-updater.key')
```

Enter a new unique signing password in the CLI prompt. Do not paste the password into chat, PowerShell history, source files, or a command argument. Confirm these two files exist outside the repository:

```powershell
Get-Item "$env:LOCALAPPDATA\KingdomsOfVeloria\Signing\launcher-updater.key"
Get-Item "$env:LOCALAPPDATA\KingdomsOfVeloria\Signing\launcher-updater.key.pub"
```

Copy the exact `.pub` file contents into `plugins.updater.pubkey`. Never copy the private-key file contents into any tracked file.

- [ ] **Step 4: Configure protected GitHub key custody**

In GitHub repository settings, create Environment `launcher-production`, add Sarah as a required reviewer, and prevent self-bypassing when the repository plan supports it. Add environment secrets using the local files and GitHub UI or interactive `gh secret set` so values never appear in command output:

```powershell
$privateKeyPath = Join-Path $env:LOCALAPPDATA 'KingdomsOfVeloria\Signing\launcher-updater.key'
Get-Content -Raw -LiteralPath $privateKeyPath | gh secret set TAURI_SIGNING_PRIVATE_KEY --repo gameforgecollective/kingdoms-of-veloria --env launcher-production
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo gameforgecollective/kingdoms-of-veloria --env launcher-production
gh secret list --repo gameforgecollective/kingdoms-of-veloria --env launcher-production
```

Verify only the secret names and timestamps. Preserve one encrypted offline owner recovery copy before removing any unencrypted bootstrap copy.

- [ ] **Step 5: Add exact plugin dependencies and runtime adapters**

Run:

```powershell
cd launcher
pnpm add @tauri-apps/plugin-updater@2.10.1 @tauri-apps/plugin-process@2.3.1
cd src-tauri
cargo add tauri-plugin-updater@2.10.1
cargo add tauri-plugin-process@2.3.1
```

Set `rust-version = "1.77.2"`. Register both plugins for desktop in `src-tauri/src/lib.rs`. In `launcher/src/updater.ts`, add `createTauriUpdateAdapter()` using `check({ timeout: 10_000 })` and `relaunch()` with no runtime endpoint, public key, target, proxy, headers, or downgrade option.

- [ ] **Step 6: Configure Tauri and capabilities**

Load the generated public key and set the updater configuration programmatically so no placeholder can be committed:

```powershell
$publicKeyPath = Join-Path $env:LOCALAPPDATA 'KingdomsOfVeloria\Signing\launcher-updater.key.pub'
$publicKey = (Get-Content -Raw -LiteralPath $publicKeyPath).Trim()
if ([string]::IsNullOrWhiteSpace($publicKey)) { throw 'Updater public key is empty.' }
```

Set `plugins.updater.pubkey` to `$publicKey`, and configure the remaining fixed fields exactly as follows:

```json
"bundle": {
  "active": true,
  "targets": ["nsis"],
  "createUpdaterArtifacts": true
},
"plugins": {
  "updater": {
    "endpoints": [
      "https://github.com/gameforgecollective/kingdoms-of-veloria/releases/latest/download/latest.json"
    ],
    "windows": { "installMode": "passive" }
  }
}
```

Add only `updater:default` and `process:allow-restart` to `src-tauri/capabilities/default.json`.

- [ ] **Step 7: Run configuration and complete tests**

Run:

```powershell
cd launcher
powershell -ExecutionPolicy Bypass -File scripts\verify-updater-config.ps1
pnpm test
pnpm build
cd src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
Get-ChildItem tests -Filter *.rs | ForEach-Object { cargo test --test $_.BaseName -- --nocapture; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
```

Expected: all audits, tests, builds, formatting, and Clippy pass.

- [ ] **Step 8: Commit**

Before staging, run `git grep -n -E 'TAURI_SIGNING_PRIVATE_KEY=|BEGIN.*PRIVATE KEY|AGE-SECRET-KEY|untrusted comment: minisign secret key' -- . ':!docs/superpowers/plans/2026-08-03-launcher-mandatory-updater.md'` and require no result.

```bash
git add launcher/package.json launcher/pnpm-lock.yaml launcher/src/updater.ts launcher/src-tauri launcher/scripts/verify-updater-config.ps1
git commit -m "feat: configure signed Tauri updates"
```

---

### Task 5: Add Deterministic Release Contract Scripts

**Files:**
- Create: `launcher/scripts/validate-release-input.ps1`
- Create: `launcher/scripts/validate-latest-json.ps1`
- Create: `launcher/tests/fixtures/latest-valid.json`
- Modify: `launcher/scripts/audit-installer.ps1`

**Interfaces:**
- Produces:

```powershell
validate-release-input.ps1 -Tag 'v0.3.0'
validate-latest-json.ps1 -Path '.release/latest.json' -Tag 'v0.3.0' -Repository 'gameforgecollective/kingdoms-of-veloria'
```

- Consumes: package/config/Cargo versions and Tauri static updater JSON.

- [ ] **Step 1: Create valid and invalid release fixtures**

Create `latest-valid.json` with exact fake-but-structurally-valid data:

```json
{
  "version": "0.3.0",
  "notes": "Fixture only",
  "pub_date": "2026-08-03T12:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "fixture-signature-not-used-for-installation",
      "url": "https://github.com/gameforgecollective/kingdoms-of-veloria/releases/download/v0.3.0/Kingdoms.of.Veloria.Launcher_0.3.0_x64-setup.nsis.zip"
    }
  }
}
```

Tests invoke scripts against copies changed to a foreign host, empty signature, missing Windows target, wrong version, invalid tag, and mismatched package versions.

- [ ] **Step 2: Write failing Pester-free script tests**

Add a `-SelfTest` switch to each script. The self-test builds temporary JSON/config copies, invokes the validation function, and exits nonzero if any invalid case is accepted. This avoids adding a new PowerShell test framework.

- [ ] **Step 3: Run tests and verify RED**

Run:

```powershell
cd launcher
powershell -ExecutionPolicy Bypass -File scripts\validate-release-input.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts\validate-latest-json.ps1 -SelfTest
```

Expected: FAIL because both scripts do not exist.

- [ ] **Step 4: Implement exact release validation**

`validate-release-input.ps1` must:

- accept tags matching `^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`;
- parse versions from package JSON, Tauri JSON, and Cargo TOML;
- require all three versions to equal the tag without `v`;
- call `gh release view $Tag` and fail when the tag already exists during CI mode.

`validate-latest-json.ps1` must:

- require exact SemVer equality with the tag;
- require exactly one supported Windows updater selection for NSIS;
- require a non-empty signature string;
- require HTTPS with host `github.com`;
- require path prefix `/gameforgecollective/kingdoms-of-veloria/releases/download/$Tag/`;
- reject credentials, query strings, fragments, redirects, and foreign origins;
- cap `latest.json` at 64 KiB.

- [ ] **Step 5: Extend installer audit**

Require exact package versions, updater dependencies, updater modules, approved endpoint, real public-key shape, no private keys, no Electron artifacts, and no updater override environment variable. Scan `.github/workflows/release-launcher.yml` for floating `uses:` references and reject any not matching `@[0-9a-f]{40}`.

- [ ] **Step 6: Run script and installer audits**

Run:

```powershell
cd launcher
powershell -ExecutionPolicy Bypass -File scripts\validate-release-input.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts\validate-latest-json.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts\audit-installer.ps1
```

Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add launcher/scripts launcher/tests/fixtures/latest-valid.json
git commit -m "test: enforce launcher release contracts"
```

---

### Task 6: Add the Protected SHA-Pinned GitHub Release Workflow

**Files:**
- Create: `.github/workflows/release-launcher.yml`
- Modify: `launcher/package.json`
- Modify: `launcher/README.md`

**Interfaces:**
- Consumes: `workflow_dispatch.inputs.release_tag`, protected Environment secrets, Task 5 validation scripts, and updater-enabled Tauri configuration.
- Produces: a validated published GitHub Release containing NSIS installer, updater bundle/signature, checksum, and `latest.json`.

**Pinned Action commits resolved August 3, 2026:**

- `actions/checkout@11d5960a326750d5838078e36cf38b85af677262`
- `pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1`
- `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020`
- `dtolnay/rust-toolchain@4cda84d5c5c54efe2404f9d843567869ab1699d4`
- `tauri-apps/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5`

- [ ] **Step 1: Write the workflow audit before the workflow**

Extend `audit-installer.ps1` first to require:

- only `workflow_dispatch` trigger;
- job `environment.name` exactly `launcher-production`;
- job permissions exactly `contents: write` with no broader repository permissions;
- the five exact Action SHAs above;
- `projectPath: launcher`;
- `releaseDraft: true` during build;
- `updaterJsonPreferNsis: true`;
- `uploadUpdaterJson: true` and `uploadUpdaterSignatures: true`;
- final validation before `gh release edit --draft=false`.

- [ ] **Step 2: Run audit and verify RED**

Run: `cd launcher && powershell -ExecutionPolicy Bypass -File scripts/audit-installer.ps1`

Expected: FAIL because `.github/workflows/release-launcher.yml` does not exist.

- [ ] **Step 3: Add package-manager identity**

Set this exact field in `launcher/package.json`:

```json
"packageManager": "pnpm@11.9.0"
```

Do not introduce npm or yarn lockfiles.

- [ ] **Step 4: Create the release workflow**

Create `.github/workflows/release-launcher.yml` with this job structure:

```yaml
name: Release Veloria Launcher

on:
  workflow_dispatch:
    inputs:
      release_tag:
        description: Release tag matching launcher version, for example v0.3.0
        required: true
        type: string

jobs:
  publish-release:
    environment:
      name: launcher-production
    permissions:
      contents: write
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1
        with:
          version: 11.9.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: 24.18.0
          cache: pnpm
          cache-dependency-path: launcher/pnpm-lock.yaml
      - uses: dtolnay/rust-toolchain@4cda84d5c5c54efe2404f9d843567869ab1699d4
        with:
          toolchain: 1.97.1
      - name: Validate release input
        shell: pwsh
        run: launcher/scripts/validate-release-input.ps1 -Tag '${{ inputs.release_tag }}' -Ci
      - name: Install locked frontend dependencies
        working-directory: launcher
        run: pnpm install --frozen-lockfile
      - name: Verify frontend
        working-directory: launcher
        run: |
          pnpm test
          pnpm build
      - name: Verify native code
        working-directory: launcher/src-tauri
        shell: pwsh
        run: |
          cargo fmt --all -- --check
          cargo clippy --all-targets --all-features -- -D warnings
          Get-ChildItem tests -Filter *.rs | ForEach-Object { cargo test --test $_.BaseName -- --nocapture; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
      - name: Audit release source
        shell: pwsh
        run: launcher/scripts/audit-installer.ps1
      - name: Build signed draft release
        id: tauri
        uses: tauri-apps/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
          TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
        with:
          projectPath: launcher
          tagName: ${{ inputs.release_tag }}
          releaseName: Kingdoms of Veloria Launcher ${{ inputs.release_tag }}
          releaseBody: Signed mandatory launcher update.
          releaseDraft: true
          prerelease: false
          args: --bundles nsis
          updaterJsonPreferNsis: true
          uploadUpdaterJson: true
          uploadUpdaterSignatures: true
      - name: Validate draft update metadata
        shell: pwsh
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          New-Item -ItemType Directory -Force .release | Out-Null
          gh release download '${{ inputs.release_tag }}' --pattern latest.json --dir .release
          launcher/scripts/validate-latest-json.ps1 -Path .release/latest.json -Tag '${{ inputs.release_tag }}' -Repository gameforgecollective/kingdoms-of-veloria
      - name: Publish validated release
        shell: pwsh
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: gh release edit '${{ inputs.release_tag }}' --draft=false
```

During implementation, verify the selected immutable `tauri-action` SHA supports every named input. If an input differs, use the exact input from that pinned action's `action.yml` and update both workflow audit and plan-derived code together; do not switch to a floating tag.

- [ ] **Step 5: Document release operation and recovery**

Update `launcher/README.md` with:

- how to increment all three versions;
- how to dispatch `Release Veloria Launcher` with the matching tag;
- approval behavior of `launcher-production`;
- where to inspect the draft and signed assets;
- how to delete a failed draft before retrying the same tag;
- explicit warning that updater signing key loss prevents future updates;
- distinction between updater signing and Windows Authenticode signing.

- [ ] **Step 6: Run workflow and local audits**

Run:

```powershell
cd launcher
powershell -ExecutionPolicy Bypass -File scripts\audit-installer.ps1
pnpm test
pnpm build
```

Run `git diff --check` from repository root.

Expected: all pass; workflow contains no floating Action references.

- [ ] **Step 7: Commit**

```bash
git add .github/workflows/release-launcher.yml launcher/package.json launcher/pnpm-lock.yaml launcher/README.md launcher/scripts/audit-installer.ps1
git commit -m "ci: add protected signed launcher releases"
```

---

### Task 7: Perform the Protected First-Release Dry Run

**Files:**
- Modify: `launcher/package.json`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/Cargo.lock`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Create: `launcher/docs/release-checklist.md`

**Interfaces:**
- Consumes: protected GitHub Environment, signed release workflow, disposable installation of launcher 0.2.0.
- Produces: first authenticated updater release and recorded evidence that the previous version detects, installs, and relaunches into it.

- [ ] **Step 1: Select the next release version**

Use `0.3.0` for the first updater-enabled release. Set exactly `0.3.0` in package JSON, Cargo TOML, Cargo lock root package, and Tauri JSON. Update the existing installer audit expected version to `0.3.0`.

GitHub's `releases/latest` endpoint excludes drafts and prereleases, so this controlled test must use a published release. Do not distribute launcher `0.2.0` to players before the owner has completed this test and recorded the result.

- [ ] **Step 2: Run the complete local gate**

Run:

```powershell
cd launcher
pnpm install --frozen-lockfile
pnpm test
pnpm build
powershell -ExecutionPolicy Bypass -File scripts\verify-updater-config.ps1
powershell -ExecutionPolicy Bypass -File scripts\validate-release-input.ps1 -Tag v0.3.0
powershell -ExecutionPolicy Bypass -File scripts\audit-installer.ps1
cd src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
Get-ChildItem tests -Filter *.rs | ForEach-Object { cargo test --test $_.BaseName -- --nocapture; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } }
```

Expected: all pass.

- [ ] **Step 3: Commit and push the release candidate source**

```bash
git add launcher
git commit -m "build: prepare launcher updater 0.3.0"
git push
```

Do not dispatch the production release from an unmerged feature commit. Merge the reviewed pull request to `main`, then dispatch from the exact `main` commit.

- [ ] **Step 4: Dispatch and approve the protected workflow**

Run from a clean checkout of merged `main`:

```powershell
gh workflow run release-launcher.yml --repo gameforgecollective/kingdoms-of-veloria -f release_tag=v0.3.0 --ref main
gh run list --repo gameforgecollective/kingdoms-of-veloria --workflow release-launcher.yml --limit 1
```

Approve the pending `launcher-production` Environment deployment in GitHub. Never paste either secret into workflow inputs, logs, or chat.

- [ ] **Step 5: Validate published release assets**

After the workflow passes:

```powershell
New-Item -ItemType Directory -Force .release-check | Out-Null
gh release download v0.3.0 --repo gameforgecollective/kingdoms-of-veloria --dir .release-check
launcher/scripts/validate-latest-json.ps1 -Path .release-check/latest.json -Tag v0.3.0 -Repository gameforgecollective/kingdoms-of-veloria
Get-ChildItem .release-check -File | Get-FileHash -Algorithm SHA256
```

Confirm installer, updater archive, `.sig`, and `latest.json` exist. Confirm no private key, password, Bethesda file, Electron package, or VPS artifact exists.

- [ ] **Step 6: Perform disposable update behavior test**

Install launcher 0.2.0 into a disposable test-user installation. Keep the primary working launcher installation untouched. Start 0.2.0 and record:

1. all controls lock during update checking;
2. v0.3.0 is detected from the exact GitHub endpoint;
3. download progress is monotonic;
4. signature verification succeeds;
5. passive install completes;
6. launcher relaunches as 0.3.0;
7. account and Play remain governed by their independent readiness gates.

Record pass/fail, release URL, workflow run URL, artifact SHA-256, source commit, old version, and new version in `launcher/docs/release-checklist.md`. Do not record local usernames, paths, tokens, or secret values.

- [ ] **Step 7: Commit dry-run evidence**

```bash
git add launcher/docs/release-checklist.md
git commit -m "test: record signed updater dry run"
git push
```

Batch 1 is complete only when this evidence is real. A local build without the protected release and disposable update test is not completion.

## Completion Gate

Batch 1 may be called production-update-ready only when:

1. all frontend, Rust, PowerShell, build, and audit gates pass;
2. the real updater public key is embedded and its private half is protected;
3. the manually approved GitHub workflow publishes a validated signed v0.3.0 release;
4. launcher 0.2.0 detects, verifies, installs, and relaunches into 0.3.0 from a disposable installation;
5. no bypass or secret leakage is present; and
6. the readiness label reports `Client Not Ready` until signed SKSE and SkyMP requirements pass.

Live launcher account login remains blocked until Batch 2 deploys `/auth/launcher/login` and `/auth/launcher/refresh` to the Fastify VPS backend.
