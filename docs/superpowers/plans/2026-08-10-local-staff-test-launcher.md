# Target 1 Local Staff Test Launcher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a playable, unsigned Windows Local Staff Test launcher that verifies a separately started loopback stack, audits direct/Vortex prerequisites without mutation, installs only signed Veloria-owned files, launches root-level SKSE, and completes one-time game linking.

**Architecture:** Extend the existing Tauri 2 launcher with a compile-time `local-staff-test` profile whose loopback endpoints, expiry, release identity, and ephemeral Ed25519 public key are embedded into the binary. Keep prerequisite inspection, local-service readiness, Veloria package repair, account provisioning, launch gating, and the wallpaper-first frontend behind focused interfaces so the existing production launcher contracts remain fail-closed and Target 2 can later supply a different approved profile.

**Tech Stack:** Node.js 22, pnpm 11.9, TypeScript, Vitest, Tauri 2, Rust 2021, Cargo, reqwest/rustls, Ed25519, Python 3.11+, pytest, PowerShell 5.1+, MariaDB 11.4, Redis 7.4, Windows Credential Manager.

## Global Constraints

- Implement only Target 1: Windows direct/Vortex installations and separately started loopback services.
- The Local Staff Test profile accepts only `127.0.0.1`, `[::1]`, or `localhost`; redirects to another origin fail closed.
- Preserve the approved wallpaper bytes exactly: SHA-256 `3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288`, length `2728524`.
- Install or repair only allow-listed Veloria-owned files. SKSE, SkyMP core, Open Cities, and Nexus content remain read-only prerequisites.
- Target 1 does not support MO2, shells, process injection, arbitrary executables, embedded Docker/backend orchestration, production endpoints, or production credentials.
- Passwords, refresh credentials, admission tickets, pairing codes, HMAC values, private keys, connection strings, raw account/server identifiers, and raw filesystem paths never enter logs or UI.
- Local manifest signing is mandatory. Each build embeds only its ephemeral public key; the private key is deleted after the verified build.
- Windows Authenticode signing is separate. The deliverable remains explicitly unsigned unless a separately approved ceremony occurs.
- Play requires fresh local-stack, account, prerequisite, Veloria integrity, installation, and release evidence simultaneously.
- Use TDD for every production behavior: demonstrate RED for the intended missing behavior, implement the smallest GREEN change, and rerun focused regressions before committing.
- Do not modify `launcher/public/manifest-v2.json` or `launcher/public/manifest-v2.sig`.
- Do not access production, activate a cohort, merge a PR, or claim the physical two-PC gate passed.

## File and module structure

### New focused modules

- `launcher/src-tauri/src/local_profile.rs` — strict embedded Local Staff Test descriptor parsing, loopback validation, expiry, and build-profile access.
- `launcher/src-tauri/src/prerequisites.rs` — direct/Vortex filesystem and plugin-order inspection with sanitized results.
- `launcher/src-tauri/src/local_stack.rs` — bounded backend readiness and SkyMP TCP readiness with freshness.
- `launcher/src/local-view-model.ts` — pure frontend gate aggregation and presentation state.
- `launcher/src/assets/veloria-local-test-wallpaper.png` — exact approved source bytes.
- `backend/scripts/provision-local-staff.mjs` — fail-closed, exact-identity local credential hashing and database update.
- `ops/staff-alpha/Set-LocalStaffCredentials.ps1` — interactive no-echo wrapper and anonymous stdin handoff.
- `launcher/scripts/local_test_capsule.py` — ephemeral key generation, public descriptor, signed release generation, verification, and key deletion.
- `launcher/scripts/New-LocalTestRelease.ps1` — pinned-toolchain package/build orchestration and sanitized evidence.
- `ops/staff-alpha/local_artifact_server.py` — loopback-only, exact-file, read-only artifact serving without directory listing.
- `ops/staff-alpha/Start-LocalArtifactServer.ps1` — operator wrapper for the local artifact server.

### Existing modules extended in place

- `launcher/src-tauri/build.rs` and `launcher/src-tauri/Cargo.toml` — opt-in compile-time profile embedding.
- `launcher/src-tauri/src/auth.rs`, `admission.rs`, and `ticket.rs` — fixed-origin constructors supplied by the validated profile.
- `launcher/src-tauri/src/readiness.rs` — consume prerequisite results rather than treating third-party SkyMP files as Veloria-managed assets.
- `launcher/src-tauri/src/commands.rs` and `lib.rs` — state wiring, new inspection/readiness commands, freshness invalidation, and launch gate.
- `launcher/src/types.ts`, `main.ts`, and `styles.css` — recovered Command Center interface and transitions.
- `skymp-plugin/packaging/write-package.mjs` — emit a client-only local-release view without changing the canonical combined package.
- `ops/staff-alpha/README.md` and `launcher/README.md` — exact operator sequence and boundaries.

