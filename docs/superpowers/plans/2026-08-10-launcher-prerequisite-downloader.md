# Launcher Prerequisite Downloader and Reliable Scanning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Local Staff Test launcher independent read-only prerequisite scanning, accurate terminal progress, controlled official-install actions, and signed installation of the Veloria-compatible SkyMP client without resetting valid results.

**Architecture:** Split third-party prerequisite inspection from signed Veloria asset verification. Rust owns all filesystem inspection, trusted download policy, staging, atomic promotion, and controlled external-install actions; TypeScript renders immutable last-completed results plus a separate active-operation state. The existing ephemeral local capsule and loopback artifact server remain the trust boundary for staff packages.

**Tech Stack:** Tauri 2, Rust 1.77.2+, TypeScript 5.7, Vitest 3, Python 3 capsule tooling, Ed25519 manifests, reqwest/rustls, PowerShell packaging, SkyMP pinned at commit `d85f18d808f877401c4e20484d2c2f6f73cf9caa`.

## Global Constraints

- Target 1 supports direct and Vortex-deployed Steam Skyrim runtime `1.6.1170`; Mod Organizer 2 remains unsupported.
- Required SKSE version is `2.2.6`; required Skyrim Platform package is `2.9.0` Anniversary Edition.
- Never host, copy, repair, or redistribute Bethesda game files.
- Never automate Nexus authentication or bypass Nexus/Vortex download rules.
- Scanning is read-only and must not alter content, timestamps, or directory entries.
- Repair or installation occurs only after an explicit user action.
- All managed downloads are bounded, signed, hash/size verified, staged, and atomically promoted.
- Retain the previous valid file and last completed UI result on every failure.
- Never expose raw paths, URLs, signatures, credentials, account identifiers, or server response bodies in UI or logs.
- Do not modify `launcher/public/manifest-v2.json` or `launcher/public/manifest-v2.sig`.
- Use exact Node `22.23.2` and pnpm `11.9.0` for project gates.

## File Structure

- `launcher/src-tauri/src/prerequisites.rs` — independent component discovery and versions.
- `launcher/src-tauri/src/prerequisite_actions.rs` — closed component/action catalog and Windows official-install launching.
- `launcher/src-tauri/src/commands.rs` — narrow scan, verification, action, and package-install commands.
- `launcher/src-tauri/src/repair.rs` — reuse bounded transfer and atomic single-file promotion.
- `launcher/src-tauri/src/package_install.rs` — validate a signed multi-file package inventory and atomically promote the SkyMP pair.
- `launcher/src/types.ts` — closed wire contracts for gates, actions, operations, and terminal progress.
- `launcher/src/launcher-state.ts` — immutable completed-result retention and operation reducer.
- `launcher/src/local-view-model.ts` — expanded readiness rows and action availability.
- `launcher/src/main.ts` — command wiring and approved UI actions only.
- `launcher/scripts/build_skymp_client.py` — pinned-source checkout/build/output validation for the GPL client.
- `launcher/scripts/local_test_capsule.py` — include approved SkyMP client files and source notice in the signed local release.
- `ops/staff-alpha/local_artifact_server.py` — continue serving only the capsule directory.
- `launcher/docs/open-source-notices/SkyMP.md` — exact source commit, license, and corresponding-source link.

---

### Task 1: Split and strengthen prerequisite inspection

