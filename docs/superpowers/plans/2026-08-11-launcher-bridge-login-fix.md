# Launcher Bridge Installation and Local Login Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Local Staff Test launcher 0.0.32 with one reliable Veloria install/verify action, accurate managed-file status, space-free staff usernames, and a clear database-offline login error.

**Architecture:** Keep the existing Rust verification and repair security boundaries. The TypeScript controller composes them into one high-level action: verify first, repair only the signed repair-eligible result, then retain the fresh report. A read-only presence bit from the prerequisite inspector improves pre-verification copy without claiming integrity. Local account naming changes remain restricted to the fixed staff-alpha canary IDs and provisioner.

**Tech Stack:** Tauri 2, Rust, TypeScript, Vitest, Fastify, MariaDB/mysql2, PowerShell, Python/pytest, NSIS.

## Global Constraints

- Target version is exactly `0.0.32`.
- The only Target 1 synthetic login names are `StaffAlice` and `StaffBob`.
- The combined action may write only signed, allow-listed, repair-eligible Veloria-owned manifest assets.
- Skyrim, SKSE, SkyMP, Skyrim Platform, Open Cities, and Nexus-managed files remain read-only to the managed-file action.
- Invalid credentials remain indistinguishable; only confirmed service unavailability gets the database-offline message.
- No password, token, database credential, private signing key, raw local path, or internal exception may enter launcher copy, logs, tests, or build evidence.
- Production trust files and signed production artifacts must remain byte-identical.

---

## File Structure

- `launcher/src/main.ts`: compose verify and conditional repair into one UI operation.
- `launcher/src/plugin-page-model.ts`: expose one managed-file action and accurate labels.
- `launcher/src/local-view-model.ts`: render installed-but-unverified status from read-only presence.
- `launcher/src/types.ts`: carry the `managedFilesPresent` prerequisite summary field.
- `launcher/src/main.test.ts`, `launcher/src/plugin-page-model.test.ts`, `launcher/src/local-view-model.test.ts`: UI/controller regression coverage.
- `launcher/src-tauri/src/prerequisites.rs`: read-only fixed-path presence check.
- `launcher/src-tauri/tests/prerequisite_scan_command.rs`: native presence serialization/scan coverage.
- `launcher/src-tauri/src/auth.rs`: distinguish HTTP 503 from unauthorized credentials.
- `launcher/src-tauri/src/commands.rs`: map service unavailability to sanitized launcher copy.
- `launcher/src-tauri/tests/launcher_auth_contract.rs`: Rust authentication error mapping coverage.
- `ops/staff-alpha/sql/local-canary.sql`: fixed-ID local canary rename/update.
- `backend/src/operations/local-staff-provisioning.ts`: exact new account-name allow-list.
- `backend/tests/integration/local-staff-provisioning.test.ts`: provisioning and authentication coverage.
- `ops/staff-alpha/Set-LocalStaffCredentials.ps1`, `ops/staff-alpha/README.md`: secure prompts and operator instructions.
- Launcher version/release files listed in Task 4: exact 0.0.32 packaging contract.

---

### Task 1: Combined Managed-File Install and Verification

**Files:**
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/plugin-page-model.test.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/plugin-page-model.ts`

**Interfaces:**
- Consumes: existing `LauncherBridge.verifyInstallation(...)` and `LauncherBridge.repairInstallation(...)`.
- Produces: one `installOrVerifyManagedFiles(): void` controller path and `{ kind: "install-or-verify-managed", label: "Install / Verify Veloria Files" }` page action.

- [ ] **Step 1: Write controller tests that prove the combined action**

Add tests whose fake bridge returns (a) an all-valid verification and (b) a repairable verification followed by an all-valid repair. Assert that the first case calls verify once and repair zero times; the second calls verify once, repair once with the returned verification ID, and ends with verified UI copy.

```ts
expect(verifyInstallation).toHaveBeenCalledTimes(1);
expect(repairInstallation).not.toHaveBeenCalled();