---

### Task 1: Compile-time Local Staff Test profile and loopback trust

**Files:**
- Create: `launcher/src-tauri/src/local_profile.rs`
- Create: `launcher/src-tauri/tests/local_profile_contract.rs`
- Modify: `launcher/src-tauri/build.rs`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Produces: `LocalTestProfile::parse(bytes: &[u8], now: DateTime<Utc>) -> Result<LocalTestProfile, LocalProfileError>`.
- Produces: `LocalTestProfile::embedded(now: DateTime<Utc>) -> Result<Self, LocalProfileError>` when the `local-staff-test` Cargo feature is enabled.
- Produces: `LocalTestProfile::{api_origin, websocket_origin, manifest_url, skymp_host, skymp_port, signing_key_id, verifying_key, expires_at}` accessors.
- Consumes later: Tasks 3, 5, and 6 use the validated profile; no later task parses endpoint strings independently.

- [ ] **Step 1: Add RED tests for strict profile parsing**

Add contract tests that call the desired API and assert:

```rust
let profile = LocalTestProfile::parse(&valid_profile_json(), now()).unwrap();
assert_eq!(profile.api_origin().as_str(), "http://127.0.0.1:33080/");
assert_eq!(profile.skymp_host(), "127.0.0.1");
assert_eq!(profile.skymp_port(), 7777);
```

Also assert stable rejection codes for an unknown field, expired profile, credentials in a URL, remote IPv4/IPv6/DNS hosts, non-loopback manifest URL, unsupported scheme, malformed Base64 key, mismatched key length, and missing `LOCAL STAFF TEST` label.

- [ ] **Step 2: Run Task 1 RED**

Run:

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_profile_contract --locked
```

Expected: compile failure because `veloria_launcher_lib::local_profile` does not exist.

- [ ] **Step 3: Implement the strict profile types**

Implement these exact public shapes:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalProfileErrorCode {
    InvalidJson,
    UnsupportedSchema,
    InvalidLabel,
    InvalidOrigin,
    InvalidManifestUrl,
    InvalidSkyMpEndpoint,
    InvalidSigningKey,
    Expired,
    BuildProfileUnavailable,
}

#[derive(Debug, Clone)]
pub struct LocalTestProfile {
    api_origin: url::Url,
    websocket_origin: url::Url,
    manifest_url: url::Url,
    skymp_host: String,
    skymp_port: u16,
    signing_key_id: String,
    verifying_key: ed25519_dalek::VerifyingKey,
    expires_at: chrono::DateTime<chrono::Utc>,
}
```

Use `#[serde(deny_unknown_fields, rename_all = "camelCase")]` on a private wire type. Normalize `localhost` only as a host comparison; do not resolve arbitrary DNS. Reject URL usernames, passwords, fragments, queries not explicitly part of the signed URL, and origins whose effective port is absent or outside `1..=65535`.

- [ ] **Step 4: Add opt-in build embedding**

Add Cargo feature:

```toml
[features]
default = []
local-staff-test = []
```

In `build.rs`, when `CARGO_FEATURE_LOCAL_STAFF_TEST` is set, require `VELORIA_LOCAL_TEST_PROFILE_PATH`, canonicalize it, copy its bytes into `OUT_DIR/local-test-profile.json`, emit `cargo:rerun-if-env-changed` and `cargo:rerun-if-changed`, and set `VELORIA_LOCAL_TEST_PROFILE_EMBED` to the copied path. Default builds continue without a local profile. Under the feature, `embedded()` uses `include_bytes!(env!("VELORIA_LOCAL_TEST_PROFILE_EMBED"))`.

- [ ] **Step 5: Run Task 1 GREEN and default-build regression**

