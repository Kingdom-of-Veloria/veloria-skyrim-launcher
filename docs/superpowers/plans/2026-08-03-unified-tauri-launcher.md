# Unified Tauri Launcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver one Windows Tauri launcher that securely remembers a player for up to 30 days, verifies and repairs signed Veloria assets, obtains a one-time game ticket, and starts the verified SkyMP client through root-level SKSE.

**Architecture:** The frontend receives opaque IDs and safe status objects only. Rust owns HTTPS, credential storage, manifest trust, canonical paths, ticket handling, temporary handoff files, and process creation. The existing Electron build is reference-only and is never executed or bundled.

**Tech Stack:** Tauri 2, Rust 1.77+, TypeScript/Vite, `reqwest` with rustls, `windows-sys` Credential Manager bindings, Ed25519 Manifest v2 verification, Vitest, Rust integration tests, NSIS.

## Global Constraints

- Store only a rotating refresh credential in Windows Credential Manager; never store passwords or game tickets.
- Remembered sessions expire in no more than 2,592,000 seconds (30 days).
- Accept account traffic only from `https://account.kingdomsofveloria.com`; reject cross-origin redirects.
- Accept repair downloads only from hosts and ports authenticated by the signed production manifest and local trust policy.
- Launch only canonical root-level `skse64_loader.exe`; never accept an executable path from the frontend.
- Play requires matching unexpired installation, verification, and authenticated-session records.
- Never distribute Bethesda files or third-party files without redistribution permission.
- Do not claim live completion until the real launcher-session endpoints and a two-client SkyMP test pass.

---

### Task 1: Reconcile the Current Play Prototype With the Unified Contract

**Files:**
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/tests/command_contract.rs`

**Interfaces:**
- Consumes: existing opaque installation and verification IDs.
- Produces: no launch behavior yet; removes the superseded ordinary-Skyrim fallback and leaves Play gated for the authenticated SkyMP command introduced in Task 5.

- [ ] **Step 1: Run the frontend test that currently expects ordinary launch behavior and record the failing or premature behavior**

  Run: `cd launcher && pnpm test`

  Expected: the uncommitted Play test exposes that launch does not require authentication or root-level SkyMP readiness.

- [ ] **Step 2: Replace the premature Play expectation with the desired authenticated command shape**

  The frontend contract must become:

  ```ts
  launchGame(sessionId: string, installationId: string, verificationId: string): Promise<void>;
  ```

  The test must prove Play stays disabled when any of those three opaque IDs is absent.

- [ ] **Step 3: Remove the superseded `SkyrimSE.exe` fallback**

  Delete any resolver behavior that treats `SkyrimSE.exe` as the Veloria Play target. Retain only tests and types needed for the authenticated implementation in Task 5.

- [ ] **Step 4: Run formatting and focused tests**

  Run: `cd launcher && pnpm test`

  Run: `cd launcher/src-tauri && cargo fmt --all -- --check`

  Expected: frontend tests pass; Rust source formats cleanly.

- [ ] **Step 5: Commit**

  ```bash
  git add launcher/src launcher/src-tauri/src launcher/src-tauri/tests
  git commit -m "refactor: gate Play for unified launcher flow"
  ```

---

### Task 2: Add Native Credential Storage and Session State

**Files:**
- Create: `launcher/src-tauri/src/credentials.rs`
- Create: `launcher/src-tauri/tests/credentials_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/Cargo.toml`

**Interfaces:**
- Produces: `CredentialVault` trait with `load_refresh()`, `store_refresh(secret)`, and `delete_refresh()`; `WindowsCredentialVault` using target name `KingdomsOfVeloria/LauncherRefresh`.
- Consumes: UTF-8 refresh credentials no larger than the Windows generic-credential blob limit.

- [ ] **Step 1: Write failing vault-contract tests**

  Tests must prove an in-memory vault stores, replaces, loads, and deletes a refresh credential without exposing it through `Debug` or serialized output.

- [ ] **Step 2: Run the focused test and verify RED**

  Run: `cargo test --test credentials_contract -- --nocapture`

  Expected: FAIL because `credentials` and `CredentialVault` do not exist.

- [ ] **Step 3: Implement the trait and Windows adapter**

  Extend `windows-sys` features with `Win32_Security_Credentials`. Wrap `CredWriteW`, `CredReadW`, `CredDeleteW`, and `CredFree` behind the trait. Use `CRED_TYPE_GENERIC` and `CRED_PERSIST_LOCAL_MACHINE`; zero temporary secret buffers after use. Microsoft documents `CredWriteW` as creating or modifying the current user's credential entry.

- [ ] **Step 4: Add a session record to `LauncherState`**

  Store only access token, public account summary, and access expiry in memory. Store the refresh credential only through `CredentialVault`.

- [ ] **Step 5: Run focused and complete Rust tests**

  Run: `cargo test --test credentials_contract -- --nocapture`

  Run: `cargo test --all-targets --all-features`

- [ ] **Step 6: Commit**

  ```bash
  git add launcher/src-tauri
  git commit -m "feat: add secure launcher session vault"
  ```

---

### Task 3: Implement the HTTPS Authentication Client and Login UI

**Files:**
- Create: `launcher/src-tauri/src/auth.rs`
- Create: `launcher/src-tauri/tests/auth_contract.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/styles.css`

**Interfaces:**
- Produces Rust commands: `restore_session()`, `login(identity, password, remember)`, `logout(session_id)`, and `get_account_readiness(session_id)`.
- Produces frontend DTO: `{ sessionId, username, role, whitelisted, approvedCharacter, refreshExpiresAt }` without tokens.

- [ ] **Step 1: Write failing HTTP contract tests with a local server**

  Cover successful login, invalid credentials, maximum 30-day refresh expiry, refresh rotation, banned status, malformed JSON, oversized body, and cross-origin redirect rejection.

- [ ] **Step 2: Run the focused test and verify RED**

  Run: `cargo test --test auth_contract -- --nocapture`

  Expected: FAIL because `AuthClient` does not exist.

- [ ] **Step 3: Implement `AuthClient`**

  Use one rustls `reqwest::Client`, no proxy-derived host changes, disabled automatic redirects, bounded response bodies, and exact response structs. Redact tokens and passwords from all errors.

- [ ] **Step 4: Implement commands and session restoration**

  `restore_session` loads the refresh credential from the vault, rotates it, replaces the stored credential, and returns an opaque session ID. Rejection deletes the stored credential.

- [ ] **Step 5: Write failing frontend tests**

  Prove password fields clear after submission, the password never appears in status text, remembered-session copy says 30 days, and Play remains locked for banned, unwhitelisted, or unapproved accounts.

- [ ] **Step 6: Implement the account panel**

  Add sign-in, Remember me, signed-in identity, readiness status, and sign-out while preserving the existing Veloria visual system.

- [ ] **Step 7: Run tests**

  Run: `pnpm test`

  Run: `cargo test --test auth_contract -- --nocapture`

- [ ] **Step 8: Commit**

  ```bash
  git add launcher/src launcher/src-tauri
  git commit -m "feat: add secure launcher authentication"
  ```

---

### Task 4: Add Signed SkyMP Readiness and Legal Repair Gates

**Files:**
- Create: `launcher/src-tauri/src/readiness.rs`
- Create: `launcher/src-tauri/tests/readiness_contract.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Consumes: canonical installation root and authenticated Manifest v2.
- Produces: `ClientReadiness { skse_ready, skymp_ready, missing_components, blocking_reasons }`.