**Files:**
- Modify: `launcher/src-tauri/src/prerequisites.rs`
- Modify: `launcher/src-tauri/tests/prerequisite_contract.rs`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src/local-view-model.test.ts`

**Interfaces:**
- Produces Rust `PrerequisiteGate { component_id, state, observed_version, expected_version, summary, remediation, action }`.
- Produces component IDs `skyrim-runtime`, `skse`, `address-library`, `sse-engine-fixes`, `skyrim-platform`, `skymp-client`, `skymp-settings`, and `open-cities-order`.
- Produces TypeScript `PrerequisiteAction = "none" | "install-skyrim" | "open-official-page" | "install-signed-package" | "scan-again"`.
- Gate states serialize as snake case: `ready`, `missing`, `incompatible`, `order_invalid`, `unsupported_manager`, `download_available`, `manual_install_required`, and `failed`; action values serialize as kebab case.

- [ ] **Step 1: Add RED Rust component tests**

Add fixtures that independently omit each required file and assert only its component becomes `Missing`. Use synthetic files and an injected metadata reader; record directory entries, lengths, hashes, and last-write timestamps before and after inspection and assert equality.

```rust
assert_eq!(summary.gate("skse").state, GateState::Missing);
assert_eq!(summary.gate("skyrim-platform").state, GateState::Ready);
assert_eq!(snapshot_after, snapshot_before);
```

- [ ] **Step 2: Run the focused Rust RED gate**

Run from `launcher/src-tauri`:

```powershell
cargo test --test prerequisite_contract --all-features
```

Expected: failures because the current implementation returns only the combined `skse-skymp` gate.

- [ ] **Step 3: Implement independent Rust gates**

Keep `safe_file` and path containment. Add explicit constants for the approved file evidence. Treat executable versions as exact and non-executable prerequisites as presence plus manifest-owned compatibility state; do not infer a version from filenames.

```rust
pub enum PrerequisiteAction {
    None,
    InstallSkyrim,
    OpenOfficialPage,
    InstallSignedPackage,
    ScanAgain,
}
```

Detect Skyrim Platform using its deployed `Data/Platform` runtime files rather than treating `skymp5-client.js` as proof of the platform itself. Keep Open Cities load-order parsing bounded by the existing byte, line, and line-length limits.

- [ ] **Step 4: Add RED then GREEN TypeScript projection tests**

Assert eight independent gate rows, exact state/tone mapping, exact safe actions, and no reintroduction of `SKSE + SkyMP`.

```powershell
pnpm.cmd exec vitest run src/local-view-model.test.ts
```

- [ ] **Step 5: Run focused GREEN gates and build**

```powershell
cargo test --test prerequisite_contract --all-features
pnpm.cmd exec vitest run src/local-view-model.test.ts
pnpm.cmd run build
```

- [ ] **Step 6: Commit Task 1**

```powershell
git add launcher/src-tauri/src/prerequisites.rs launcher/src-tauri/tests/prerequisite_contract.rs launcher/src/types.ts launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts
git commit -m "feat: split launcher prerequisite checks"
```

### Task 2: Add offline manual scanning with real progress

**Files:**
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Create: `launcher/src-tauri/tests/prerequisite_scan_command.rs`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`

**Interfaces:**
- Produces Tauri command `scan_prerequisites(installation_id: String, progress: Channel<ProgressEvent>) -> Result<PrerequisiteSummary, CommandError>`.
- Scan progress uses `ProgressStage::Scanning`, `completed` from `0..=8`, `total = 8`, followed by terminal `Complete`.

- [ ] **Step 1: Write RED command tests**

Prove the command runs with no backend/artifact service, emits monotonic events ending at `8/8`, detects a file installed between two scans, and performs no writes.

- [ ] **Step 2: Run RED**

```powershell
cargo test --test prerequisite_scan_command --all-features
```

Expected: missing command and progress behavior.

- [ ] **Step 3: Implement incremental inspection**

Change the scanner to evaluate a fixed ordered list and call an injected progress sink after every gate. The Tauri command stores the completed summary only after all eight gates finish. It must not call `load_manifest_payload`, `check_local_stack`, or any repair function.

- [ ] **Step 4: Wire `Scan Installed Files`**

The TypeScript bridge invokes only `scan_prerequisites`. Selecting Skyrim triggers this scan once, while the button permits repeated scans. Keep the prior completed summary rendered until the replacement resolves.

- [ ] **Step 5: Run GREEN and UI tests**

```powershell
cargo test --test prerequisite_scan_command --all-features
pnpm.cmd exec vitest run src/main.test.ts src/local-view-model.test.ts
```

- [ ] **Step 6: Commit Task 2**

```powershell
git add launcher/src-tauri/src/commands.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/prerequisite_scan_command.rs launcher/src/main.ts launcher/src/main.test.ts
git commit -m "feat: add offline prerequisite rescanning"
```

### Task 3: Make operation progress terminal and preserve completed results

