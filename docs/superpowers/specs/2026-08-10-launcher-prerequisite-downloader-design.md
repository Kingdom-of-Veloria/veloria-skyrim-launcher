# Launcher Prerequisite Downloader and Reliable Scanning Design

**Date:** 2026-08-10
**Status:** Approved for implementation planning
**Target:** Kingdoms of Veloria Local Staff Test Launcher

## Purpose

Make the launcher capable of guiding a staff tester from an installed or missing Skyrim client to a correctly detected Veloria test installation without hiding failures behind a stuck progress bar. The launcher must distinguish third-party prerequisites from Veloria-managed files, keep ordinary scans read-only, and never erase a previous successful result merely because a new verification attempt fails.

## Confirmed Existing Failure

The current verification command emits `Scanning 0%` before loading the signed manifest from the separately started local artifact service. When that service is offline or the manifest is rejected, verification exits before hashing any files. The UI then leaves the last progress event visible, making the operation look stuck at zero. The current `SKSE + SkyMP` gate also combines multiple prerequisites and cannot identify which individual component is missing.

The normal verification path does not intentionally modify game files. Only the explicit repair operation may write managed files. The apparent reset is a presentation-state problem: the UI clears current operation state before a replacement result exists.

## Security and Distribution Boundaries

1. Bethesda game files are never hosted, copied, repaired, or redistributed by Veloria.
2. `Install Skyrim` opens the official Steam client or Steam store flow for Skyrim Special Edition. Target 1 supports Steam runtime `1.6.1170`.
3. Third-party prerequisites are automatically downloaded only when their exact license and distribution terms permit Veloria redistribution.
4. Nexus-hosted packages that require Nexus interaction open their official Nexus/Vortex flow. The launcher detects the completed Vortex deployment afterward.
5. Veloria's SkyMP client build may be downloaded automatically only from an allow-listed HTTPS origin using a signed manifest. Its corresponding source revision and required open-source notices must be published with the release.
6. Veloria-owned files remain the only files eligible for automatic repair unless a signed manifest explicitly identifies a third-party artifact with documented redistribution permission.
7. Downloads use bounded streaming, a temporary sibling file or staging directory, hash and size verification, and atomic promotion. A failed download never replaces the last valid file.

## Readiness Gates

Replace the combined prerequisite gate with independently actionable gates:

1. Skyrim runtime `1.6.1170`
2. SKSE `2.2.6`
3. Address Library for SKSE Plugins, All in One `1.6.x`
4. SSE Engine Fixes
5. Skyrim Platform `2.9.0` Anniversary Edition
6. Veloria-compatible SkyMP client
7. SkyMP client settings
8. Open Cities and required plugin ordering
9. Veloria bridge integrity

Each gate reports one of: `checking`, `ready`, `missing`, `incompatible`, `order_invalid`, `download_available`, `manual_install_required`, or `failed`. A gate includes a stable safe reason code and an appropriate action such as `Install`, `Open Official Page`, `Locate`, or `Scan Again`.

## Separate Operations

### Select Skyrim

The tester chooses the Skyrim installation directory. The launcher validates `SkyrimSE.exe`, stores only an opaque in-memory installation identifier, and immediately performs a prerequisite scan. Direct and Vortex-deployed installations are supported. Mod Organizer 2 remains explicitly unsupported for Target 1.

### Scan Installed Files

This operation is offline, read-only, and independent of the backend and signed Veloria manifest. It checks the selected game directory and the Vortex plugin list. It never downloads, repairs, replaces, deletes, or rewrites files. It may be run manually at any time, including while the local server stack is offline.

### Install Prerequisites

The launcher presents an ordered installation assistant:

- Skyrim: open the official Steam install flow.
- SKSE: open or download only through an approved official distribution path matching runtime `1.6.1170`.
- Address Library, SSE Engine Fixes, and Skyrim Platform: open their official Nexus/Vortex installation flow unless redistribution permission is documented.
- Veloria-compatible SkyMP client: download the signed Veloria build, verify it, stage it, and atomically install the approved plugin and settings files.