Run:

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_profile_contract --locked
cargo test --manifest-path launcher/src-tauri/Cargo.toml --lib --locked
```

Expected: all tests pass; the default build does not require a local profile environment variable.

- [ ] **Step 6: Commit Task 1**

```powershell
git add launcher/src-tauri/build.rs launcher/src-tauri/Cargo.toml launcher/src-tauri/src/lib.rs launcher/src-tauri/src/local_profile.rs launcher/src-tauri/tests/local_profile_contract.rs
git commit -m "feat: add local launcher trust profile"
```

---

### Task 2: Direct/Vortex prerequisite inspector

**Files:**
- Create: `launcher/src-tauri/src/prerequisites.rs`
- Create: `launcher/src-tauri/tests/prerequisite_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/readiness.rs`
- Modify: `launcher/src-tauri/tests/readiness_contract.rs`

**Interfaces:**
- Produces: `inspect_prerequisites(input: &PrerequisiteInput) -> PrerequisiteSummary`.
- Produces: `PrerequisiteGate { component_id, state, summary, remediation }` with no path field.
- Consumes: canonical game root, expected Skyrim/SKSE versions, and a caller-supplied plugin-list path resolved by the native command layer.
- Consumed by: Task 6 launch gate and Task 7 frontend.

- [ ] **Step 1: Add RED filesystem and plugin-order tests**

Use `tempfile` to create direct-install layouts. Assert these exact gates:

```rust
assert_eq!(summary.gate("skyrim-runtime").state, GateState::Ready);
assert_eq!(summary.gate("skse-skymp").state, GateState::Ready);
assert_eq!(summary.gate("open-cities-order").state, GateState::OrderInvalid);
```

Tests must prove the inspector does not change file contents or timestamps. Cover missing `SkyrimSE.exe`, missing root SKSE loader, incompatible version metadata, missing SkyMP client prerequisite, disabled `Open Cities Skyrim.esp`, Open Cities after a signed Veloria plugin that requires it, case-insensitive plugin matching, malformed `plugins.txt`, a game root containing MO2 `usvfs` markers, and symlink/reparse escapes.

- [ ] **Step 2: Run Task 2 RED**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test prerequisite_contract --locked
```

Expected: compile failure because `prerequisites` is absent.

- [ ] **Step 3: Implement sanitized prerequisite results**

Implement:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GateState { Ready, Missing, Incompatible, OrderInvalid, UnsupportedManager }

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrerequisiteGate {
    pub component_id: String,
    pub state: GateState,
    pub summary: &'static str,
    pub remediation: &'static str,
}

pub struct PrerequisiteInput<'a> {
    pub game_root: &'a Path,
    pub plugin_list: &'a Path,
    pub expected_skyrim: &'a str,
    pub expected_skse: &'a str,
}
```

Open all files read-only. Parse `plugins.txt` with a strict line/byte cap, ignore comment lines, treat `*Plugin.esp` as enabled, compare names case-insensitively, and never include source paths in serialized output or error messages.

- [ ] **Step 4: Refactor client readiness to consume prerequisites**

Change `evaluate_client_readiness` so third-party SkyMP files are not required as `managed-strict` Veloria assets. It receives `&PrerequisiteSummary`, requires every mandatory prerequisite gate to be `Ready`, and continues requiring all signed Veloria assets in the verification report to be valid.

- [ ] **Step 5: Run Task 2 GREEN and readiness regressions**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test prerequisite_contract --test readiness_contract --locked
```

Expected: all tests pass and no test expects the launcher to repair SkyMP core or Open Cities.

- [ ] **Step 6: Commit Task 2**

```powershell
git add launcher/src-tauri/src/lib.rs launcher/src-tauri/src/prerequisites.rs launcher/src-tauri/src/readiness.rs launcher/src-tauri/tests/prerequisite_contract.rs launcher/src-tauri/tests/readiness_contract.rs
git commit -m "feat: audit local Skyrim prerequisites"
```

---

### Task 3: Loopback backend and SkyMP readiness clients

**Files:**
- Create: `launcher/src-tauri/src/local_stack.rs`
- Create: `launcher/src-tauri/tests/local_stack_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/auth.rs`
- Modify: `launcher/src-tauri/src/admission.rs`
- Modify: `launcher/src-tauri/src/ticket.rs`
- Modify: `launcher/src-tauri/tests/auth_contract.rs`
- Modify: `launcher/src-tauri/tests/admission_contract.rs`

**Interfaces:**
- Produces: `LocalStackClient::from_profile(&LocalTestProfile) -> Result<Self, LocalStackError>`.
- Produces: `LocalStackClient::probe(now) -> Result<LocalStackReadiness, LocalStackError>`.
- Produces: profile-origin constructors for `AuthClient`, `AdmissionClient`, and `TicketClient` without exposing arbitrary origins to Tauri IPC.
- Consumed by: Task 6 `LauncherState`.

- [ ] **Step 1: Add RED readiness and origin tests**

Create bounded local HTTP/TCP fixtures. Verify `/readyz` accepts only `200 {"status":"ready"}`, redirects are rejected, oversized or unknown responses fail closed, TCP timeout maps to `unavailable`, and freshness expires after 15 seconds.

Assert the serialized shape:

```rust
assert_eq!(readiness.backend, ServiceState::Online);
assert_eq!(readiness.skymp, ServiceState::Online);
assert!(readiness.is_fresh(now + chrono::Duration::seconds(14)));
assert!(!readiness.is_fresh(now + chrono::Duration::seconds(15)));
```