**Files:**
- Create: `launcher/src/launcher-state.ts`
- Create: `launcher/src/launcher-state.test.ts`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src-tauri/src/commands.rs`
- Create: `launcher/src-tauri/tests/verification_progress_contract.rs`

**Interfaces:**
- Produces `OperationState = idle | active | failed | complete` with an `operation` discriminator.
- Adds stages `preparing`, `scanning`, `hashing`, `downloading`, `staging`, `promoting`, `complete`, `failed`, `cancelled`.
- Produces reducer `reduceLauncherState(state, event): LauncherState` that never clears completed prerequisite or integrity results on `operation_started`.

- [ ] **Step 1: Write RED reducer tests**

```ts
const next = reduceLauncherState(previousVerifiedState, { type: "operation_failed", operation: "verify", code: "manifest_rejected" });
expect(next.lastCompletedVerification).toEqual(previousVerifiedState.lastCompletedVerification);
expect(next.operation).toMatchObject({ kind: "failed", code: "manifest_rejected" });
```

Also prove stale sequence events are ignored and every started operation reaches a terminal state.

- [ ] **Step 2: Write RED Rust progress tests**

Use an unavailable loopback manifest service and an invalid signature service. Assert the native command emits `Preparing` followed by `Failed`, never `Scanning 0%`, and returns only the stable safe code.

- [ ] **Step 3: Run RED**

```powershell
pnpm.cmd exec vitest run src/launcher-state.test.ts
cargo test --test verification_progress_contract --all-features
```

- [ ] **Step 4: Implement state reducer and terminal native progress**

Move manifest retrieval before any file-scanning stage. Emit `Preparing` while fetching, `Hashing 0/N` only after signature verification, and `Failed` from a single error boundary before returning the safe error.

- [ ] **Step 5: Run GREEN gates**

```powershell
pnpm.cmd exec vitest run src/launcher-state.test.ts src/main.test.ts src/local-view-model.test.ts
cargo test --test verification_progress_contract --all-features
pnpm.cmd run build
```

- [ ] **Step 6: Commit Task 3**

```powershell
git add launcher/src/launcher-state.ts launcher/src/launcher-state.test.ts launcher/src/types.ts launcher/src/main.ts launcher/src/local-view-model.ts launcher/src-tauri/src/commands.rs launcher/src-tauri/tests/verification_progress_contract.rs
git commit -m "fix: preserve launcher results across failed scans"
```

### Task 4: Add controlled official-install actions

**Files:**
- Create: `launcher/src-tauri/src/prerequisite_actions.rs`
- Create: `launcher/src-tauri/tests/prerequisite_actions_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/Cargo.lock`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`

**Interfaces:**
- Produces command `open_prerequisite_action(component_id: String) -> Result<(), CommandError>`.
- The frontend never supplies a URL, executable, arguments, or filesystem path.
- Native catalog maps component IDs to exact approved official destinations and rejects unknown IDs.

- [ ] **Step 1: Add RED catalog and injection tests**

Assert `skyrim-runtime` maps to the official Steam app `489830`; SKSE maps to `https://skse.silverlock.org/`; Nexus components map to their reviewed Nexus pages; foreign IDs, embedded credentials, fragments, unexpected query strings, and caller-provided URLs are impossible or rejected.

- [ ] **Step 2: Run RED**

```powershell
cargo test --test prerequisite_actions_contract --all-features
```

- [ ] **Step 3: Implement a closed native catalog**

Use a narrow Windows URL-launch adapter behind a test trait. Add only the Windows API feature required for direct `ShellExecuteW`; never invoke `cmd.exe`, PowerShell, or a caller-selected program. Map any OS failure to `official_install_unavailable`.

- [ ] **Step 4: Wire action buttons and tests**

Each component row sends only its `componentId`. After returning from an official installer, the UI displays `Scan Again`; it does not mark the component ready automatically.

- [ ] **Step 5: Run GREEN**

```powershell
cargo test --test prerequisite_actions_contract --all-features
pnpm.cmd exec vitest run src/main.test.ts
cargo clippy --all-targets --all-features -- -D warnings
```

- [ ] **Step 6: Commit Task 4**

```powershell
git add launcher/src-tauri/src/prerequisite_actions.rs launcher/src-tauri/tests/prerequisite_actions_contract.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/Cargo.toml launcher/src-tauri/Cargo.lock launcher/src/types.ts launcher/src/main.ts launcher/src/main.test.ts
git commit -m "feat: add controlled prerequisite install actions"
```

### Task 5: Install a signed SkyMP package atomically

**Files:**
- Create: `launcher/src-tauri/src/package_install.rs`
- Create: `launcher/src-tauri/tests/package_install_contract.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/manifest.rs`
- Modify: `launcher/src-tauri/src/repair.rs`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Produces command `install_signed_prerequisite(installation_id: String, component_id: String, progress: Channel<ProgressEvent>) -> Result<PrerequisiteSummary, CommandError>`.
- Only `skymp-client` is eligible in Target 1.
- Required signed package paths are exactly `Data/Platform/Plugins/skymp5-client.js`, `Data/Platform/Plugins/skymp5-client-settings.txt`, and `Data/Veloria/Licenses/SkyMP.txt`.

- [ ] **Step 1: Write RED package tests**

Cover valid install, interrupted stream, foreign redirect, oversized payload, digest/size mismatch, duplicate archive entry, absolute path, `..` traversal, symlink/reparse entry, unexpected file, promotion failure, and rollback to the prior valid pair.

- [ ] **Step 2: Run RED**