expect(repairInstallation).toHaveBeenCalledWith(
  defaultInstallation.installationId,
  "verification-needs-repair",
  expect.any(Function),
);
expect(root.textContent).toContain("all managed files are valid");
```

- [ ] **Step 2: Write the page-model test for one reviewed action**

Assert the `veloria-bridge` row always exposes `install-or-verify-managed` with label `Install / Verify Veloria Files`, regardless of whether a prior report is repairable.

- [ ] **Step 3: Run RED tests**

Run:

```powershell
& .\.staff-alpha\pnpm-11.9.cmd --dir launcher exec vitest run src/main.test.ts src/plugin-page-model.test.ts -t "install or verify|managed bridge action"
```

Expected: FAIL because the new action kind/controller path does not exist and the current model alternates between verify and repair.

- [ ] **Step 4: Implement the minimal combined controller**

Rename the UI operation to a single controller that calls verification, checks the returned report directly for repair-eligible invalid components, and conditionally invokes repair. Do not infer repairability from stale rendered state.

```ts
const initial = await bridge.verifyInstallation(installationId, acceptProgress);
const repairable = initial.report.components.some(
  (component) => component.status !== "valid" && component.repair_eligible,
);
const verification = repairable
  ? await bridge.repairInstallation(installationId, initial.verificationId, acceptProgress)
  : initial;
```

Store only the final verification in the reducer/view state, refresh the stack and launch gate, and retain fail-closed errors from either native call. Route both the plugin-row button and readiness button to this controller. Remove the separately rendered repair button.

- [ ] **Step 5: Run GREEN tests and full UI gate**

Run the focused command from Step 3, then:

```powershell
& .\.staff-alpha\pnpm-11.9.cmd --dir launcher test
& .\.staff-alpha\pnpm-11.9.cmd --dir launcher build
```

Expected: all UI tests and the production TypeScript/Vite build pass.

- [ ] **Step 6: Commit Task 1**

```powershell
git add launcher/src/main.ts launcher/src/main.test.ts launcher/src/plugin-page-model.ts launcher/src/plugin-page-model.test.ts
git commit -m "fix: combine Veloria install and verification"
```

---

### Task 2: Installed-but-Unverified Managed-File Status

**Files:**
- Modify: `launcher/src-tauri/src/prerequisites.rs`
- Modify: `launcher/src-tauri/tests/prerequisite_scan_command.rs`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src/local-view-model.test.ts`

**Interfaces:**
- Produces: serialized `PrerequisiteSummary.managedFilesPresent: boolean`.
- Consumes: fixed read-only paths `Data/Platform/Plugins/VeloriaBridge.js` and `Data/Platform/Plugins/VeloriaBridge-settings.txt`.

- [ ] **Step 1: Write Rust RED tests for presence-only inspection**

Create both fixed files under the temporary game root and assert `managed_files_present()` is true. Remove one file and assert false. Prove the scan leaves file hashes and modification times unchanged.

- [ ] **Step 2: Write TypeScript RED tests for status copy**

Add `managedFilesPresent` to fixtures and assert:

```ts
expect(bridgeGate.summary).toBe("Installed — verification required.");
expect(bridgeGate.statusText).toBe("VERIFY");
```

When false, retain `Veloria files require installation or verification.` and `LOCKED`.

- [ ] **Step 3: Run RED tests**

Run:

```powershell
& .\.staff-alpha\pnpm-11.9.cmd --dir launcher exec vitest run src/local-view-model.test.ts
Push-Location launcher\src-tauri
cargo test --features local-staff-test --test prerequisite_scan_command
Pop-Location
```

Expected: FAIL because the summary has no managed-file presence field and the gate cannot distinguish states.

- [ ] **Step 4: Implement read-only presence and UI projection**

Extend the native summary with a boolean computed only with `Path::is_file()`. Do not hash, open for write, create directories, or use manifest authority in this scan. Extend the TypeScript type and use it only for explanatory copy; it must not satisfy `integrityValid`, `clientReady`, or the launch gate.

- [ ] **Step 5: Run GREEN and regression gates**

Run both commands from Step 3 plus the full launcher UI suite and Rust `local-staff-test` suite.

- [ ] **Step 6: Commit Task 2**