- [ ] **Step 2: Run Task 3 RED**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_stack_contract --locked
```

Expected: compile failure because `LocalStackClient` is missing.

- [ ] **Step 3: Implement bounded readiness**

Implement `ServiceState::{Online, NotReady, Unavailable, ProfileExpired}` and a `LocalStackReadiness` containing only public states plus `observed_at` and `valid_until`. Use a no-redirect reqwest client, 3-second connect timeout, 5-second total timeout, 4 KiB response cap, exact JSON schema, and `tokio::net::TcpStream` for the signed SkyMP endpoint.

- [ ] **Step 4: Add validated-origin constructors**

Refactor clients to accept a validated `Url` from `LocalTestProfile`:

```rust
pub fn for_validated_origin(origin: Url) -> Result<Self, AuthError>;
```

Keep `production()` unchanged. The local constructor remains a Rust-only API and is not a string-taking Tauri command. Each request joins a fixed relative route to the validated origin, rejects redirects, and never follows a response-supplied URL.

- [ ] **Step 5: Run Task 3 GREEN and auth regressions**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_stack_contract --test auth_contract --test admission_contract --test reqwest_bodyless_framing --locked
```

Expected: all tests pass, including production-origin contracts.

- [ ] **Step 6: Commit Task 3**

```powershell
git add launcher/src-tauri/src/lib.rs launcher/src-tauri/src/local_stack.rs launcher/src-tauri/src/auth.rs launcher/src-tauri/src/admission.rs launcher/src-tauri/src/ticket.rs launcher/src-tauri/tests/local_stack_contract.rs launcher/src-tauri/tests/auth_contract.rs launcher/src-tauri/tests/admission_contract.rs
git commit -m "feat: probe local launcher services"
```

---

### Task 4: Secure synthetic local staff account provisioning

**Files:**
- Create: `backend/scripts/provision-local-staff.mjs`
- Create: `backend/tests/integration/local-staff-provisioning.test.ts`
- Create: `ops/staff-alpha/Set-LocalStaffCredentials.ps1`
- Modify: `tests/test_staff_alpha_operations.py`
- Modify: `ops/staff-alpha/README.md`

**Interfaces:**
- Produces: Node CLI reading exactly two UTF-8 password records from stdin and updating only `Staff Alice` and `Staff Bob` in `veloria_staff_alpha` over loopback MariaDB.
- Produces: PowerShell wrapper accepting `-NodePath` and using interactive `Read-Host -AsSecureString`; it accepts no password argument.
- Consumes: existing `hashPassword`, `createDatabasePool`, migrations, and deterministic local canary identities.
- Consumed by: local launcher sign-in and Task 8 end-to-end test.

- [ ] **Step 1: Add RED MariaDB provisioning tests**

Start disposable MariaDB, run migrations and the deterministic canary seed, then invoke the desired provisioning function. Assert valid Argon2id hashes authenticate through the real launcher login service and only two exact rows change.

Add rejection cases for non-loopback DB host, database name other than `veloria_staff_alpha`, missing sentinel hash, arbitrary identity, third input record, weak password, same password for both identities, and injected failure between row updates. Assert rollback leaves both sentinel hashes unchanged.

- [ ] **Step 2: Add RED operator-script contract tests**

Extend `test_staff_alpha_operations.py` to require `Read-Host -AsSecureString`, BSTR zero/free in `finally`, anonymous stdin, exact identity names, no `Password` parameter, no evidence write of hashes, and rejection when the host is non-interactive.

- [ ] **Step 3: Run Task 4 RED**

```powershell
Set-Location backend
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run tests/integration/local-staff-provisioning.test.ts --testTimeout=30000 --no-file-parallelism --maxWorkers=1
Set-Location ..
python -m pytest tests/test_staff_alpha_operations.py -q
```

Expected: missing module/script failures.

- [ ] **Step 4: Implement transactional provisioning**

The Node module exports:

```ts
export async function provisionLocalStaff(
  pool: Pool,
  input: ReadonlyArray<{ readonly characterName: "Staff Alice" | "Staff Bob"; readonly password: string }>,
): Promise<ReadonlyArray<{ readonly characterName: string; readonly updated: true }>>;
```

Validate passwords before opening the transaction, hash both, zero input buffers where possible, lock both exact account rows in deterministic binary-ID order, require sentinel hashes, update both hashes and `auth_version`, revoke existing sessions if present, and commit atomically. CLI output is one sanitized JSON status with no identity IDs or hashes.

- [ ] **Step 5: Implement the no-echo wrapper**

Use `Read-Host -AsSecureString` twice, marshal each SecureString only long enough to write one framed record to the child stdin, zero/free BSTRs in `finally`, close stdin, and clear references. Validate the ignored runtime environment selects loopback port `33306` and exact database `veloria_staff_alpha` before prompting.

- [ ] **Step 6: Run Task 4 GREEN**

Rerun both commands from Step 3. Expected: all focused tests pass and the backend login endpoint accepts the provisioned synthetic accounts.