```powershell
cargo test --test package_install_contract --all-features
```

- [ ] **Step 3: Extend the signed manifest contract**

Represent a prerequisite bundle using a closed manifest entry with `redistribution = "gpl-3.0"`, `source_revision`, `source_url`, exact output file records, and one allow-listed download URL. Reject the entry unless every field and path is present and canonical.

- [ ] **Step 4: Implement staging and atomic promotion**

Download into an installation-adjacent Veloria staging directory, enforce the signed byte ceiling, validate the complete inventory, flush files, then promote the three approved destinations. If any promotion fails, restore the captured previous versions before returning failure. Remove staging in all outcomes.

- [ ] **Step 5: Run GREEN and regression**

```powershell
cargo test --test package_install_contract --test repair_contract --test manifest_contract --all-features
cargo clippy --all-targets --all-features -- -D warnings
```

- [ ] **Step 6: Commit Task 5**

```powershell
git add launcher/src-tauri/src/package_install.rs launcher/src-tauri/tests/package_install_contract.rs launcher/src-tauri/src/commands.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/src/manifest.rs launcher/src-tauri/src/repair.rs launcher/src/types.ts
git commit -m "feat: install signed SkyMP client packages"
```

### Task 6: Build and disclose the pinned SkyMP client package

**Files:**
- Create: `launcher/scripts/build_skymp_client.py`
- Create: `launcher/tests/test_build_skymp_client.py`
- Create: `launcher/docs/open-source-notices/SkyMP.md`
- Modify: `launcher/scripts/local_test_capsule.py`
- Modify: `launcher/tests/test_local_test_capsule.py`
- Modify: `launcher/scripts/New-LocalTestRelease.ps1`
- Modify: `launcher/scripts/Test-LocalLauncherRelease.ps1`

**Interfaces:**
- Input source is exactly `https://github.com/skyrim-multiplayer/skymp.git` at `d85f18d808f877401c4e20484d2c2f6f73cf9caa` with submodules.
- Official Windows build commands are `cmake .. -DBUILD_CLIENT=ON -DSKYRIM_DIR=<selected root>` and `cmake --build . --config Release --target skymp5-client`.
- Validated outputs are `build/dist/client/Data/Platform/Plugins/skymp5-client.js` and `skymp5-client-settings.txt`.

- [ ] **Step 1: Add RED packaging tests**

Use a fake command runner and synthetic output tree. Prove the script checks the remote URL, exact commit, clean source, submodule state, output paths, GPL license presence, deterministic inventory, and fails closed before capsule promotion on any mismatch.

- [ ] **Step 2: Run RED**

```powershell
python -m pytest launcher/tests/test_build_skymp_client.py launcher/tests/test_local_test_capsule.py -q
```

- [ ] **Step 3: Implement pinned build orchestration**

Clone into an ignored temporary directory with `--recurse-submodules`, detach at the exact commit, verify `HEAD`, invoke the reviewed CMake commands without constructing a shell string, and copy only the two validated client outputs plus the notice into the client package staging tree.

- [ ] **Step 4: Publish corresponding-source notice**

The notice must name SkyMP, GPL-3.0, the exact source commit and repository URL, identify whether Veloria applied changes, and link the source location served with the release. Do not claim Bethesda or SkyMP endorsement.

- [ ] **Step 5: Extend capsule generation**

Add the three signed prerequisite files as GPL-redistributable assets without changing the existing Veloria-owned asset classification. The capsule builder must still delete the ephemeral private key and reject any extra files.

- [ ] **Step 6: Run GREEN and release-contract gates**

```powershell
python -m pytest launcher/tests/test_build_skymp_client.py launcher/tests/test_local_test_capsule.py tests/test_local_artifact_server.py -q
```

- [ ] **Step 7: Commit Task 6**

```powershell
git add launcher/scripts/build_skymp_client.py launcher/tests/test_build_skymp_client.py launcher/docs/open-source-notices/SkyMP.md launcher/scripts/local_test_capsule.py launcher/tests/test_local_test_capsule.py launcher/scripts/New-LocalTestRelease.ps1 launcher/scripts/Test-LocalLauncherRelease.ps1
git commit -m "build: package pinned SkyMP client for staff tests"
```

### Task 7: Build the prerequisite assistant interface

