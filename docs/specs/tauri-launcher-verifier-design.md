# Kingdoms of Veloria Tauri Launcher Verifier Design

## Purpose

Build a Windows-first Tauri 2 launcher foundation that verifies the signed Manifest v2 contract, detects known compatibility concerns, and atomically repairs only legally redistributable managed assets. This milestone proves local integrity behavior. It does not add account login, game tickets, automatic launcher updates, mod browsing, VPS deployment, or public SkyMP connectivity.

## Technology and Runtime

- Tauri 2 desktop shell.
- Rust core with a Vanilla TypeScript frontend.
- Windows is the first supported launcher platform.
- Skyrim runtime target: `1.6.1170.0`.
- SKSE runtime target: `2.2.6`.
- Manifest schema: signed Veloria Manifest v2.
- Cryptographic signature: detached Ed25519.
- Asset digest: streamed SHA-256.

The Tauri application follows the current two-part project structure documented at <https://v2.tauri.app/start/project-structure/>. Rust commands are registered through one invoke handler as documented at <https://v2.tauri.app/develop/calling-rust/>.

## Project Structure

```text
launcher/
├── package.json
├── index.html
├── src/
│   ├── main.ts
│   ├── styles.css
│   └── types.ts
└── src-tauri/
    ├── Cargo.toml
    ├── tauri.conf.json
    ├── capabilities/
    │   └── default.json
    └── src/
        ├── main.rs
        ├── lib.rs
        ├── commands.rs
        ├── manifest.rs
        ├── verifier.rs
        ├── compatibility.rs
        ├── repair.rs
        ├── paths.rs
        ├── progress.rs
        └── error.rs
```

`main.rs` delegates to `lib.rs` and contains no business logic. Each Rust module has one responsibility and is testable without a running webview.

## Trust Boundaries

### Trusted after verification

- A Manifest v2 payload whose detached Ed25519 signature verifies against the public key pinned in the compiled launcher.
- The explicitly selected Skyrim installation root after path validation.
- Local files proven to remain under an approved managed root after canonicalization.

### Never trusted directly

- Manifest URLs, destinations, sizes, hashes, policies, or messages before signature verification.
- Frontend-provided filesystem paths beyond the selected installation root.
- Redirect targets or response metadata from download servers.
- Symlinks, junctions, or reparse points that escape an approved root.
- Unknown files in a player's Skyrim installation.
- The presence of a file hash as proof that a client is cheat-free.

The manifest is an integrity and compatibility contract, not an anti-cheat authority.

## Manifest Loading

`manifest.rs` parses the canonical JSON only after detached-signature verification. It requires exact schema version `2.0.0` and validates every field used by the launcher.

The compiled launcher pins:

- The production Ed25519 public key.
- The accepted signing-key identifier.
- The allowed manifest schema versions.
- The allowed HTTPS download hostnames.

The test build uses an explicit test public key that cannot validate production manifests. Private signing keys never enter the launcher repository or build output.

The loader rejects:

- Missing, malformed, or invalid signatures.
- Unsupported schema or launcher versions.
- Expired manifests.
- Unsupported Skyrim or SKSE versions.
- Duplicate component identifiers or case-insensitive destination paths.
- Unsafe destinations or policy combinations.
- Non-HTTPS downloads, embedded URL credentials, non-default ports unless approved, and unapproved hostnames.

## Filesystem Safety

`paths.rs` applies the same path rules as the Python generator and adds Windows runtime checks.

- Manifest paths are relative and use forward slashes.
- Absolute paths, drive prefixes, UNC paths, empty segments, `.` segments, `..` segments, NUL bytes, and alternate data stream syntax are rejected.
- The selected Skyrim root and every parent traversed for a managed destination are checked for escaping links or reparse points.
- Canonical destinations must remain beneath the approved managed root.
- Case-insensitive collisions are rejected.
- A managed-strict destination always overrides an ignored pattern; the manifest is rejected if an ignored pattern would shadow it.

The frontend never receives a general-purpose write command. It passes a selected installation identifier to narrow Rust commands; Rust owns destination calculation.

## Verification Engine

`verifier.rs` processes only the signed manifest's explicit `managed-strict` entries.

For each managed asset:

1. Validate and resolve the destination.
2. Report `missing` when no regular file exists.
3. Compare exact byte size.
4. Stream SHA-256 only when size matches or when a diagnostic digest is required.
5. Report `valid`, `missing`, `size-mismatch`, `hash-mismatch`, or `unsafe-path`.

The verifier does not recursively enumerate the game directory and does not classify arbitrary files as extraneous.

Verification returns a structured report containing component IDs, safe relative paths for reviewed components, expected and observed sizes, integrity status, and repair eligibility. It excludes tickets, access tokens, account identifiers, unknown filenames, full mod lists, database information, and private filesystem paths from logs and telemetry.

## Compatibility Evaluation

`compatibility.rs` evaluates only signed `detect-only` rules.

- Supported detection methods are presence, absence, file version, and known digest.
- Information and warning rules never modify files.
- Fatal-conflict rules remain unsupported in the first implementation and cause manifest rejection rather than silently blocking a player.
- Player messages and official help links come from the verified manifest.
- Reviewed ignored patterns are not scanned, inventoried, hashed, or reported.

Compatibility results are separate from integrity failures so the UI cannot confuse a warning with a required repair.

## Repair Pipeline

`repair.rs` accepts only repairable items from a completed verification report. It does not accept arbitrary frontend URLs or destination paths.

For each asset:

1. Revalidate the signed manifest entry and destination.
2. Require `managed-strict`, `auto_repair: true`, an approved redistribution classification, and an approved HTTPS hostname.
3. Create a uniquely named temporary file beside the destination.
4. Download with explicit connect, request, and total-operation timeouts.
5. Reject unsupported redirects; every allowed redirect is revalidated against the hostname allow-list and HTTPS policy.
6. Enforce the expected byte-size ceiling while streaming.
7. Flush and sync the temporary file.
8. Verify exact size and SHA-256.
9. Preserve the existing destination until verification succeeds.
10. Replace the destination atomically where Windows permits.
11. Remove temporary files on every failure path.
12. Re-run verification for the repaired component.

If Windows locks an existing file, repair returns `restart-required` or `file-in-use`; it does not force-delete, terminate unrelated processes, or leave a partial replacement.

Bethesda masters, paid content, and third-party files without explicit redistribution permission are never repairable.

## Concurrency and Progress

Only one verify or repair operation may run at a time. Rust owns an operation lock and returns `operation-in-progress` for competing commands.

Heavy work runs asynchronously away from the UI thread. Progress uses a typed, monotonically increasing sequence number so the frontend can ignore stale or out-of-order messages. The initial event contract contains:

- Operation identifier.
- Sequence number.
- Phase: loading, verifying-signature, scanning, hashing, downloading, replacing, complete, or failed.
- Current reviewed component ID when applicable.
- Completed and total item counts.
- Downloaded and expected byte counts when applicable.
- Safe status code and player-facing message.

The frontend unregisters event listeners when its view is destroyed. If ordered high-volume download progress proves unreliable through events, the implementation uses a Tauri channel rather than assuming async event order.

## Tauri Command Surface

The first milestone exposes only narrow commands:

- `select_game_directory() -> SelectedInstallation`
- `verify_installation(selected_installation_id, manifest_bytes, signature_bytes) -> VerificationReport`
- `repair_installation(selected_installation_id, verification_id) -> RepairReport`
- `get_operation_status(operation_id) -> OperationStatus`

Frontend input never supplies download URLs, individual destinations, shell commands, executable names, or arbitrary write content. Command arguments and return values are serializable owned types. All commands are registered in one Tauri invoke handler.

Tauri capabilities permit only the APIs required by the main launcher window. Shell execution, unrestricted filesystem access, and global HTTP access are not enabled for the frontend.

## Minimal Frontend

The Vanilla TypeScript interface provides:

- Select Skyrim installation.
- Display detected Skyrim and SKSE versions.
- Verify installation.
- Display required integrity failures separately from compatibility warnings.
- Repair eligible files.
- Show current phase and progress.
- Keep Play disabled until the signature, runtime, and every required managed asset pass.

Play does not start Skyrim in this milestone. Login, game-ticket acquisition, character selection, auto-update, mod browsing, Discord presence, and visual-pack management are deferred.

## Errors and Recovery

Rust uses stable error codes with sanitized messages. Internal error chains may be written to local diagnostic logs only after removing secrets and private paths.

Primary error groups:

- Manifest signature/schema/expiry failure.
- Unsupported runtime.
- Unsafe path or reparse point.
- Missing or mismatched managed asset.
- Download policy, timeout, size, or digest failure.
- Locked destination or failed atomic replacement.
- Operation already active.
- Cancelled operation.

An unsuccessful repair leaves the prior destination unchanged and removes its temporary file.

## Testing

### Rust unit tests

- Valid and modified Ed25519 payloads.
- Unsupported key and schema identifiers.
- Every forbidden path form, case collision, alternate data stream, and ignored-pattern overlap.
- Streamed SHA-256 and size-first behavior.
- All integrity statuses.
- Detect-only methods and ignored behavior.
- URL hostname, scheme, credential, port, and redirect rules.
- Progress sequence monotonicity and operation locking.

### Integration tests

- Temporary fake Skyrim trees with valid, missing, truncated, oversized, and corrupted files.
- Local HTTP test server covering success, interruption, timeout, redirect, incorrect length, oversized response, and wrong digest.
- Existing destination preservation after every failed repair stage.
- Successful atomic replacement followed by clean re-verification.
- Escaping symlink tests on supported systems and Windows reparse-point coverage where the test environment permits creation.

### Tauri boundary tests

- Every command rejects unknown installation identifiers.
- The frontend cannot choose an arbitrary destination or URL.
- Competing operations are rejected.
- Progress listeners are registered and cleaned up correctly.
- Play remains disabled for every blocking verification state.

## Acceptance Criteria

- Rust tests and frontend tests pass from a clean checkout.
- A safe fake installation can be verified and repaired end to end.
- A modified manifest, signature, or managed asset is detected.
- Failed downloads never replace a valid or existing destination.
- Unknown and ignored player files are not inventoried or reported.
- No private signing key, Bethesda file, third-party mod binary, ticket, credential, or VPS secret is tracked or packaged.
- The Tauri capability audit shows no frontend shell permission or unrestricted filesystem/network permission.
- The launcher package builds on Windows, but no installer is released or deployed until a separate packaging and code-signing gate is approved.

## Delivery Order

1. Scaffold the minimal Tauri 2 and Vanilla TypeScript project.
2. Implement manifest models, detached signature verification, and strict schema checks test-first.
3. Implement path safety and managed-asset verification test-first.
4. Implement compatibility evaluation test-first.
5. Implement download policy and atomic repair test-first.
6. Add narrow Tauri commands, typed progress, and operation locking.
7. Build the minimal frontend and frontend tests.
8. Run Rust, frontend, integration, capability, secret, package-content, and Windows build checks.
9. Keep deployment disabled and request a separate review for packaging, signing, CI, and release distribution.