- [ ] **Step 7: Commit Task 4**

```powershell
git add backend/scripts/provision-local-staff.mjs backend/tests/integration/local-staff-provisioning.test.ts ops/staff-alpha/Set-LocalStaffCredentials.ps1 ops/staff-alpha/README.md tests/test_staff_alpha_operations.py
git commit -m "feat: provision local staff credentials securely"
```

---

### Task 5: Ephemeral capsule, client-only package, and loopback artifact server

**Files:**
- Create: `launcher/scripts/local_test_capsule.py`
- Create: `launcher/scripts/New-LocalTestRelease.ps1`
- Create: `launcher/tests/test_local_test_capsule.py`
- Create: `ops/staff-alpha/local_artifact_server.py`
- Create: `ops/staff-alpha/Start-LocalArtifactServer.ps1`
- Create: `tests/test_local_artifact_server.py`
- Modify: `skymp-plugin/packaging/write-package.mjs`
- Modify: `skymp-plugin/tests/package-layout.test.ts`
- Modify: `launcher/package.json`

**Interfaces:**
- Produces: deterministic client package under ignored `.staff-alpha/local-release/files/` containing only `Data/` Veloria files.
- Produces: signed `manifest-v2.json`, detached signature, public local profile, installer, SHA-256 evidence, and no surviving private key.
- Produces: exact-file GET server bound to `127.0.0.1`, with no directory listing or writes.
- Consumes: existing `veloria_manifest` generator, SkyMP package builder, and Task 1 Cargo feature.

- [ ] **Step 1: Add RED client-package tests**

Require `writeClientPackage()` to emit only `Data/Platform/Plugins/VeloriaBridge.js` and `Data/Platform/Plugins/VeloriaBridge-settings.txt`, deterministic inventory, and no `server/` artifact. Preserve the existing combined package API and tests.

- [ ] **Step 2: Add RED capsule tests**

Test a fixed source-date epoch and temporary output. Assert the manifest verifies with the emitted public key, uses only loopback URLs, expires within 24 hours, contains only `redistribution: veloria-owned`, matches file size/hash, and leaves no private-key path after completion or injected failure.

- [ ] **Step 3: Add RED artifact-server tests**

Start the server on an ephemeral loopback port. Assert exact manifest/signature/file GETs work, unknown paths and encoded traversal return 404, directory GET returns 404, POST returns 405, Range is rejected, responses have `Cache-Control: no-store`, and logs never contain filesystem paths or query values.

- [ ] **Step 4: Run Task 5 RED**

```powershell
Set-Location skymp-plugin
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run tests/package-layout.test.ts
Set-Location ..
python -m pytest launcher/tests/test_local_test_capsule.py tests/test_local_artifact_server.py -q
```

Expected: missing client-package/capsule/server behavior failures.

- [ ] **Step 5: Implement client-only package output**

Export:

```js
export async function writeClientPackage({ outputDirectory, sourceDateEpoch })
```

Filter only `artifact.path.startsWith("Data/")`, retain canonical sorting and atomic temporary-directory promotion, and compute the inventory digest from exactly those files.

- [ ] **Step 6: Implement capsule generation and build wrapper**

`local_test_capsule.py` must generate Ed25519 material in a private temporary directory, write the reviewed definition, call library functions directly rather than shell-building arguments, verify the detached signature and file inventory, emit the public descriptor, and delete private material in `finally`.

`New-LocalTestRelease.ps1` verifies Node 22 and pnpm 11.9, builds the plugin/client package, runs the capsule, sets `VELORIA_LOCAL_TEST_PROFILE_PATH`, invokes `pnpm tauri build --bundles nsis --features local-staff-test`, audits the installer, writes sanitized ignored evidence, verifies key deletion, and never changes bundled production manifest files.

- [ ] **Step 7: Implement the loopback artifact server**

Use Python's `ThreadingHTTPServer` with a handler whose route map is constructed from the signed inventory. Bind only `127.0.0.1`; canonicalize every mapped file at startup; reject symlinks, unknown methods, unknown routes, queries, and traversal; stream bounded files read-only; and suppress default request logging.

- [ ] **Step 8: Run Task 5 GREEN**

Rerun Step 4 and the existing package suite. Expected: all focused tests pass and combined package behavior remains unchanged.

- [ ] **Step 9: Commit Task 5**

```powershell
git add launcher/package.json launcher/scripts/local_test_capsule.py launcher/scripts/New-LocalTestRelease.ps1 launcher/tests/test_local_test_capsule.py ops/staff-alpha/local_artifact_server.py ops/staff-alpha/Start-LocalArtifactServer.ps1 skymp-plugin/packaging/write-package.mjs skymp-plugin/tests/package-layout.test.ts tests/test_local_artifact_server.py
git commit -m "feat: build signed local launcher release"
```

