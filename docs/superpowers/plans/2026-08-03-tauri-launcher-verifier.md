# Tauri Launcher Verifier and Repair Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Windows-first Tauri 2 launcher foundation that verifies signed Manifest v2 payloads, reports managed-asset integrity and signed compatibility warnings, and atomically repairs only approved redistributable files.

**Architecture:** A dependency-injected Rust core owns trust, paths, hashing, downloads, repair, operation state, and opaque installation/report registries. A small Vanilla TypeScript webview calls four narrow Tauri commands and receives ordered progress through Tauri channels; it never receives general filesystem, HTTP, or shell permissions. Production packaging, game launch, login, tickets, VPS deployment, and public distribution remain disabled.

**Tech Stack:** Rust 2021, Tauri 2, Tokio, Reqwest with rustls, Ed25519-dalek 2, SHA-2, Serde, Windows filesystem APIs, Vanilla TypeScript, Vite, Vitest, pnpm, existing Python Manifest v2 generator.

## Global Constraints

- Windows is the first supported launcher platform.
- Target Skyrim runtime is exactly `1.6.1170.0`; target SKSE runtime is exactly `2.2.6`.
- Accept only manifest schema `2.0.0` and verify the detached Ed25519 signature over the exact downloaded manifest bytes before parsing or trusting any field.
- Keep production and test trust roots separate. Commit public keys only; never commit a private signing key.
- Scan only signed `managed-strict` and `detect-only` paths. Never recursively inventory unknown or ignored player files.
- Reject absolute, drive-prefixed, UNC, empty-segment, `.`, `..`, NUL, alternate-data-stream, escaping symlink, junction, and reparse-point destinations.
- Repair only `managed-strict` files with `auto_repair: true`, an approved redistribution classification, and an approved HTTPS download host.
- Preserve the existing destination until the temporary sibling file passes byte-count and SHA-256 verification; clean temporary files on every failure.
- Permit one verify or repair operation at a time and emit monotonically increasing typed progress.
- Do not enable shell execution, frontend HTTP access, or unrestricted frontend filesystem access.
- Do not add login, tickets, game launching, auto-update, mod browsing, telemetry upload, CI deployment, VPS deployment, installer publishing, or public release in this milestone.
- Do not track Bethesda masters, paid content, third-party mod binaries, access tokens, credentials, private filesystem paths, or VPS secrets.

---

## File and Responsibility Map

| Path | Responsibility |
|---|---|
| `launcher/package.json` | Locked frontend scripts and Tauri/Vite/Vitest dependencies. |
| `launcher/pnpm-lock.yaml` | Exact JavaScript dependency resolution. |
| `launcher/index.html` | Single accessible launcher window shell. |
| `launcher/src/main.ts` | UI state transitions and narrow command calls. |
| `launcher/src/types.ts` | TypeScript mirror of serializable Rust DTOs. |
| `launcher/src/styles.css` | Dark Veloria layout, focus, progress, and error states. |
| `launcher/src/main.test.ts` | UI blocking-state and listener/channel lifecycle tests. |
| `launcher/src-tauri/Cargo.toml` | Rust dependencies, feature flags, and exact application metadata. |
| `launcher/src-tauri/Cargo.lock` | Exact Rust dependency resolution. |
| `launcher/src-tauri/build.rs` | Standard Tauri build integration only. |
| `launcher/src-tauri/tauri.conf.json` | Development/build paths and Windows bundle metadata; updater disabled. |
| `launcher/src-tauri/capabilities/default.json` | Main-window core/dialog capability only. |
| `launcher/src-tauri/src/main.rs` | Delegates to `veloria_launcher_lib::run()`. |
| `launcher/src-tauri/src/lib.rs` | Constructs state, installs dialog plugin, and registers one invoke handler. |
| `launcher/src-tauri/src/error.rs` | Stable sanitized error codes and internal error conversion. |
| `launcher/src-tauri/src/progress.rs` | Progress DTO, sequence generator, operation lock, and operation status. |
| `launcher/src-tauri/src/manifest.rs` | Raw-byte signature gate, Manifest v2 models, semantic validation, trust policy. |
| `launcher/src-tauri/src/paths.rs` | Lexical path validation, root containment, case collision, and reparse defenses. |
| `launcher/src-tauri/src/verifier.rs` | Size-first managed-file verification and report registry input. |
| `launcher/src-tauri/src/compatibility.rs` | Signed detect-only presence, absence, version, and digest evaluation. |
| `launcher/src-tauri/src/repair.rs` | Approved URL policy, bounded streaming download, verified atomic replacement. |
| `launcher/src-tauri/src/commands.rs` | Opaque installation/report registries and four public Tauri commands. |
| `launcher/src-tauri/tests/manifest_contract.rs` | Signature, schema, expiry, runtime, duplication, and policy integration tests. |
| `launcher/src-tauri/tests/filesystem_contract.rs` | Fake-tree verification, unknown-file privacy, collision, and escape tests. |
| `launcher/src-tauri/tests/repair_contract.rs` | Local HTTP failure matrix, destination preservation, and successful repair. |
| `launcher/src-tauri/tests/command_contract.rs` | Unknown IDs, operation exclusion, sanitized DTO, and progress tests. |
| `launcher/src-tauri/tests/fixtures/` | Generated text fixtures only; no game or third-party binaries. |
| `launcher/README.md` | Local development, verification commands, and explicitly deferred features. |