- [ ] **Step 1: Write failing readiness tests**

  Prove root-level `skse64_loader.exe` is required, the misplaced `Data/skse64_loader.exe` is rejected, required SkyMP plugin files derive from signed managed assets, and files outside the selected root are never searched.

- [ ] **Step 2: Verify RED**

  Run: `cargo test --test readiness_contract -- --nocapture`

- [ ] **Step 3: Implement readiness evaluation**

  Canonicalize every required path through the existing path-safety module. Treat unlicensed or non-repairable missing dependencies as instruction-only blockers.

- [ ] **Step 4: Connect readiness to Verify and Repair**

  Return readiness in `VerificationSummary`; recompute it after every repair. The frontend displays exact missing components and never marks an empty development manifest as production-ready for SkyMP.

- [ ] **Step 5: Run complete tests**

  Run: `pnpm test`

  Run: `cargo test --all-targets --all-features`

- [ ] **Step 6: Commit**

  ```bash
  git add launcher/src launcher/src-tauri
  git commit -m "feat: enforce signed SkyMP readiness"
  ```

---

### Task 5: Implement Ticket Handoff and Root-Level SKSE Launch

**Files:**
- Create: `launcher/src-tauri/src/ticket.rs`
- Create: `launcher/src-tauri/src/handoff.rs`
- Create: `launcher/src-tauri/tests/launch_contract.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`

**Interfaces:**
- Consumes: opaque session, installation, and verification IDs.
- Produces: `launch_game(session_id, installation_id, verification_id) -> LaunchReceipt` where the receipt contains no ticket or path.

- [ ] **Step 1: Write failing launch tests**

  Cover mismatched IDs, expired verification, signed-integrity failure, unready SkyMP state, expired ticket, unsafe handoff path, process-spawn failure, and cleanup on every failure.