---

### Task 6: Native launcher state, commands, freshness, and Play gate

**Files:**
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/readiness.rs`
- Create: `launcher/src-tauri/tests/local_launch_gate.rs`
- Modify: `launcher/src-tauri/tests/command_contract.rs`
- Modify: `launcher/src-tauri/tests/launch_contract.rs`

**Interfaces:**
- Produces Tauri commands: `inspect_prerequisites(installation_id)`, `check_local_stack()`, and existing verify/repair/login/launch commands wired to the profile.
- Produces: `LaunchGateSnapshot` with six gate booleans, stable blocking codes, and no sensitive values.
- Consumes: Tasks 1–3 profile/prerequisite/readiness types plus existing session and verification stores.
- Consumed by: Task 7 frontend.

- [ ] **Step 1: Add RED state-transition tests**

Build `LauncherState` with injected test services. Assert Play is denied until profile, local stack, approved account, prerequisites, signed assets, and fresh verification all pass. Then invalidate each input independently and assert `LaunchNotAllowed`.

Cover installation reselection, manifest release change, 15-second stack freshness expiry, account logout, prerequisite change, verification expiry, mismatched installation, and operation in progress.

- [ ] **Step 2: Add RED direct-launch security tests**

Assert the command path resolves only root `skse64_loader.exe`, calls no shell, passes no secret arguments or environment overrides, removes the legacy ticket handoff, and transitions to `awaitingGameLink` only after successful process spawn.

- [ ] **Step 3: Run Task 6 RED**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_launch_gate --test command_contract --test launch_contract --locked
```

Expected: missing command/gate APIs and failing all-gates behavior.

- [ ] **Step 4: Implement the launch snapshot and invalidation rules**

Add:

```rust
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchGateSnapshot {
    pub profile_ready: bool,
    pub local_stack_ready: bool,
    pub account_ready: bool,
    pub prerequisites_ready: bool,
    pub veloria_files_ready: bool,
    pub verification_fresh: bool,
    pub blocking_codes: Vec<&'static str>,
}
```

Store prerequisite and stack observations with installation/release identity and expiry. Compute this snapshot on demand; do not cache a final `true`. Revalidate immediately before process spawn.

- [ ] **Step 5: Wire profile-derived services**

When `local-staff-test` is enabled, `lib.rs` loads `LocalTestProfile::embedded(Utc::now())` and constructs the profile-origin auth/admission/ticket/local-stack clients plus TrustPolicy. Default builds retain the existing production constructors. No IPC accepts an endpoint, signing key, or executable path.

- [ ] **Step 6: Run Task 6 GREEN and Rust launcher regression**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_launch_gate --test command_contract --test launch_contract --locked
cargo test --manifest-path launcher/src-tauri/Cargo.toml --locked
```

Expected: focused and complete Rust tests pass.

- [ ] **Step 7: Commit Task 6**

```powershell
git add launcher/src-tauri/src/commands.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/src/readiness.rs launcher/src-tauri/tests/local_launch_gate.rs launcher/src-tauri/tests/command_contract.rs launcher/src-tauri/tests/launch_contract.rs
git commit -m "feat: enforce local launcher play gate"
```

---

### Task 7: Recovered wallpaper-first Command Center interface

**Files:**
- Create: `launcher/src/assets/veloria-local-test-wallpaper.png`
- Create: `launcher/src/local-view-model.ts`
- Create: `launcher/src/local-view-model.test.ts`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/styles.css`
- Modify: `launcher/src-tauri/tauri.conf.json`

**Interfaces:**
- Produces: `deriveLocalLauncherView(input: LocalLauncherState): LocalLauncherView` as a pure state mapper.
- Consumes: Task 6 `LaunchGateSnapshot`, prerequisite gates, local-stack readiness, verification progress, account session, and game-link state.
- Produces the exact visual layout approved in the design and recovered screenshot.

- [ ] **Step 1: Add RED wallpaper integrity and layout tests**

Copy the approved source only after adding tests that require:

```ts
expect(await sha256(assetBytes)).toBe("3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288");
expect(assetBytes.byteLength).toBe(2728524);
```

Assert DOM hierarchy for top-left brand/server status, four Realm Readiness gates, account card, local-world card, and bottom-right Play control. Assert no dense second dashboard or raw path element exists.

- [ ] **Step 2: Add RED interaction and accessibility tests**

Test locked/active Play states, clicked failed-gate remediation, progress replacement, MO2 explicit message, post-launch game-link form, immediate code clearing before await, no code rendering after submit, keyboard focus order, status live regions, text+icon statuses, reduced-motion CSS, and stable rendering at a simulated 200% viewport.

