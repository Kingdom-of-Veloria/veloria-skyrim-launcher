# Veloria XAMPP Local Server Controller Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task with strict RED/GREEN evidence.

**Goal:** Make the installed Local Staff Test launcher install and verify its bundled Veloria bridge while offline, start the real local world using the existing XAMPP MariaDB, preserve verified launcher state, and unlock staff login/play only after real readiness checks pass.

**Architecture:** The Tauri process owns the local-world supervisor directly. The local profile reads signed Veloria assets from its installed read-only release bundle, never from the artifact server for first install. XAMPP supplies only MariaDB; Redis, Fastify, the artifact server, and SkyMP remain separately supervised Veloria services. Every transition is probed and fail-closed.

**Tech Stack:** Rust/Tauri 2, TypeScript/Vitest, XAMPP MariaDB 10.4, Node.js 22/Fastify, Redis, SkyMP, PowerShell/NSIS.

## Global constraints

- Preserve all current task-related working-tree changes.
- Use Node `22.23.2` and pnpm `11.9.0` for JavaScript gates.
- Never modify or redistribute third-party Skyrim, SKSE, Skyrim Platform, Open Cities, or XAMPP files.
- Never store passwords, pairing codes, tokens, private keys, or database secrets in launcher state or logs.
- Do not claim readiness from process existence alone; probe the real service.
- Do not create a new manifest trust path. Reuse the embedded Local Staff Test public key and canonical manifest verifier.
- Keep the documented manual XAMPP workflow as the fallback if installed acceptance fails.

## Task 1: Installed signed-release source

**Files:**

- Create: `launcher/src-tauri/src/bundled_release.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Test: `launcher/src-tauri/tests/bundled_release_contract.rs`

1. Write failing tests for resolving `local-release/manifest-v2.json`, `manifest-v2.sig`, and allow-listed asset paths relative to the installed launcher executable.
2. Cover traversal, absolute paths, reparse/symlink escapes, missing files, oversize files, and wrong profile.
3. Implement a read-only `BundledReleaseSource` with fixed size bounds and canonical containment checks.
4. Make Local Staff Test manifest loading use this source; retain the existing production trust path unchanged.
5. Run the focused Rust tests and type/build checks; commit only after GREEN.

## Task 2: Offline atomic bridge installation

**Files:**

- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/repair.rs`
- Test: `launcher/src-tauri/tests/offline_bridge_install.rs`
- Test: `launcher/src-tauri/tests/local_profile_vertical_slice.rs`

1. Write failing tests proving repair succeeds with all server ports unavailable.
2. Verify detached signature and canonical manifest before reading any payload.
3. Accept only the two managed bridge destinations and verify declared size/SHA-256.
4. Stage on the Skyrim destination volume, atomically promote, then re-read and verify both files.
5. Prove tamper, expiry, partial payload, path escape, and injected promotion failure leave the prior installation intact.
6. Persist a successful verification record only after final disk verification.

## Task 3: XAMPP MariaDB adapter and compatibility preflight

**Files:**

- Create: `launcher/src-tauri/src/local_world/xampp.rs`
- Modify: `launcher/src-tauri/src/local_world/mod.rs`
- Modify: `launcher/src-tauri/src/local_world/host.rs`
- Test: `launcher/src-tauri/tests/local_world_xampp.rs`

1. Write failing tests for the fixed `C:\xampp` executable/config contract and sanitized missing/invalid errors.
2. Start `mysqld.exe` directly with the fixed config and working directory; do not invoke a shell or start other XAMPP modules.
3. Probe `127.0.0.1:3306`, server identity/version, transaction support, and row-lock semantics.
4. Create/reuse only `veloria_staff_alpha`, apply the existing ordered migrations, and fail closed on incompatibility.
5. Stop only a MariaDB process proven to be owned by this controller; otherwise leave an already-running compatible XAMPP MariaDB untouched.

## Task 4: In-process local-world supervisor

**Files:**

- Modify: `launcher/src-tauri/src/local_world/host.rs`
- Modify: `launcher/src-tauri/src/local_world/supervisor.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Remove from control path: `launcher/src-tauri/src/bin/local-world-host.rs`
- Test: `launcher/src-tauri/tests/local_world_installed_host.rs`
- Test: `launcher/src-tauri/tests/local_world_supervisor.rs`

1. Write failing tests showing Start/Retry/Stop commands operate without a named pipe or sidecar executable.
2. Store one `Arc<LocalWorldSupervisor>` in Tauri managed state.
3. Start XAMPP MariaDB, Redis, Fastify, artifact server, and SkyMP in dependency order; stop in reverse order.
4. Preserve native state through webview refresh and re-probe real services after a full launcher restart.
5. Return stable per-component public codes and sanitized remediation.

## Task 5: Persistent selected-installation and plugin verification

**Files:**

- Create: `launcher/src-tauri/src/local_state.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Test: `launcher/src-tauri/tests/local_state.rs`
- Test: `launcher/src/main.test.ts`

1. Write failing restart tests for selected Skyrim root and verified prerequisite/bridge state.
2. Store only canonical root, allow-listed file fingerprints, profile/release version, and verification time in a current-user-only record.
3. Restore valid state on startup; invalidate it when a relevant file, profile, or expiry changes.
4. Restore staff session display from Windows Credential Manager without persisting the password; show account name and Sign Out.

## Task 6: UI controller and actionable failures

**Files:**

- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/styles.css`
- Test: `launcher/src/main.test.ts`
- Test: `launcher/src/local-world-ui.test.ts`

1. Write failing UI tests for XAMPP MariaDB plus the four Veloria services, Start All, Retry Failed, and Stop All.
2. Render absolute native state only; never reset verified plugins on refresh.
3. Keep scrolling, tabs, keyboard focus, sign-in controls, and expanded remediation usable at the supported window sizes.
4. Show bridge install/verify independently from local-world startup.

## Task 7: Packaging cleanup and installed acceptance

**Files:**

- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/scripts/New-LocalTestRelease.ps1`
- Modify: `launcher/scripts/Test-LocalLauncherRelease.ps1`
- Modify: `launcher/scripts/audit-installer.ps1`
- Test: `launcher/tests/test_local_test_capsule.py`
- Test: `launcher/tests/test_local_release.py`

1. Write failing packaging tests requiring the signed local release bundle and forbidding the obsolete control sidecar dependency.
2. Package the exact signed manifest/signature/files and necessary Veloria runtimes; keep production trust blobs byte-identical.
3. Run launcher UI, Rust, Python, audit, backend, and bridge regression gates.
4. Build a fresh installer and verify its evidence hash, no retained private key, and no unmanaged third-party payload.
5. Install and execute the final acceptance sequence: offline bridge install, Start All readiness, `StaffAlice`/`StaffBob` login, restart persistence, and gated SKSE launch.
6. If any installed acceptance step fails, stop and document the exact failure plus the manual XAMPP fallback; do not label the launcher ready.