```powershell
git add launcher/src-tauri/src/prerequisites.rs launcher/src-tauri/tests/prerequisite_scan_command.rs launcher/src/types.ts launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts
git commit -m "fix: show installed Veloria files before verification"
```

---

### Task 3: Space-Free Staff Login and Offline-Service Error

**Files:**
- Modify: `ops/staff-alpha/sql/local-canary.sql`
- Modify: `backend/src/operations/local-staff-provisioning.ts`
- Modify: `backend/tests/integration/local-staff-provisioning.test.ts`
- Modify: `ops/staff-alpha/Set-LocalStaffCredentials.ps1`
- Modify: `ops/staff-alpha/README.md`
- Modify: `launcher/src-tauri/src/auth.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/tests/launcher_auth_contract.rs`

**Interfaces:**
- Produces: exact local identities `StaffAlice` and `StaffBob`.
- Produces: `AuthErrorCode::ServiceUnavailable` for HTTP 503 and safe command message `Local account database is offline. Start the local server stack and try again.`

- [ ] **Step 1: Write backend provisioning RED tests**

Change integration expectations to the space-free names. Add a migration/reseed assertion that rerunning `local-canary.sql` updates the two fixed account IDs from legacy spaced names to the new display and normalized names without changing IDs, balances, or inventory ownership.

- [ ] **Step 2: Write Rust auth RED tests**

Have the test server return 401 and 503. Assert 401 remains `Unauthorized`/generic credential copy and 503 becomes `ServiceUnavailable`/the sanitized local database-offline copy. Assert neither response body nor an injected internal database message appears in the public error.

- [ ] **Step 3: Run RED tests**

Run:

```powershell
& .\.staff-alpha\pnpm-11.9.cmd --dir backend exec vitest run tests/integration/local-staff-provisioning.test.ts --no-file-parallelism --maxWorkers=1 --testTimeout=15000
Push-Location launcher\src-tauri
cargo test --features local-staff-test --test launcher_auth_contract
Pop-Location
```

Expected: FAIL on legacy spaced identities and undifferentiated request failure.

- [ ] **Step 4: Implement the local identity migration**

Update canary insert values to `StaffAlice`/`staffalice` and `StaffBob`/`staffbob`. Its fixed-ID duplicate clause must update only `character_name_display`, `character_name_normalized`, and `updated_at` for these two rows. Update the provisioner exact tuple/type, secure prompts, and runbook copy. Keep the sentinel, database URL, local database name, secure input, and transaction checks unchanged.

- [ ] **Step 5: Implement safe 503 mapping**

In `AuthClient::post_credentials`, map exactly HTTP 503 to `AuthErrorCode::ServiceUnavailable`. Keep 401 and 403 behavior unchanged. Map only that code to the approved local database-offline message in commands; retain generic copy for malformed responses, network failures, and invalid origins.

- [ ] **Step 6: Run GREEN and account regression gates**

Run both focused commands from Step 3, then the full `backend/tests/launcher-auth.test.ts` and local staff provisioning gate. Verify the live service returns 503 while MariaDB is down and that no credential is printed.

- [ ] **Step 7: Commit Task 3**

```powershell
git add ops/staff-alpha/sql/local-canary.sql backend/src/operations/local-staff-provisioning.ts backend/tests/integration/local-staff-provisioning.test.ts ops/staff-alpha/Set-LocalStaffCredentials.ps1 ops/staff-alpha/README.md launcher/src-tauri/src/auth.rs launcher/src-tauri/src/commands.rs launcher/src-tauri/tests/launcher_auth_contract.rs
git commit -m "fix: align local staff login identities"
```

---

### Task 4: Version 0.0.32 Release Contract

**Files:**
- Modify: `launcher/package.json`
- Modify: `launcher/pnpm-lock.yaml` if it contains the workspace package version
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/Cargo.lock`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/scripts/audit-installer.ps1`
- Modify: `launcher/scripts/local_test_capsule.py`
- Modify: `launcher/scripts/New-LocalTestRelease.ps1`
- Modify: `launcher/tests/test_local_test_capsule.py`

**Interfaces:**
- Produces: exact installer name `Kingdoms of Veloria Launcher_0.0.32_x64-setup.exe` and manifest `minimum_launcher_version: "0.0.32"`.