After each external installer or download finishes, the launcher offers `Scan Again`; it does not assume success.

### Verify Veloria Files

This operation loads and authenticates the signed Veloria manifest, then hashes only its managed assets. It is separate from prerequisite scanning. If the local artifact service is unavailable or the manifest is rejected, the prerequisite results remain visible and the Veloria gate reports a terminal, retryable failure.

### Repair Veloria Files

Repair is never implicit. It is enabled only after a successful signed-manifest verification identifies an eligible managed asset. The user must press `Repair Veloria Files`. On completion, the launcher verifies the repaired assets again.

## Progress and State Retention

1. Each operation owns a fresh monotonic progress sequence.
2. Prerequisite scanning reports actual completed checks over the known gate count.
3. Manifest acquisition uses `Preparing verification` or an indeterminate indicator rather than claiming file-scan progress.
4. Hashing reports completed managed assets over the authenticated asset count.
5. Downloading reports verified byte progress when the response provides a bounded size; otherwise it uses an indeterminate indicator with a byte ceiling enforced natively.
6. Terminal states are `complete`, `failed`, or `cancelled`. The interface never leaves an abandoned operation labeled `checking`.
7. Starting a new operation does not discard the last successful prerequisite or integrity result. A new result replaces the previous result only after completion.
8. Failure displays a stable safe message and `Retry`; it does not expose URLs, local paths, signatures, tokens, or raw server responses.

## Interface Changes

The Realm Readiness panel keeps the approved visual style while adding:

- `Install Skyrim` when no valid runtime is selected;
- `Install Prerequisites` when one or more supported dependencies are missing;
- `Scan Installed Files`, always available after selecting Skyrim;
- `Verify Veloria Files`, available independently of prerequisite scanning;
- `Repair Veloria Files`, enabled only for authenticated eligible assets;
- expandable component rows with version, state, safe reason, and next action;
- a terminal progress label that clearly distinguishes scanning, manifest preparation, hashing, downloading, staging, and verification.

The Play gate remains fail-closed until all required prerequisite gates, Veloria integrity, account state, local stack readiness, and game-link requirements pass.

## Failure Handling

- Backend offline: prerequisite scanning remains functional; account, Veloria verification, and Play remain blocked.
- Artifact service offline: the Veloria gate becomes `failed` with `Retry`; prerequisite results remain intact.
- Invalid or expired manifest: no asset is trusted or modified; the gate reports `manifest_rejected`.
- Interrupted or corrupt download: remove the temporary artifact, retain the last valid installation, and report `download_failed` or `digest_mismatch`.
- Incorrect third-party version: report the observed component as incompatible and open only the matching official installation path.
- Vortex deployment not yet complete: retain `missing` and allow repeated manual scans.
- Unsupported MO2 deployment: report the existing Target 1 limitation without treating it as ordinary missing files.

## Testing and Acceptance

Implementation uses test-driven development and must prove:

1. An offline artifact service cannot leave progress stuck at zero.
2. A rejected manifest produces a terminal retryable failure and preserves prerequisite results.
3. A read-only prerequisite scan never changes file content, timestamps, or directory entries.
4. Repeated scans detect files installed after the launcher started.
5. Individual gates identify the exact missing or incompatible component.
6. Progress is monotonic and reaches a terminal state for success and every failure path.
7. Starting or failing a scan retains the last completed result until replacement succeeds.
8. Normal scanning never invokes repair.
9. Download validation rejects foreign origins, redirects to foreign origins, oversized streams, wrong hashes, wrong sizes, unexpected archive entries, and path traversal.
10. Interrupted downloads preserve the previous valid client.
11. The SkyMP package exposes its corresponding source revision and open-source notices.
12. The full launcher TypeScript, Rust, package audit, and clean installer gates pass before producing a replacement staff installer.

## Out of Scope

- Redistributing Skyrim or Bethesda content.
- Automating Nexus authentication or bypassing Nexus/Vortex download rules.
- Mod Organizer 2 virtual-filesystem support.
- A production or public launcher profile.
- Replacing SkyMP with a new multiplayer engine.
- Starting or administering the backend stack from the launcher.