- [ ] **Step 3: Run Task 7 RED**

```powershell
Set-Location launcher
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run src/local-view-model.test.ts src/main.test.ts
```

Expected: missing view-model/asset/layout failures.

- [ ] **Step 4: Add the exact approved wallpaper bytes**

Copy `C:\Users\Sarah\Downloads\Generated image 1.png` to `launcher/src/assets/veloria-local-test-wallpaper.png`, then verify hash and byte length before staging. If the source is unavailable or mismatched, stop and request the approved attachment again; do not substitute generated or recompressed art.

- [ ] **Step 5: Implement the pure view model**

Define exact presentation states:

```ts
export type ReadinessTone = "ready" | "attention" | "blocked" | "checking";
export interface LocalLauncherView {
  readonly playEnabled: boolean;
  readonly playLabel: "PLAY LOCKED" | "PLAY LOCAL TEST";
  readonly gates: readonly ReadinessGateView[];
  readonly serverLabel: "LOCAL SERVER ONLINE" | "LOCAL SERVER NOT READY" | "LOCAL SERVER OFFLINE";
  readonly showGameLink: boolean;
}
```

Derive these values only from authoritative bridge output and local operation state. Never infer readiness from UI completion alone.

- [ ] **Step 6: Implement the recovered layout and CSS**

Use the approved screenshot proportions: wallpaper fills the window; top-left brand; readiness panel at center-right; compact account/world cards at far-right; Play at bottom-right. Apply dark gradients behind text, preserve the central characters/citadel, use cyan ready, gold attention, and red integrity-blocked colors, and support 100–200% scaling with responsive fallback stacking below 900 px.

- [ ] **Step 7: Run Task 7 GREEN and frontend build**

```powershell
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run src/local-view-model.test.ts src/main.test.ts
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/typescript/bin/tsc
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vite/bin/vite.js build
```

Expected: focused tests and production frontend build pass.

- [ ] **Step 8: Commit Task 7**

```powershell
git add launcher/src/assets/veloria-local-test-wallpaper.png launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts launcher/src/types.ts launcher/src/main.ts launcher/src/main.test.ts launcher/src/styles.css launcher/src-tauri/tauri.conf.json
git commit -m "feat: restore local launcher command center"
```

---

### Task 8: Full local select-to-pair integration