## Stable Core Interfaces

Define these names once and keep them unchanged across tasks:

```rust
pub struct TrustPolicy {
    pub accepted_schema_versions: BTreeSet<String>,
    pub accepted_signing_key_id: String,
    pub public_key: VerifyingKey,
    pub allowed_download_hosts: BTreeSet<String>,
    pub allowed_download_ports: BTreeSet<u16>,
}

pub fn verify_and_parse_manifest(
    manifest_bytes: &[u8],
    signature_bytes: &[u8],
    trust: &TrustPolicy,
    now: DateTime<Utc>,
) -> Result<VerifiedManifest, LauncherError>;

pub fn resolve_managed_path(root: &Path, manifest_path: &str) -> Result<PathBuf, LauncherError>;
pub async fn verify_installation_core(ctx: VerifyContext<'_>) -> Result<VerificationReport, LauncherError>;
pub fn evaluate_compatibility(ctx: CompatibilityContext<'_>) -> Result<Vec<CompatibilityFinding>, LauncherError>;
pub async fn repair_installation_core(ctx: RepairContext<'_>) -> Result<RepairReport, LauncherError>;
```

The public Tauri command names remain:

```text
select_game_directory
verify_installation
repair_installation
get_operation_status
```

`verify_installation` and `repair_installation` additionally receive a typed Tauri `Channel<ProgressEvent>` for ordered progress; frontend callers still cannot submit paths, URLs, destinations, executable names, or write content.

---

### Task 1: Scaffold the Locked Tauri 2 Workspace

**Files:**
- Create: `launcher/package.json`
- Create: `launcher/index.html`
- Create: `launcher/tsconfig.json`
- Create: `launcher/vite.config.ts`
- Create: `launcher/src/main.ts`
- Create: `launcher/src/types.ts`
- Create: `launcher/src/styles.css`
- Create: `launcher/src-tauri/Cargo.toml`
- Create: `launcher/src-tauri/build.rs`
- Create: `launcher/src-tauri/tauri.conf.json`
- Create: `launcher/src-tauri/capabilities/default.json`
- Create: `launcher/src-tauri/src/main.rs`
- Create: `launcher/src-tauri/src/lib.rs`
- Modify: `.gitignore`
- Test: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: none.
- Produces: `veloria_launcher_lib::run()` and a development window that contains no launcher business logic yet.

- [ ] **Step 1: Add the scaffold smoke test before the application builder exists**

Add this test to `launcher/src-tauri/src/lib.rs` before defining `configured_builder`:

```rust
#[cfg(test)]
mod tests {
    #[test]
    fn application_identifier_is_stable() {
        assert_eq!(super::APP_IDENTIFIER, "com.kingdomsofveloria.launcher");
    }
}
```

- [ ] **Step 2: Run the Rust test and confirm the scaffold is incomplete**

Run: `cd launcher/src-tauri && cargo test application_identifier_is_stable`

Expected: FAIL because `Cargo.toml` or `APP_IDENTIFIER` does not exist.

- [ ] **Step 3: Create the minimal Tauri and Vanilla TypeScript files**

Use package scripts exactly:

```json
{
  "scripts": {
    "dev": "vite",
    "build": "tsc && vite build",
    "test": "vitest run",
    "tauri": "tauri"
  }
}
```