- [ ] **Step 2: Verify RED**

  Run: `cargo test --test launch_contract -- --nocapture`

- [ ] **Step 3: Implement one-time ticket acquisition**

  POST to the exact signed-manifest ticket endpoint with the in-memory access token. Require an expiry no greater than 60 seconds and reject redirects, unknown fields that alter identity semantics, and malformed responses.

- [ ] **Step 4: Implement bounded handoff creation**

  Create `Data/Platform/PluginsNoLoad/auth-data-no-load.js` beneath the canonical installation root using a create-new temporary file, user-only access, flush, and atomic rename. Serialize only ticket and contract-approved public identity fields.

- [ ] **Step 5: Implement launch through an injected process adapter**

  Resolve only root-level `skse64_loader.exe`, set the Skyrim root as the working directory, and spawn without a shell. Production uses `std::process::Command`; tests use an inert adapter.

- [ ] **Step 6: Implement cleanup**

  Delete the handoff immediately on failure and asynchronously no later than 120 seconds after a successful spawn.

- [ ] **Step 7: Connect Play and run tests**

  Run: `pnpm test`

  Run: `cargo test --test launch_contract -- --nocapture`

- [ ] **Step 8: Commit**

  ```bash
  git add launcher/src launcher/src-tauri
  git commit -m "feat: launch SkyMP with one-time tickets"
  ```

---

### Task 6: Add Backend Contract Fixture and Staging Preflight

**Files:**
- Create: `launcher/tests/fixtures/launcher-auth-contract.json`
- Create: `launcher/scripts/check-staging-contract.ps1`
- Modify: `launcher/scripts/audit-installer.ps1`
- Modify: `launcher/README.md`

**Interfaces:**
- Consumes: public HTTPS endpoints only; no database or service credentials.
- Produces: a redacted staging report that distinguishes endpoint availability from a successful authenticated test.

- [ ] **Step 1: Add a safe contract fixture**

  Record exact request and response field names from the approved design with fake tokens and identities only.

- [ ] **Step 2: Implement read-only staging checks**

  Check TLS, origin, content type, size limits, and expected unauthenticated status codes. Never submit a real password or create a ticket.

- [ ] **Step 3: Extend the installer audit**

  Require the unified commands, production origin allow-list, absence of development private keys, absence of Electron binaries, and absence of hard-coded passwords or service secrets.

- [ ] **Step 4: Run audits and document any live backend gap**

  Run: `powershell -ExecutionPolicy Bypass -File scripts/check-staging-contract.ps1`

  Run: `powershell -ExecutionPolicy Bypass -File scripts/audit-installer.ps1`

- [ ] **Step 5: Commit**

  ```bash
  git add launcher/tests launcher/scripts launcher/README.md
  git commit -m "test: add unified launcher staging gates"
  ```

---

### Task 7: Build and Validate the Unsigned Windows Integration Installer

**Files:**
- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/package.json`
- Verify: `launcher/src-tauri/target/release/bundle/nsis/`

**Interfaces:**
- Consumes: all completed commands, tests, staging report, and approved signed development fixtures.
- Produces: version `0.2.0` unsigned NSIS test installer plus SHA-256 checksum.

- [ ] **Step 1: Set the unified development version to `0.2.0`**

  Keep Tauri configuration, Cargo package version, frontend package version, and installer audit aligned.

- [ ] **Step 2: Run full verification**

  Run: `pnpm test`

  Run: `pnpm build`

  Run: `cargo fmt --all -- --check`

  Run: `cargo clippy --all-targets --all-features -- -D warnings`

  Run: `cargo test --all-targets --all-features`

- [ ] **Step 3: Build NSIS**

  Run: `pnpm tauri build --bundles nsis`

- [ ] **Step 4: Perform packaged smoke tests**

  Verify install, session storage using a fake staging account, signed fixture repair, Play gating, inert launch-adapter behavior, and handoff cleanup. Do not claim a real SkyMP connection from this fixture test.

- [ ] **Step 5: Fingerprint and audit**

  Record file size, SHA-256, and Authenticode `NotSigned` status. Run the installer audit against the final bundle.

- [ ] **Step 6: Commit source changes**

  ```bash
  git add launcher
  git commit -m "build: package unified Veloria launcher 0.2.0"
  ```

## Completion Gate

The code and unsigned installer may be called integration-ready when all automated checks pass. The combined launcher may be called live only after:

1. the production launcher-session endpoints match the documented contract;
2. a production Ed25519 manifest and legally distributable asset set are published;
3. the real SkyMP client contract accepts the generated handoff;
4. two real clients authenticate, spawn, and synchronize; and
5. the final Windows installer is signed before public release.