**Files:**
- Create: `launcher/src-tauri/tests/local_test_vertical_slice.rs`
- Create: `launcher/tests/local-launcher-vertical-slice.test.ts`
- Modify: `ops/staff-alpha/Invoke-AutomatedPlaytest.ps1`
- Modify: `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Consumes every prior task through public/native boundaries.
- Produces one automated local evidence record with `humanPlaytestComplete: false` and separate launcher-flow signals.

- [ ] **Step 1: Write the RED Rust vertical slice**

Use disposable loopback HTTP/TCP fixtures, temporary direct/Vortex game layout, signed test manifest, synthetic authenticated account, and fake process spawner. Exercise profile load, stack probe, prerequisite inspection, manifest verification, one repair, fresh gate, SKSE spawn, game-link approval, response loss, and replay-safe admission.

Assert third-party files are byte-identical before/after, only Veloria files change, the ticket/code never reaches disk or arguments, and changing any gate relocks Play.

- [ ] **Step 2: Write the RED frontend/native contract slice**

Drive the bridge mock with the exact native response sequence and assert the screenshot layout progresses from locked, through progress, to active Play, to cleared game-link approval. Include server unavailability after verification and verify Play relocks.

- [ ] **Step 3: Run Task 8 RED**

```powershell
cargo test --manifest-path launcher/src-tauri/Cargo.toml --test local_test_vertical_slice --locked
Set-Location launcher
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run tests/local-launcher-vertical-slice.test.ts
```

Expected: missing integration wiring/evidence signals.

- [ ] **Step 4: Complete only the integration seams proven missing**

Add no new domain logic here. Wire the existing commands/view model and extend `Invoke-AutomatedPlaytest.ps1` with these exact booleans:

```json
{
  "localLauncherSelectToPair": true,
  "thirdPartyFilesUnchanged": true,
  "veloriaRepairAtomic": true,
  "gameLinkSingleUse": true,
  "humanPlaytestComplete": false
}
```

- [ ] **Step 5: Run Task 8 GREEN**

Rerun Step 3 and `python -m pytest tests/test_staff_alpha_operations.py -q`. Expected: all focused integration and operations tests pass.

- [ ] **Step 6: Commit Task 8**

```powershell
git add launcher/src-tauri/tests/local_test_vertical_slice.rs launcher/tests/local-launcher-vertical-slice.test.ts ops/staff-alpha/Invoke-AutomatedPlaytest.ps1 tests/test_staff_alpha_operations.py
git commit -m "test: prove local launcher select to pair flow"
```

---

### Task 9: Operator runbook, installer audit, and definitive gates

**Files:**
- Modify: `launcher/README.md`
- Modify: `ops/staff-alpha/README.md`
- Modify: `launcher/scripts/audit-installer.ps1`
- Create: `launcher/tests/local-runbook-contract.test.ts`
- Create: `launcher/scripts/Test-LocalLauncherRelease.ps1`

**Interfaces:**
- Produces the operator sequence from local stack start through secure accounts, package/signing, artifact server, launcher install, Skyrim selection, verification, launch, and game link.
- Produces one ignored sanitized release report and the unsigned NSIS installer path/hash.

- [ ] **Step 1: Add RED runbook and installer-audit tests**

Require the exact command order, Node/pnpm checks, local-only labels, MO2 limitation, third-party manual-install boundary, secure prompt, private-key deletion check, unsigned-installer warning, stop commands, and `humanPlaytestComplete: false` statement.

Extend installer audit tests to reject production URLs/keys, missing `LOCAL STAFF TEST`, wrong wallpaper hash, mutable profile files beside the executable, included third-party binaries/mods, shell commands, and plaintext secret/ticket filenames.

- [ ] **Step 2: Run Task 9 RED**

```powershell
Set-Location launcher
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run tests/local-runbook-contract.test.ts
Set-Location ..
powershell -ExecutionPolicy Bypass -File launcher/scripts/audit-installer.ps1
```

Expected: missing Target 1 runbook/audit rules.

- [ ] **Step 3: Write the exact operator sequence**

Document:

1. Start disposable MariaDB/Redis.
2. Build backend and apply migrations.
3. Seed disabled canary.
4. Securely provision the two synthetic staff passwords.
5. Start backend and SkyMP separately with approved local configuration.
6. Build the client-only Veloria package and ephemeral capsule.
7. Start the loopback artifact server.
8. Build/install the unsigned Local Staff Test launcher.
9. Select direct/Vortex Skyrim, remediate third-party prerequisites manually, verify, repair Veloria files, launch, and approve the game-link code.
10. Collect only sanitized evidence and stop local processes without deleting ledgers or evidence.

- [ ] **Step 4: Implement the aggregate release verifier**

`Test-LocalLauncherRelease.ps1` must verify profile expiry/loopback/key, manifest/signature/package, wallpaper hash, absence of private key, installer audit, no production artifact changes, and exact toolchain. It reports only hashes, counts, UTC timestamps, test statuses, and `trustedProductionRelease: false`.

- [ ] **Step 5: Run focused Task 9 GREEN**

Rerun Step 2. Expected: runbook and audit tests pass.

- [ ] **Step 6: Run definitive verification from a clean tree**

Run serially with exact toolchains:

```powershell
python -m pytest -q

Set-Location backend
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/typescript/bin/tsc -p tsconfig.json
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run --testTimeout=30000 --no-file-parallelism --maxWorkers=1

Set-Location ..\launcher
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/typescript/bin/tsc
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vite/bin/vite.js build
cargo fmt --manifest-path src-tauri/Cargo.toml --all --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --all-targets --all-features --locked

Set-Location ..\skymp-plugin
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/typescript/bin/tsc -p tsconfig.server.json
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/typescript/bin/tsc -p tsconfig.client.json
& 'F:\tools\node-v22.23.2-win-x64\node.exe' node_modules/vitest/vitest.mjs run

Set-Location ..
git diff --check
git status --short
```

Expected: every suite/build exits 0, no unexpected generated artifact is tracked, and the only final working-tree changes are intentional source/docs/tests plus the approved wallpaper.

- [ ] **Step 7: Build and audit the unsigned installer**

Run the reviewed `New-LocalTestRelease.ps1`, then `Test-LocalLauncherRelease.ps1`. Confirm the installer exists under `launcher/src-tauri/target/release/bundle/nsis/`, its SHA-256 is in ignored evidence, the ephemeral private key is absent, and `launcher/public/manifest-v2.json` plus `.sig` match the base commit byte-for-byte.

- [ ] **Step 8: Commit Task 9**

```powershell
git add launcher/README.md ops/staff-alpha/README.md launcher/scripts/audit-installer.ps1 launcher/scripts/Test-LocalLauncherRelease.ps1 launcher/tests/local-runbook-contract.test.ts
git commit -m "docs: add local launcher test runbook"
```

- [ ] **Step 9: Final branch audit and handoff**

Verify commit list, clean worktree, dependency audits, tracked-secret scan, installer hash, private-key absence, and explicit incomplete human gate. Prepare a draft PR stacked on `codex/staff-alpha-staging` unless PR #11 has already merged; if it has merged, rebase only with explicit approval and target `main`.