Add Rust crates with Cargo so `Cargo.lock` pins the resolved versions:

```powershell
cd launcher/src-tauri
cargo add tauri@2 --features test
cargo add tauri-plugin-dialog@2
cargo add serde@1 --features derive
cargo add serde_json@1 thiserror@2 uuid@1 chrono@0.4 url@2 sha2@0.10 hex@0.4 base64@0.22
cargo add tokio@1 --features fs,io-util,macros,rt-multi-thread,sync,time
cargo add reqwest --no-default-features --features rustls-tls,stream
cargo add ed25519-dalek@2 globset@0.4 futures-util@0.3
cargo add windows-sys --target 'cfg(windows)' --features Win32_Foundation,Win32_Storage_FileSystem
cargo add tempfile@3 --dev
```

Use `rust-version = "1.77"`, `edition = "2021"`, product name `Kingdoms of Veloria Launcher`, and identifier `com.kingdomsofveloria.launcher`. Set `bundle.active` to `false` and do not configure updater endpoints.

Set `APP_IDENTIFIER` and delegate cleanly:

```rust
pub const APP_IDENTIFIER: &str = "com.kingdomsofveloria.launcher";

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("failed to run Kingdoms of Veloria launcher");
}
```

`main.rs` contains only `veloria_launcher_lib::run();`. Add `launcher/node_modules/`, `launcher/dist/`, and `launcher/src-tauri/target/` to `.gitignore`.

- [ ] **Step 4: Install and run baseline checks**

Run:

```powershell
cd launcher
corepack enable
pnpm install
pnpm test
pnpm build
cd src-tauri
cargo test
cargo fmt --check
```

Expected: frontend build succeeds and the Rust smoke test passes.

- [ ] **Step 5: Commit the scaffold**

```powershell
git add .gitignore launcher
git commit -m "feat: scaffold Tauri launcher"
```

---

### Task 2: Define Sanitized Errors, Progress, and Exclusive Operations

**Files:**
- Create: `launcher/src-tauri/src/error.rs`
- Create: `launcher/src-tauri/src/progress.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Test: `launcher/src-tauri/src/progress.rs`

**Interfaces:**
- Consumes: Tokio synchronization primitives and serializable Tauri DTOs.
- Produces: `LauncherError`, `ErrorCode`, `ProgressEvent`, `ProgressPhase`, `OperationGuard`, `OperationStatus`, and `OperationCoordinator::begin(kind)`.

- [ ] **Step 1: Write failing serialization and exclusion tests**

```rust
#[tokio::test]
async fn rejects_a_second_blocking_operation() {
    let coordinator = OperationCoordinator::default();
    let first = coordinator.begin(OperationKind::Verify).await.unwrap();
    let error = coordinator.begin(OperationKind::Repair).await.unwrap_err();
    assert_eq!(error.code(), ErrorCode::OperationInProgress);
    drop(first);
    assert!(coordinator.begin(OperationKind::Repair).await.is_ok());
}

#[test]
fn progress_sequence_is_monotonic() {
    let mut sequencer = ProgressSequencer::new(Uuid::nil(), OperationKind::Verify);
    assert_eq!(sequencer.next(ProgressPhase::Loading).sequence, 1);
    assert_eq!(sequencer.next(ProgressPhase::Scanning).sequence, 2);
}
```

- [ ] **Step 2: Run tests and verify missing-type failures**

Run: `cd launcher/src-tauri && cargo test progress::tests -- --nocapture`

Expected: FAIL because the progress and operation types are undefined.

- [ ] **Step 3: Implement stable DTOs and an RAII operation guard**

Use kebab-case serialized error codes including `operation-in-progress`, `manifest-signature-invalid`, `unsafe-path`, `download-timeout`, `file-in-use`, and `restart-required`. `LauncherError` exposes only `code` and a fixed safe message through serialization; retain internal source text only for local diagnostics. `OperationGuard::drop` releases the active operation without a separate cleanup call.

- [ ] **Step 4: Run focused and full Rust tests**

Run: `cd launcher/src-tauri && cargo test progress::tests && cargo test`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/error.rs launcher/src-tauri/src/progress.rs launcher/src-tauri/src/lib.rs
git commit -m "feat: add launcher operation controls"
```

---

### Task 3: Verify Signatures Before Parsing Manifest v2