**Files:**
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src/local-view-model.test.ts`
- Modify: `launcher/src/styles.css`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Produces visible actions `Install Skyrim`, `Install Prerequisites`, `Scan Installed Files`, `Verify Veloria Files`, and `Repair Veloria Files`.
- Component details expose only label, expected version, safe observed state, remediation, and approved action.

- [ ] **Step 1: Write RED interaction tests**

Prove each button calls only its narrow bridge method, missing components are installed in dependency order, previous results remain during progress, failed progress renders `FAILED — RETRY`, the progress bar is monotonic, and manual rescan detects post-launch installations.

- [ ] **Step 2: Run RED**

```powershell
pnpm.cmd exec vitest run src/main.test.ts src/local-view-model.test.ts
```

- [ ] **Step 3: Implement the assistant**

Preserve the approved wallpaper-first Command Center. Keep details collapsed by default. Render actual progress for scan/hash/download and an indeterminate treatment for manifest preparation. Disable only conflicting actions; offline prerequisite scanning remains enabled.

- [ ] **Step 4: Add accessibility checks**

Test keyboard activation, visible focus, `aria-live` terminal errors, `aria-busy`, progress semantics, 100–200% scaling classes, and reduced-motion behavior.

- [ ] **Step 5: Run GREEN and production build**

```powershell
pnpm.cmd test
pnpm.cmd run build
```

- [ ] **Step 6: Commit Task 7**

```powershell
git add launcher/src/main.ts launcher/src/main.test.ts launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts launcher/src/styles.css launcher/src/types.ts
git commit -m "feat: add launcher prerequisite assistant"
```

### Task 8: End-to-end offline, failure, and installer verification

**Files:**
- Create: `launcher/tests/prerequisite-downloader-vertical-slice.test.ts`
- Create: `launcher/src-tauri/tests/prerequisite_downloader_vertical_slice.rs`
- Modify: `launcher/tests/local-runbook-contract.test.ts`
- Modify: `ops/staff-alpha/README.md`
- Modify: `launcher/README.md`
- Modify: `launcher/scripts/audit-installer.ps1`

**Interfaces:**
- Produces the evidence required to replace the installed Local Staff Test launcher.

- [ ] **Step 1: Add RED end-to-end tests**

Prove: select Skyrim; scan while backend and artifact service are offline; install a signed local SkyMP fixture; rescan to ready; reject a bad manifest without losing prerequisite state; verify Veloria files after starting the artifact service; and ensure ordinary Verify never invokes repair.

- [ ] **Step 2: Run focused vertical slices**

```powershell
pnpm.cmd exec vitest run tests/prerequisite-downloader-vertical-slice.test.ts
cargo test --test prerequisite_downloader_vertical_slice --all-features
```

- [ ] **Step 3: Update the staff runbook**

Document exact UI sequence, Steam/Vortex boundaries, SkyMP source/license disclosure, local artifact-server requirement for Veloria verification, retry behavior, and recovery that preserves existing files. Do not include usernames, paths, credentials, keys, or pairing codes.

- [ ] **Step 4: Run complete launcher gates**

```powershell
pnpm.cmd test
pnpm.cmd run build
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-targets --all-features
python -m pytest launcher/tests tests/test_local_artifact_server.py -q
```

- [ ] **Step 5: Build and audit a fresh Local Staff Test installer**

Run the reviewed release wrapper with a freshly generated ephemeral capsule, then run `Test-LocalLauncherRelease.ps1` and `audit-installer.ps1`. Verify production manifest/signature hashes match the base commit, no private key survives, and the NSIS package contains no Bethesda files, Nexus archives, secrets, or arbitrary third-party assets.

- [ ] **Step 6: Perform local installed-app smoke verification**

Install the new NSIS package over the current test launcher, launch it, confirm the window is responsive, exercise offline manual scanning, verify terminal failure instead of stuck 0%, then start the local artifact service and confirm retry completes. Record only sanitized pass/fail, commit, installer SHA-256, and UTC timestamp.

- [ ] **Step 7: Commit Task 8**

```powershell
git add launcher/tests/prerequisite-downloader-vertical-slice.test.ts launcher/src-tauri/tests/prerequisite_downloader_vertical_slice.rs launcher/tests/local-runbook-contract.test.ts ops/staff-alpha/README.md launcher/README.md launcher/scripts/audit-installer.ps1
git commit -m "test: verify launcher prerequisite download flow"
```

## Final Review Gate

- Confirm every design requirement maps to Tasks 1–8.
- Search the implementation for unfinished placeholder markers, arbitrary URL arguments, secret logging, and shell-string execution.
- Verify all TypeScript/Rust discriminated unions match serialized names exactly.
- Verify no normal scan code path imports or calls repair/package promotion.
- Verify all operation paths emit one terminal state.
- Verify the worktree contains only intended launcher, package, test, and documentation changes.
- Request independent code review before replacing the staff installer or pushing the branch.