- [ ] **Step 1: Change release tests to require 0.0.32 and run RED**

Update only test expectations first, including the mixed-old-installer fixture that proves evidence selects the exact 0.0.32 file. Run:

```powershell
& 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe' -m pytest launcher/tests/test_local_test_capsule.py -q --basetemp .staff-alpha\pytest-0032-red
```

Expected: FAIL on 0.0.31 source values and installer selection.

- [ ] **Step 2: Update all production version sources**

Set the package, Cargo, Tauri, capsule minimum, audit requirement, release output selection, and lockfile package version to exactly 0.0.32. Do not change the product identifier, production updater public key, or production manifest/signature.

- [ ] **Step 3: Run GREEN release-contract tests**

Run the Python command with a fresh ignored basetemp and run `launcher/scripts/audit-installer.ps1` against the source tree. Expected: all capsule tests pass and audit prints `VELORIA_INSTALLER_AUDIT_OK`.

- [ ] **Step 4: Commit Task 4**

```powershell
git add launcher/package.json launcher/pnpm-lock.yaml launcher/src-tauri/Cargo.toml launcher/src-tauri/Cargo.lock launcher/src-tauri/tauri.conf.json launcher/scripts/audit-installer.ps1 launcher/scripts/local_test_capsule.py launcher/scripts/New-LocalTestRelease.ps1 launcher/tests/test_local_test_capsule.py
git commit -m "chore: prepare local launcher 0.0.32"
```

---

### Task 5: Full Verification and Installer Build

**Files:**
- Create ignored evidence only under: `.staff-alpha/local-release`, `.staff-alpha/local-client-package`, `.staff-alpha/local-skymp-package`
- Modify tracked files only if a new test-first defect is found.

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: verified local installer and sanitized build evidence.

- [ ] **Step 1: Run complete source gates**

Run Node 22.23.2/pnpm 11.9.0 UI tests/build, focused backend launcher-auth/provisioning tests, full Rust `local-staff-test` tests, Python capsule tests, and installer audit. Any failure requires a new focused RED test before a production fix.

- [ ] **Step 2: Rehearse the fixed local database contract**

Start the isolated staff-alpha MariaDB service, reapply migrations and `local-canary.sql`, then run `Set-LocalStaffCredentials.ps1` interactively. Confirm `StaffAlice` and `StaffBob` authenticate through the loopback launcher route. Do not record or display passwords.

- [ ] **Step 3: Archive current generated outputs recoverably**

Resolve and verify only the exact ignored current output directories and any existing 0.0.32 installer. Move them to timestamped ignored `.archive-*` paths. Do not delete historical archives or use broad recursive targets.

- [ ] **Step 4: Build one fresh local release**

Invoke `New-LocalTestRelease.ps1` with pinned Node 22.23.2, pnpm 11.9.0, bundled Python, approved Visual Studio CMake, the task-local Yarn Classic shim, and the selected Skyrim root. Allow the native SkyMP build to complete within the established bounded release window.

- [ ] **Step 5: Verify final artifacts**

Assert:

- installer name is exactly `Kingdoms of Veloria Launcher_0.0.32_x64-setup.exe`;
- installer SHA-256 equals `build-evidence.json`;
- `privateKeyRetained` is false;
- no `*.pem` or private key exists in current release outputs;
- `productionManifestUnchanged` is true;
- production manifest/signature blob hashes equal the task base;
- no build child process remains;
- tracked worktree is clean after the final commit.

- [ ] **Step 6: Install and smoke-test locally**

Install 0.0.32. Confirm the Plugins page shows the combined action, valid existing bridge files become verified without download, a removed disposable Veloria test file is atomically restored, third-party files remain unchanged, database-offline login copy is actionable, and `StaffAlice`/`StaffBob` work after secure provisioning.

- [ ] **Step 7: Commit any final tracked report updates**

Stage only task-related tracked files, run `git diff --cached --check`, and commit with:

```powershell
git commit -m "fix: ship launcher bridge and login recovery"
```

Do not push, merge, publish, deploy, or contact production without a separate explicit instruction.