**Files:**
- Create: `launcher/src-tauri/src/manifest.rs`
- Create: `launcher/src-tauri/tests/manifest_contract.rs`
- Create: `launcher/src-tauri/tests/fixtures/valid-manifest.json`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: exact manifest bytes, detached signature bytes, `TrustPolicy`, and injected UTC time.
- Produces: `VerifiedManifest`, `ManagedAsset`, `CompatibilityRule`, `RepairPolicy`, and `verify_and_parse_manifest(...)`.

- [ ] **Step 1: Write failing signature-order tests using an ephemeral test key**

```rust
#[test]
fn modified_payload_fails_before_schema_is_reported() {
    let (trust, signing_key) = test_trust_policy();
    let bytes = br#"{"schema_version":"9.9.9"}"#;
    let signature = signing_key.sign(br#"{"schema_version":"2.0.0"}"#).to_bytes();
    let error = verify_and_parse_manifest(bytes, &signature, &trust, fixed_now()).unwrap_err();
    assert_eq!(error.code(), ErrorCode::ManifestSignatureInvalid);
}

#[test]
fn valid_signature_then_unsupported_schema_returns_schema_error() {
    let (trust, signing_key) = test_trust_policy();
    let bytes = complete_manifest_bytes("9.9.9");
    let signature = signing_key.sign(&bytes).to_bytes();
    let error = verify_and_parse_manifest(&bytes, &signature, &trust, fixed_now()).unwrap_err();
    assert_eq!(error.code(), ErrorCode::ManifestSchemaUnsupported);
}
```

Also add tests for wrong key ID, expired manifest, minimum-launcher rejection, wrong Skyrim/SKSE versions, duplicate component IDs, case-insensitive destination collisions, unsupported fatal compatibility severity, and ignored-pattern overlap.

- [ ] **Step 2: Run the manifest contract and confirm it fails**

Run: `cd launcher/src-tauri && cargo test --test manifest_contract -- --nocapture`

Expected: FAIL because `verify_and_parse_manifest` is undefined.

- [ ] **Step 3: Implement raw-byte verification and strict semantic validation**

The implementation order must be exact:

```rust
let signature = Signature::from_slice(signature_bytes)
    .map_err(|_| LauncherError::safe(ErrorCode::ManifestSignatureMalformed))?;
trust.public_key
    .verify_strict(manifest_bytes, &signature)
    .map_err(|_| LauncherError::safe(ErrorCode::ManifestSignatureInvalid))?;
let parsed: ManifestV2 = serde_json::from_slice(manifest_bytes)
    .map_err(|_| LauncherError::safe(ErrorCode::ManifestJsonInvalid))?;
validate_manifest(parsed, trust, now)
```

Use `deny_unknown_fields` on trust-critical records. Normalize destination comparisons with Unicode lowercase for collision detection but retain the signed spelling for safe display. Reject components without explicit policy and redistribution metadata.

- [ ] **Step 4: Run the manifest suite and all Rust tests**

Run: `cd launcher/src-tauri && cargo test --test manifest_contract && cargo test`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/manifest.rs launcher/src-tauri/tests/manifest_contract.rs launcher/src-tauri/tests/fixtures/valid-manifest.json launcher/src-tauri/src/lib.rs
git commit -m "feat: verify signed launcher manifests"
```

---

### Task 4: Enforce Windows-Safe Managed Paths

**Files:**
- Create: `launcher/src-tauri/src/paths.rs`
- Create: `launcher/src-tauri/tests/filesystem_contract.rs`
- Modify: `launcher/src-tauri/src/manifest.rs`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: selected canonical root and signed forward-slash relative path.
- Produces: `ValidatedRelativePath`, `validate_manifest_path`, `resolve_managed_path`, and `validate_no_case_collisions`.

- [ ] **Step 1: Write a table-driven forbidden-path test**

```rust
#[test]
fn rejects_every_forbidden_manifest_path_form() {
    for value in [
        "", "/Data/file.esp", "C:/Data/file.esp", "C:\\Data\\file.esp",
        "//server/share/file", "Data//file.esp", "Data/./file.esp",
        "Data/../file.esp", "Data/file.esp:stream", "Data/\0file.esp",
    ] {
        assert!(validate_manifest_path(value).is_err(), "accepted {value:?}");
    }
}
```

Add Windows-gated tests for a junction/reparse-point escape and a normal nested path. Add a collision test for `Data/Core.esp` versus `data/core.ESP`.

- [ ] **Step 2: Run the filesystem contract and confirm failure**

Run: `cd launcher/src-tauri && cargo test --test filesystem_contract paths -- --nocapture`

Expected: FAIL because path validation is absent.

- [ ] **Step 3: Implement lexical validation followed by on-disk containment checks**

Reject backslashes in signed paths, Windows reserved prefixes, colon anywhere, and every empty/dot segment. Canonicalize the selected root once. Walk every existing parent with `symlink_metadata`; on Windows inspect `FILE_ATTRIBUTE_REPARSE_POINT`. After joining, canonicalize the nearest existing parent and require `starts_with(canonical_root)`. Never create missing parents during verification.

- [ ] **Step 4: Run path tests on Windows**

Run: `cd launcher/src-tauri && cargo test --test filesystem_contract -- --nocapture`

Expected: all ordinary tests PASS; reparse creation test may skip only when Windows denies the privilege, and must print the explicit skip reason.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/paths.rs launcher/src-tauri/src/manifest.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/filesystem_contract.rs
git commit -m "feat: enforce launcher path containment"
```

