# Kingdoms of Veloria Mandatory Launcher Updater Design

**Date:** August 3, 2026  
**Scope:** Batch 1 — readiness label correction, signed Tauri updater, and manually approved GitHub release automation  
**Repository:** `gameforgecollective/kingdoms-of-veloria`  
**Launcher:** `launcher/` (Tauri 2, Rust, TypeScript, pnpm)

## Objective

Every installed Kingdoms of Veloria launcher must check the official GitHub Release channel before account login, verification, repair, or Play. If a newer signed launcher version exists, the update is mandatory. The launcher downloads, verifies, installs, and relaunches through Tauri's updater. Unsigned, incorrectly signed, cross-origin, malformed, or mismatched releases fail closed.

Batch 1 also corrects the integrity label. The interface must never display `Ready` when SKSE or required signed SkyMP components are unavailable.

The live Fastify launcher-login and refresh routes are explicitly outside Batch 1 and remain Batch 2.

## Security Invariants

1. The updater endpoint is exactly:

   `https://github.com/gameforgecollective/kingdoms-of-veloria/releases/latest/download/latest.json`

2. Production builds accept only updater artifacts signed by the embedded Tauri updater public key.
3. The updater private key and password never enter Git, launcher assets, build logs, workflow artifacts, pull requests, or local development fixtures.
4. The private key and password exist only as protected `launcher-production` GitHub Environment secrets:
   - `TAURI_SIGNING_PRIVATE_KEY`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
5. Tauri update signature verification remains mandatory and cannot be bypassed by configuration, environment variables, frontend input, or a command-line argument.
6. The updater never accepts HTTP, redirects to an unapproved origin, a frontend-supplied URL, or a downgrade.
7. The release workflow uses least-privilege `contents: write` permission only for its release job.
8. Third-party GitHub Actions are pinned to reviewed full commit SHAs. Floating tags such as `@v4`, `@stable`, and `@v0` are prohibited in the production release workflow.
9. The release workflow never packages Bethesda files, third-party mods without redistribution permission, secrets, Electron artifacts, or private VPS material.
10. The updater release manifest (`latest.json`) and game-asset Manifest v2 are separate trust domains. Updating the launcher cannot weaken or replace game-asset signature verification.

## Key Bootstrap and Custody

The initial updater signing key pair is generated once with the current Tauri 2 CLI using `tauri signer generate`. The generated public key is committed in `tauri.conf.json`. The private key is transferred directly into the protected GitHub Environment secret and is not committed or copied into the launcher tree.

Before deleting any bootstrap copy, the owner must verify that both GitHub Environment secrets exist and preserve an offline encrypted recovery copy. Losing the private key prevents publishing compatible updates to already installed launchers. Rotating the updater key requires a separately designed transition release signed by the old key; silent key replacement is prohibited.

The existing Ed25519 development key used by the offline game-asset manifest is not reused for launcher updates.

## Runtime Update Gate

### Startup order

1. Render the launcher shell in `Checking for launcher updates` state.
2. Disable account login, Select Skyrim, Verify, Repair, and Play.
3. Ask Tauri's updater plugin to check the fixed GitHub Release endpoint with a bounded timeout.
4. If no update exists, mark the update gate `Current` and enable the normal launcher flow.
5. If an update exists, show its authenticated version and begin the mandatory download automatically.
6. Display download progress without exposing filesystem paths or response bodies.
7. Tauri verifies the downloaded update signature before installation.
8. Install using Windows passive mode and relaunch the launcher.

### Failure behavior

- If the update check cannot complete, the screen shows `Update check failed — Retry`; all operational controls remain disabled.
- If metadata is malformed, the release target is missing, the signature is invalid, or installation fails, the launcher shows a safe generic error and remains locked.
- The frontend receives no download URL, signature, filesystem destination, or private updater state.
- There is no `Skip`, `Later`, offline bypass, downgrade, or developer override in packaged builds.
- Development tests use an injected inert updater adapter and never contact GitHub or install a process update.

## Tauri Integration

Batch 1 adds the official Tauri 2 updater and process plugins. The updater plugin is registered only for desktop builds. Required capabilities are limited to the updater check/download/install workflow and relaunch. Shell execution, arbitrary process spawning from the frontend, generic HTTP access, and filesystem updater permissions remain prohibited.

`tauri.conf.json` includes:

- the real GitHub `latest.json` endpoint;
- the generated updater public key;
- `bundle.createUpdaterArtifacts: true`;
- Windows passive update installation;
- no insecure transport option.

The frontend accesses a narrow update coordinator rather than calling arbitrary updater URLs. Startup state is represented as a closed enum such as `checking`, `current`, `downloading`, `installing`, and `blocked`.

## Readiness Label Correction

The current interface computes file-integrity success separately from client readiness. Batch 1 preserves that distinction but removes the misleading label.

- `Ready` is displayed only when the signed integrity report is valid **and** `skseReady` and `skympReady` are both true.
- A valid empty development manifest displays `Client Not Ready`, not `Ready`.
- Missing signed SkyMP contract entries display `Client Not Ready` with the existing blocking explanation.
- A hash or size failure displays `Required Repair` when safely repairable.
- Account readiness does not change the integrity label; it remains a separate gate for Play.

## GitHub Release Workflow

The workflow is manually triggered with a requested semantic-version release tag. The `publish-release` job targets the protected `launcher-production` Environment, which requires an approved reviewer before the job can access signing secrets or publish a release.

The workflow performs these ordered gates:

1. Validate the tag format and require it to equal `v` plus the versions in:
   - `launcher/package.json`
   - `launcher/src-tauri/Cargo.toml`
   - `launcher/src-tauri/tauri.conf.json`
2. Check out the exact selected commit.
3. Install the pinned Node, pnpm, and Rust toolchains.
4. Run `pnpm install --frozen-lockfile` in `launcher/`.
5. Run frontend tests and production build.
6. Run Rust formatting, strict Clippy, and all individual integration-test targets.
7. Run `launcher/scripts/audit-installer.ps1`.
8. Build signed NSIS updater artifacts using the protected signing secrets.
9. Generate and validate `latest.json` with a `windows-x86_64` entry containing the artifact URL and exact generated signature contents.
10. Create the GitHub Release and upload the installer, updater bundle, signature, checksum, and `latest.json` only after every gate passes.

The release job is not triggered by ordinary pushes or pull requests. Failed or cancelled builds publish nothing. A repeated tag must fail rather than overwrite an existing release.

## Repository and Release Audit

The existing installer audit is extended to require:

- updater and process plugin registration;
- the exact approved GitHub updater endpoint;
- updater artifact creation enabled;
- no insecure transport flag;
- no placeholder updater public key;
- no updater private key or password markers;
- no floating action references in the release workflow;
- no Electron `.asar` or Electron runtime artifacts;
- aligned launcher versions.

The workflow itself validates the created `latest.json`, checks that its version matches the release tag, verifies the Windows URL points to the same GitHub Release, and confirms the signature is non-empty.

## Testing Strategy

### Frontend tests

- startup controls remain locked during update checking;
- no-update result unlocks the normal flow;
- available update immediately begins mandatory installation;
- progress is rendered monotonically;
- check, download, signature, or installation failures remain blocked and expose Retry only;
- readiness label is `Client Not Ready` for an empty signed manifest or missing SkyMP requirements.

### Rust and configuration tests

- the updater endpoint is the exact approved HTTPS GitHub URL;
- production configuration contains a non-placeholder public key;
- updater artifacts are enabled;
- required plugin permissions are present while shell, generic HTTP, and generic filesystem permissions remain absent;
- release tag and all package versions match;
- update metadata fixtures reject unsupported targets, invalid versions, missing signatures, and foreign artifact origins.

### Release dry run

Before the first production release, a temporary prerelease tag is built through the protected Environment. The resulting installer and `latest.json` are inspected without installing over the only working launcher copy. A disposable installation of the previous version must detect, authenticate, install, and relaunch into the prerelease version before the production channel is enabled.

## Deliverables

Batch 1 is complete when the repository contains:

- corrected readiness labels and tests;
- official Tauri updater/process dependencies and minimal capabilities;
- mandatory startup update coordinator and progress UI;
- a real embedded updater public key;
- signed updater artifact configuration;
- a SHA-pinned, manually approved GitHub release workflow;
- extended security audits and documentation;
- a successful protected prerelease dry run.

Batch 1 does not claim live account login, production game-asset availability, or SkyMP connectivity. Those remain gated on Batch 2 backend deployment and subsequent two-client validation.
