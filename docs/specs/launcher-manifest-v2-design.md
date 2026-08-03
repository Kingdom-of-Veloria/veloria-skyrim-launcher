# Kingdoms of Veloria Launcher Manifest v2 Design

## Purpose

The Veloria launcher uses a signed manifest to verify and repair the files that Veloria is legally permitted to distribute, warn about known compatibility conflicts, and leave permitted visual customization alone. The manifest is an integrity and compatibility mechanism. It is not an anti-cheat guarantee and does not expose SkyMP profile identifiers or internal service credentials.

## Supported Runtime

- Skyrim Special Edition/Anniversary Edition runtime: `1.6.1170.0`
- SKSE runtime: `2.2.6`
- SkyMP staging endpoint: `74.208.126.158:7777`
- Authentication: the launcher requests a short-lived ticket from `https://account.kingdomsofveloria.com/auth/game-ticket`
- Identity boundary: `skymp_profile_id` remains server-side and never appears in the manifest or launcher storage

The server address and public authentication endpoint are configuration values. Internal Fastify addresses, database details, and service secrets must never be present in the manifest.

## Policy Model

### managed-strict

Use only for Veloria-owned files or third-party files with explicit redistribution permission.

- Verify exact file size and SHA-256 digest.
- Block Play when a required file is missing or mismatched.
- Repair only from an approved HTTPS source.
- Write repairs atomically by downloading to a temporary file, verifying it, then replacing the destination.
- Never repair Bethesda game masters, paid content, or third-party files without redistribution permission.

### detect-only

Use for known compatibility conflicts and third-party requirements that Veloria cannot redistribute.

- Detect presence, absence, version, or a known digest when available.
- Show a clear warning and official installation or removal guidance.
- Do not modify or delete the file.
- Do not block Play unless a later, separately approved policy explicitly marks the conflict as fatal.
- Telemetry is opt-in and reports only a rule identifier, result code, launcher version, and manifest version. It never uploads full paths, arbitrary filenames, hashes of unknown files, or a complete mod list.

### ignored

Use for approved visual-only customization areas.

- Do not hash, inventory, repair, block, or report matching files.
- Patterns must be narrowly scoped to reviewed locations.
- An ignored pattern cannot override a managed-strict destination.

## Manifest Envelope

The generated manifest contains:

- Schema version and unique release identifier.
- Generation timestamp in UTC.
- Expiration timestamp in UTC for cached-manifest fallback.
- Minimum supported launcher version.
- Supported Skyrim and SKSE versions.
- Public game host and port.
- Public HTTPS ticket endpoint.
- Signing-key identifier.
- Policy defaults.
- Managed assets.
- Compatibility rules.
- Ignored patterns.

The manifest is distributed with a detached Ed25519 signature. The corresponding public key is pinned in the launcher. The launcher verifies the signature before trusting URLs, paths, policies, or hashes.

## Managed Asset Contract

Every managed asset contains:

- Stable component identifier.
- Human-readable name and component version.
- Normalized path relative to the managed game/profile root.
- Policy value of `managed-strict`.
- Required flag.
- Exact byte size.
- Complete lowercase 64-character SHA-256 digest.
- Approved HTTPS download URL.
- Redistribution classification and license reference.
- Optional restart requirement.

The generator fails if a managed asset is missing, its digest is malformed, its size does not match, its source is not HTTPS, or its redistribution metadata is absent.

## Compatibility Rule Contract

Every detect-only rule contains:

- Stable rule identifier.
- Human-readable component name.
- One or more normalized paths or narrowly scoped patterns.
- Detection method: presence, absence, file version, or known digest.
- Severity: information, warning, or fatal-conflict.
- Player-facing explanation.
- Official help or download URL when applicable.

The initial release uses information and warning severities. A fatal-conflict rule requires separate approval and evidence that connecting would damage the client or server state.

## Path Safety

The generator and launcher both enforce the same path rules:

- Paths are relative and use forward slashes in the manifest.
- Absolute paths, drive prefixes, UNC paths, empty segments, and `..` are rejected.
- Destinations must remain beneath an explicitly configured managed root after canonicalization.
- Case-insensitive duplicate destinations are rejected for Windows.
- Symlinks and reparse points that escape the managed root are rejected.
- Ignored patterns cannot match or shadow managed-strict files.

Example SKSE destinations begin with `Data/SKSE/Plugins/`, not `SKSE/Plugins/` at the game root.

## Generator Inputs and Outputs

The Python generator receives a reviewed release-definition file and a staging directory. Policy assignment is explicit by component or narrowly scoped rule; it is not inferred broadly from file extensions.

Outputs:

- Canonical UTF-8 `manifest.json` with deterministic key ordering and no insignificant whitespace.
- Detached `manifest.json.sig` Ed25519 signature.
- Human-readable generation report listing included components and validation results.

Private signing keys are supplied by the CI secret store and are never written into the repository, manifest, logs, or build artifacts.

## Launcher Verification Flow

1. Download the manifest and detached signature over HTTPS.
2. Verify the signature using the pinned public key.
3. Validate the schema and supported launcher version.
4. Detect the installed Skyrim and SKSE versions.
5. Verify managed-strict assets using size-first checks followed by SHA-256 when needed.
6. Evaluate compatibility rules and show actionable warnings.
7. Exclude reviewed ignored patterns from all inspection.
8. Repair eligible managed assets atomically.
9. Re-run verification.
10. Enable Play only when the signed manifest, required runtime, and all required managed assets pass.
11. Request a short-lived game ticket immediately before launch; do not store the ticket beyond the launch session.

## Failure Behavior

- Invalid or unsigned manifest: block update and Play, retain the last verified manifest, and display a security error.
- Network failure: allow use of the last verified unexpired manifest only when all required files still pass.
- Hash mismatch: quarantine the temporary download, preserve the existing file until a replacement verifies, and offer repair.
- Unauthorized redistribution metadata: fail manifest generation.
- Unsupported game or SKSE version: block Play and provide repair instructions without redistributing Bethesda files.
- Compatibility warning: explain the issue and allow the player to continue unless the rule is an approved fatal conflict.

## Privacy and Logging

Local logs contain component IDs, result codes, and safe error messages. Secrets, tickets, access tokens, account identifiers, arbitrary player filenames, and complete mod inventories are redacted or omitted. Optional telemetry requires affirmative consent and follows the detect-only minimum-data contract.

## Testing and Acceptance

The generator must have automated tests for deterministic output, real SHA-256 generation, malformed definitions, unsafe paths, case collisions, missing license metadata, ignored-pattern overlap, and signing/verification failure.

The launcher acceptance suite must prove:

- A valid signed manifest enables verification.
- Any manifest modification invalidates the signature.
- Missing or changed managed files block Play and can be repaired when legally distributable.
- Detect-only files generate warnings without modification.
- Ignored visual files are neither inventoried nor reported.
- Path traversal and escaping reparse points are rejected.
- Tickets and server-side profile identifiers never enter manifest or diagnostic output.

## Delivery Sequence

1. Implement and test the Python manifest generator and detached signing workflow.
2. Generate a manifest from real, legally reviewed staging assets.
3. Implement the Rust/Tauri parser and verifier against the frozen v2 contract.
4. Add atomic repair and official-source guidance.
5. Add opt-in minimum-data diagnostics.
6. Integrate ticket acquisition and SkyMP launch only after the two-client server handshake is verified.