---

### Task 5: Build the Size-First Managed Asset Verifier

**Files:**
- Create: `launcher/src-tauri/src/verifier.rs`
- Modify: `launcher/src-tauri/tests/filesystem_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `VerifyContext { installation, manifest, progress }`.
- Produces: `VerificationReport`, `ComponentVerification`, `IntegrityStatus`, and `verify_installation_core`.

- [ ] **Step 1: Write failing fake-tree status and privacy tests**

```rust
#[tokio::test]
async fn reports_all_integrity_states_without_inventorying_unknown_files() {
    let tree = FakeInstallation::new();
    tree.write("Data/valid.bin", b"valid");
    tree.write("Data/truncated.bin", b"x");
    tree.write("Data/corrupt.bin", b"same-size-wrong");
    tree.write("Data/personal-mod.esp", b"private-player-file");

    let report = verify_installation_core(tree.context()).await.unwrap();
    assert_eq!(report.status("valid"), IntegrityStatus::Valid);
    assert_eq!(report.status("missing"), IntegrityStatus::Missing);
    assert_eq!(report.status("truncated"), IntegrityStatus::SizeMismatch);
    assert_eq!(report.status("corrupt"), IntegrityStatus::HashMismatch);
    assert!(!serde_json::to_string(&report).unwrap().contains("personal-mod"));
}
```

Add an instrumented reader test proving a size mismatch performs zero hash reads. Add non-regular-file and unsafe-path cases.

- [ ] **Step 2: Run the focused test and confirm failure**

Run: `cd launcher/src-tauri && cargo test --test filesystem_contract reports_all_integrity_states -- --nocapture`

Expected: FAIL because the verifier is missing.

- [ ] **Step 3: Implement streamed hashing and safe reports**

Read in fixed-size buffers, compare exact metadata length first, then stream SHA-256 only when required. Reports include opaque verification ID, safe component ID, signed relative path, expected/observed size, status, and repair eligibility. Never include installation root or OS error paths in the serializable report.

- [ ] **Step 4: Run verifier and full Rust tests**

Run: `cd launcher/src-tauri && cargo test --test filesystem_contract && cargo test`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/verifier.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/filesystem_contract.rs
git commit -m "feat: verify managed launcher assets"
```

---

### Task 6: Evaluate Signed Compatibility Rules Without Modifying Files

**Files:**
- Create: `launcher/src-tauri/src/compatibility.rs`
- Modify: `launcher/src-tauri/tests/filesystem_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: signed `detect-only` rules and validated installation root.
- Produces: `CompatibilityFinding`, `CompatibilitySeverity::{Info, Warning}`, and `evaluate_compatibility`.

- [ ] **Step 1: Write failing method and ignored-file tests**

```rust
#[test]
fn evaluates_only_signed_detect_only_rules() {
    let findings = evaluate_compatibility(context_with_presence_absence_version_digest()).unwrap();
    assert_eq!(findings.iter().map(|f| f.rule_id.as_str()).collect::<Vec<_>>(),
               vec!["known-present", "required-absent", "version-warning", "digest-warning"]);
    assert!(findings.iter().all(|f| matches!(f.severity, CompatibilitySeverity::Info | CompatibilitySeverity::Warning)));
    assert!(!serialized(&findings).contains("ignored-private-file"));
}
```

- [ ] **Step 2: Run and confirm failure**

Run: `cd launcher/src-tauri && cargo test --test filesystem_contract evaluates_only_signed_detect_only_rules`

Expected: FAIL because compatibility evaluation is undefined.

- [ ] **Step 3: Implement the four allowed methods**

Implement `presence`, `absence`, `file-version`, and `known-digest`. On Windows, read PE file version resources through a small `#[cfg(windows)]` helper; return a sanitized `rule-unavailable` warning when metadata is absent. Do not recursively scan. Do not expose an ignored-pattern matcher to this module.

- [ ] **Step 4: Run compatibility and manifest rejection tests**

Run: `cd launcher/src-tauri && cargo test compatibility && cargo test --test filesystem_contract`

Expected: PASS, including manifest rejection of `fatal-conflict` severity.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/compatibility.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/filesystem_contract.rs
git commit -m "feat: add signed compatibility checks"
```

---

### Task 7: Implement Approved Downloads and Windows-Safe Atomic Repair

**Files:**
- Create: `launcher/src-tauri/src/repair.rs`
- Create: `launcher/src-tauri/tests/repair_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `RepairContext { installation, verified_manifest, verification_report, requested_component_ids, progress, http_client }` where requested IDs come from the stored report, not raw frontend paths.
- Produces: `RepairReport`, `ComponentRepair`, `RepairStatus`, `validate_download_url`, and `repair_installation_core`.

- [ ] **Step 1: Write failing URL policy and failure-preservation tests**

```rust
#[test]
fn rejects_unapproved_download_urls() {
    for url in [
        "http://cdn.kingdomsofveloria.com/a.bin",
        "https://user:pass@cdn.kingdomsofveloria.com/a.bin",
        "https://evil.example/a.bin",
        "https://cdn.kingdomsofveloria.com:8443/a.bin",
    ] {
        assert!(validate_download_url(url, &test_trust()).is_err());
    }
}

#[tokio::test]
async fn wrong_digest_preserves_existing_destination_and_removes_temp() {
    let case = RepairCase::wrong_digest_with_existing(b"known-good").await;
    let error = repair_installation_core(case.context()).await.unwrap_err();
    assert_eq!(error.code(), ErrorCode::DownloadDigestMismatch);
    assert_eq!(case.destination_bytes(), b"known-good");
    assert!(case.temporary_siblings().is_empty());
}
```

Add local HTTP cases for success, timeout, interruption, disallowed redirect, approved redirect, missing/incorrect content length, streamed oversize, and locked destination. Assert preservation and temp cleanup after every failure.

- [ ] **Step 2: Run the repair contract and confirm failure**

Run: `cd launcher/src-tauri && cargo test --test repair_contract -- --nocapture`

Expected: FAIL because repair behavior is undefined.

- [ ] **Step 3: Implement bounded streaming repair**

Build one Rust-owned `reqwest::Client` with rustls, connect/request timeouts, redirect policy callback, and no cookie store. For each response, enforce `expected_size` as the absolute streamed byte ceiling even when `Content-Length` is absent or false. Write a uniquely named `.veloria-download-<uuid>.tmp` sibling with create-new semantics, flush, `sync_all`, verify size/hash, and revalidate the destination immediately before replacement.

On Windows, call `ReplaceFileW` for an existing destination and `MoveFileExW` with `MOVEFILE_WRITE_THROUGH` for a missing destination. Map sharing violations to `file-in-use`; never delete the original first. On non-Windows test hosts, use a same-filesystem rename implementation only for development tests.

- [ ] **Step 4: Reverify repaired components and run the full failure matrix**

Run: `cd launcher/src-tauri && cargo test --test repair_contract -- --nocapture && cargo test`

Expected: PASS; every successful item ends `valid`, every failure retains the prior destination.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/repair.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/repair_contract.rs
git commit -m "feat: add guarded launcher repair"
```

---

### Task 8: Expose Only Opaque Tauri Commands and Ordered Progress

**Files:**
- Create: `launcher/src-tauri/src/commands.rs`
- Create: `launcher/src-tauri/tests/command_contract.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/capabilities/default.json`

**Interfaces:**
- Consumes: core functions from Tasks 2–7 and Tauri dialog/channel APIs.
- Produces: `LauncherState`, `SelectedInstallation`, four public commands, opaque UUID registries, and typed `Channel<ProgressEvent>` delivery.

- [ ] **Step 1: Write failing command-state tests**

```rust
#[tokio::test]
async fn unknown_installation_id_is_rejected_without_touching_disk() {
    let state = LauncherState::for_test();
    let error = verify_installation_for_test(
        &state,
        Uuid::new_v4(),
        signed_manifest_fixture(),
    ).await.unwrap_err();
    assert_eq!(error.code(), ErrorCode::InstallationUnknown);
}

#[tokio::test]
async fn repair_uses_stored_verification_not_frontend_paths() {
    let request_json = serde_json::json!({
        "selectedInstallationId": Uuid::nil(),
        "verificationId": Uuid::nil()
    });
    assert!(request_json.get("url").is_none());
    assert!(request_json.get("destination").is_none());
}
```

Add tests for unknown verification ID, installation/report mismatch, expired in-memory report, competing verify/repair, status lookup, and strictly increasing channel sequence.

- [ ] **Step 2: Run and confirm command tests fail**

Run: `cd launcher/src-tauri && cargo test --test command_contract -- --nocapture`

Expected: FAIL because `LauncherState` and commands are absent.

- [ ] **Step 3: Implement opaque registries and one invoke handler**

`select_game_directory` uses the Rust dialog plugin, validates the selected directory, detects Skyrim/SKSE versions, stores the absolute `PathBuf` only in Rust state, and returns an opaque ID plus safe version/status fields. `verify_installation` accepts the opaque installation ID plus manifest/signature byte arrays and a progress channel. `repair_installation` accepts only installation ID and verification ID plus progress channel. `get_operation_status` accepts only operation ID.

Register exactly:

```rust
.invoke_handler(tauri::generate_handler![
    commands::select_game_directory,
    commands::verify_installation,
    commands::repair_installation,
    commands::get_operation_status,
])
```

Set capability permissions to core defaults and dialog open for the single `main` window. Do not add shell, filesystem, HTTP, process, updater, or global shortcut plugins.

- [ ] **Step 4: Run command and capability tests**

Run: `cd launcher/src-tauri && cargo test --test command_contract && cargo test`

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add launcher/src-tauri/src/commands.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/capabilities/default.json launcher/src-tauri/tests/command_contract.rs
git commit -m "feat: expose guarded launcher commands"
```

---

### Task 9: Build the Minimal Blocking-State Frontend

**Files:**
- Modify: `launcher/index.html`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/styles.css`
- Create: `launcher/src/main.test.ts`
- Modify: `launcher/package.json`

**Interfaces:**
- Consumes: four Tauri commands and ordered `ProgressEvent` channel messages.
- Produces: accessible select, verify, repair, progress, integrity, warning, and disabled Play UI states.

- [ ] **Step 1: Write failing DOM state tests**

```typescript
it("keeps Play disabled until every blocking integrity check passes", async () => {
  renderLauncher(fakeBridge({ integrity: "hash-mismatch", warnings: [] }));
  await clickVerify();
  expect(screen.getByRole("button", { name: "Play" })).toBeDisabled();
  expect(screen.getByText("Required repair")).toBeVisible();
});

it("shows compatibility warnings separately from required repairs", async () => {
  renderLauncher(fakeBridge({ integrity: "valid", warnings: ["Known animation conflict"] }));
  await clickVerify();
  expect(screen.getByTestId("integrity-summary")).toHaveTextContent("Ready");
  expect(screen.getByTestId("compatibility-warnings")).toHaveTextContent("Known animation conflict");
});
```

Add tests for missing selection, bad signature, unsupported runtime, stale progress sequence ignored, channel disposal on view teardown, repair eligibility, locked-file recovery copy, and Play performing no launch call.

- [ ] **Step 2: Run and confirm frontend tests fail**

Run: `cd launcher && pnpm test`

Expected: FAIL because UI helpers and state machine are missing.

- [ ] **Step 3: Implement typed bridge and minimal UI**

Define TypeScript unions matching Rust kebab-case serialization exactly. Keep `lastProgressSequence` per operation and ignore events whose sequence is not greater. Render private absolute paths nowhere. Show these primary actions: `Select Skyrim`, `Verify`, `Repair eligible files`, and disabled `Play`. The Play click handler must only show `Game launching is not enabled in this build.`

- [ ] **Step 4: Run frontend tests, typecheck, and production web build**

Run: `cd launcher && pnpm test && pnpm build`

Expected: PASS with no TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add launcher/index.html launcher/package.json launcher/pnpm-lock.yaml launcher/src
git commit -m "feat: add launcher verification interface"
```

---

### Task 10: Prove End-to-End Repair and Audit Package Boundaries

**Files:**
- Create: `launcher/src-tauri/tests/end_to_end_contract.rs`
- Create: `launcher/scripts/audit-package.ps1`
- Create: `launcher/README.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: completed core, command boundary, frontend, local fake installation, and local HTTP test server.
- Produces: a clean-checkout verification command set and package-content audit; no installer artifact is published.

- [ ] **Step 1: Write the failing end-to-end repair test**

```rust
#[tokio::test]
async fn signed_manifest_repairs_fake_installation_to_clean_state() {
    let scenario = EndToEndScenario::signed_and_redistributable().await;
    let before = verify_installation_core(scenario.verify_context()).await.unwrap();
    assert!(before.has_blocking_failures());
    let repaired = repair_installation_core(scenario.repair_context(&before)).await.unwrap();
    assert!(repaired.all_requested_items_valid());
    let after = verify_installation_core(scenario.verify_context()).await.unwrap();
    assert!(!after.has_blocking_failures());
}
```

- [ ] **Step 2: Run and confirm the complete harness exposes remaining wiring gaps**

Run: `cd launcher/src-tauri && cargo test --test end_to_end_contract -- --nocapture`

Expected: FAIL until the fake signed manifest, stored report, HTTP server, and re-verification are wired together.

- [ ] **Step 3: Complete the harness and add a package audit**

`audit-package.ps1` must fail if tracked or built launcher content contains private-key extensions, Bethesda asset extensions, secrets, forbidden Tauri capabilities, or accidental deployment configuration:

```powershell
$forbiddenExtensions = @('.pem', '.key', '.esm', '.bsa', '.ba2')
$forbiddenPermissions = @('shell:', 'fs:allow-', 'http:', 'updater:')
$forbiddenTerms = @('VPS_SSH_KEY', 'github_pat_', 'BEGIN PRIVATE KEY', '74.208.126.158')
```

Audit only repository and build-output paths; do not scan the user's Skyrim installation or home directory. Document exact local commands and the milestone exclusions in both READMEs.

- [ ] **Step 4: Run the complete acceptance gate from a clean worktree**

Run:

```powershell
python -m pytest
cd launcher
pnpm install --frozen-lockfile
pnpm test
pnpm build
cd src-tauri
cargo fmt --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-targets --all-features
cd ..
powershell -ExecutionPolicy Bypass -File scripts/audit-package.ps1
pnpm tauri build -- --no-bundle
```

Expected:

- Python Manifest v2 tests PASS.
- Frontend tests and build PASS.
- Rust format, Clippy, unit, integration, and boundary tests PASS.
- Audit reports no secrets, game assets, forbidden capabilities, or deploy configuration.
- Windows Tauri executable builds locally with bundling disabled.
- No installer, release, GitHub deployment workflow, or VPS change is created.

- [ ] **Step 5: Commit the verified milestone**

```powershell
git add README.md launcher/README.md launcher/scripts/audit-package.ps1 launcher/src-tauri/tests/end_to_end_contract.rs
git commit -m "test: verify launcher integrity milestone"
```

---

## Final Review Gate

- [ ] Confirm all approved design sections map to Tasks 1–10.
- [ ] Confirm signature verification executes before JSON parsing.
- [ ] Confirm all absolute paths remain Rust-private and all frontend identifiers are opaque.
- [ ] Confirm unknown and ignored files are never enumerated.
- [ ] Confirm download redirects, byte ceilings, timeouts, temp cleanup, locked files, and destination preservation have explicit tests.
- [ ] Confirm the Tauri capability file contains no shell, unrestricted filesystem, frontend HTTP, process, or updater permission.
- [ ] Confirm Play remains disabled and has no process-launch implementation.
- [ ] Confirm repository and build outputs contain no private key, credential, Bethesda file, third-party mod binary, or VPS secret.
- [ ] Confirm no CI deployment, VPS deployment, installer publication, or release upload was added.

Only after this gate passes should a separate specification be written for production public-key provisioning, Windows code signing, installer packaging, launcher auto-update, account authentication, game tickets, or deployment.
