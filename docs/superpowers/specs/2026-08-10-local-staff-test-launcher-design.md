# Target 1 Local Staff Test Launcher Design

**Status:** Approved design, pending implementation plan

**Date:** 2026-08-10

**Target:** Windows, Tauri 2, direct or Vortex-deployed Skyrim installations

**Base:** Existing `launcher/` application and staff-alpha tooling

## Objective

Turn the existing secure launcher foundation into a playable local staff-test launcher without creating a second launcher codebase or weakening the production trust model. The launcher verifies a separately started loopback staff-alpha stack, audits manually installed third-party prerequisites, installs only Veloria-owned files, launches root-level `skse64_loader.exe`, and approves a single-use in-game link code through an authenticated launcher session.

This target proves the local client launch and pairing pipeline. It does not prove two-PC network behavior, authorize production, distribute third-party mods, or replace the supervised physical playtest.

## Approved visual source

The recovered wallpaper and layout screenshot supplied by the project owner are the visual source of truth.

- Wallpaper source SHA-256: `3e7a63036dbc1eded5dd6def95f0dc41ee134e2e8b95405b8abe6dc3d939f288`
- Wallpaper source byte length: `2728524`
- Implementation target: `launcher/src/assets/veloria-local-test-wallpaper.png`
- Asset handling: preserve the original PNG bytes without recompression.
- Composition: wallpaper-first, compact top-left branding and local-server status, center-right Realm Readiness panel, far-right account and local-world cards, and a bottom-right Play gate.

The user-approved screenshot supersedes the denser exploratory Command Center mockup.

## Security and authority boundaries

### Local-only profile

The launcher extends the existing Tauri application with a compile-time Local Staff Test profile. It is visually and cryptographically distinct from production.

- The profile label is `LOCAL STAFF TEST`.
- HTTP and WebSocket targets must resolve to loopback (`127.0.0.1`, `[::1]`, or `localhost`) after URL parsing.
- Redirects to non-loopback origins are rejected.
- Arbitrary endpoint entry is not exposed in the interface.
- The profile has an explicit UTC expiry and fails closed after expiry.
- The build contains no production endpoint, production credential, or production signing key.

### Ephemeral signing capsule

Every Local Staff Test build uses a build-specific Ed25519 signing capsule.

1. An operator tool generates an ephemeral private/public key pair outside tracked source.
2. It packages the exact Veloria-owned client files and creates Manifest v2 metadata.
3. It signs the manifest and package metadata.
4. It embeds only the matching public key and release descriptor into that launcher build.
5. It verifies the complete output before reporting success.
6. It deletes the private key after the build.

The local profile never disables signature checks and never trusts the repository's unsigned test package merely because it is local. The generated installer remains an unsigned Windows test installer unless a separately approved binary-signing ceremony occurs; manifest signing and Windows Authenticode signing are separate trust layers.

### Third-party ownership boundary

The launcher never downloads, installs, repairs, deletes, or redistributes third-party files. It performs read-only checks for:

- approved Skyrim SE/AE runtime;
- root-level `skse64_loader.exe` and compatible SKSE runtime;
- approved SkyMP prerequisite files;
- `Open Cities Skyrim.esp`;
- approved enabled plugin order and other required detect-only profile entries.

Third-party checks use filenames, compatible version metadata, and approved plugin-order rules. Hashes are enforced only when the project has a lawful, version-specific approved hash source. A missing or unsupported prerequisite produces a manual remediation message.

The launcher supports direct installations and files deployed into the real game directory by Vortex. Mod Organizer 2 virtual filesystems and MO2-mediated launching are out of scope and receive the explicit message: `Not supported in Target 1 — use a direct or Vortex deployment.`

### Credentials and game admission

- The existing deterministic canary seed is not a login mechanism: its `local-rehearsal-no-login` sentinel hashes remain unusable.
- A separate operator-only local provisioning command activates at most the two synthetic staff identities for Target 1. It reads each password through a no-echo secure console prompt, applies the existing backend password policy and Argon2id hashing service, persists only the hash, and records no password or hash in evidence.
- Provisioning is restricted to the exact local staff-alpha database and synthetic identities; it refuses production-like database names, remote database hosts, arbitrary account IDs, redirected input, and non-interactive plaintext arguments.
- Passwords are passed only to the authenticated account request and immediately cleared from UI state.
- Remembered refresh credentials use Windows Credential Manager and the existing expiry policy.
- No password, refresh credential, internal ticket, raw pairing code, HMAC value, or connection string is written to launcher files, Skyrim files, command-line arguments, evidence, or logs.
- A single-use game-link credential may exist transiently in process memory during exchange.
- Skyrim displays the user code; the authenticated launcher submits it; the backend atomically consumes the associated admission ticket once.
- The client never chooses a durable idempotency identity for economy or inventory mutations.

### Process boundary

The launcher starts only the verified root-level `skse64_loader.exe` using a direct process API. It does not invoke `cmd.exe`, PowerShell, a shell string, DLL injection, or an arbitrary executable. Secrets and admission tickets are never command-line arguments.

## Components

### Local test release descriptor

A strict descriptor supplies the profile label, loopback API origin, loopback WebSocket origin, release expiry, manifest location, expected public key, and package identity. Rust validates it before any network or repair operation. Invalid, expired, non-loopback, unknown-field, or mismatched descriptors fail closed with stable sanitized errors.

### Prerequisite inspector

The inspector returns structured gate results without mutating the installation. Each result contains:

- stable component identifier;
- `ready`, `missing`, `incompatible`, `order_invalid`, or `unsupported_manager` state;
- sanitized summary;
- approved manual remediation label;
- no raw absolute path.

Filesystem resolution remains behind a provider interface so a future MO2 provider can be added without changing authentication, manifest, repair, or launch code. Target 1 ships only the direct/Vortex provider.

### Local stack readiness probe

The launcher checks the separately started backend and SkyMP-facing readiness surfaces. It does not start Docker, MariaDB, Redis, Node, or SkyMP processes.

The visible result is limited to `online`, `not_ready`, `unavailable`, or `profile_expired`. Internal database addresses, server identifiers, capability secrets, stack traces, and topology are not exposed. Play relocks when fresh readiness expires or the local stack becomes unavailable before launch.

### Veloria package manager

The existing signed-manifest verifier and repair boundary are extended for the playable local package.

- Only normalized allow-listed Veloria-owned relative paths are eligible.
- Downloads use loopback sources named by the signed descriptor.
- Files are downloaded to a private staging location, bounded by signed size, and hashed while streaming.
- A file is promoted only after signature, size, path, and digest validation.
- Atomic promotion preserves the previous valid file when staging or promotion fails.
- Symlinks, traversal, reparse-point escapes, unknown paths, and third-party targets fail closed.
- A fresh post-promotion verification is required before Play unlocks.

### Account and game-link controller

The existing account session, whitelist, approved-character, and game-link APIs remain authoritative. After the verified game process starts, the bottom-right Play area becomes a game-link approval form. Codes are format-checked, submitted once, cleared immediately, and never restored after restart.

The operator provisions the two synthetic local identities before launcher sign-in using the secure local command described above. The launcher never creates, approves, or elevates accounts itself.

### Launch gate

Play is enabled only when all current conditions are true:

1. Local profile is valid and unexpired.
2. Local backend/SkyMP readiness is fresh and ready.
3. Account session is valid, whitelisted, and bound to an approved character.
4. Skyrim and every mandatory third-party prerequisite pass read-only inspection.
5. Every required Veloria component passes signed-manifest verification.
6. The verification result is fresh and belongs to the current installation and release.

Changing the installation, release, account, prerequisite observation, or readiness state invalidates the relevant verification and relocks Play.

## End-to-end flow

1. Operator starts the isolated local stack and securely provisions the two synthetic local staff identities.
2. Launcher validates the compiled Local Staff Test descriptor, expiry, loopback origins, and embedded ephemeral public key.
3. Staff selects the direct/Vortex Skyrim installation.
4. Launcher performs read-only prerequisite inspection.
5. Launcher probes the separately started local stack.
6. Staff signs in; backend confirms whitelist and approved character.
7. Launcher verifies the signed Veloria manifest and current managed files.
8. With explicit staff action, repairable Veloria-owned files are staged, verified, atomically promoted, and verified again.
9. A fresh all-gates evaluation enables `PLAY LOCAL TEST`.
10. Launcher directly starts root-level `skse64_loader.exe`.
11. Skyrim displays a single-use code.
12. The authenticated launcher submits the code and clears it from the form.
13. Backend consumes the admission ticket once and binds the game session.

The launcher does not automatically retry state-changing gameplay actions. Retry safety remains in the authoritative bridge through server-generated idempotency identities and durable outcomes.

## Interface and interaction

### Fixed composition

- Full-window approved wallpaper with dark left-to-right and bottom gradients.
- Top-left: `KINGDOMS OF VELORIA`, `LOCAL STAFF TEST`, and a generic local-server indicator.
- Center-right Realm Readiness stack:
  - Skyrim runtime;
  - SKSE and SkyMP;
  - Open Cities and plugin order;
  - Veloria bridge integrity.
- Far-right account and local-world cards.
- Bottom-right gated `PLAY LOCAL TEST` button.

The central adventurers, torch, aurora, and citadel remain visible. Panels use dark translucent surfaces with cyan ready states, gold attention states, and red only for blocking integrity failures.

### State behavior

- Selecting a failed gate opens a compact explanation and manual remediation sub-view.
- Verification and repair replace the affected status with a progress bar, percentage, and plain-language phase.
- When all gates pass, Play changes from muted locked styling to active cyan.
- After launch, the Play area becomes the one-time game-link approval panel.
- Submitted codes disappear immediately.
- MO2 detection produces the explicit Target 1 unsupported message.
- Raw installation paths, account identifiers, internal server identifiers, secrets, and codes after submission never appear.

### Accessibility

- Complete keyboard navigation and logical focus order.
- Visible focus styling independent of color.
- Semantic status and progress announcements.
- Minimum accessible contrast over the wallpaper overlays.
- Windows scaling support from 100% through 200% without clipped gates or controls.
- Reduced-motion support; functionality never depends on animation.
- Statuses use text and icons in addition to color.

## Failure handling and logs

- Missing or incompatible prerequisites name the component and safe manual action.
- Local service failure locks Play and offers a manual recheck.
- Invalid, mismatched, or expired release material fails closed.
- Interrupted downloads and failed promotions preserve the previous valid Veloria file.
- Pairing expiry or replay returns a stable sanitized rejection and requires a newly displayed code.
- The launcher does not convert unknown errors into success or retain stale readiness.

Sanitized local logs may contain stable error codes, UTC timestamps, build identity, and component identifiers. They must not contain passwords, tokens, raw pairing codes, HMAC values, private paths, raw account or server identifiers, manifest private keys, or connection strings. UI messages remain safe even when lower-level libraries return verbose errors.

## Verification strategy

Implementation follows test-driven development.

### Rust tests

- strict descriptor parsing and unknown-field rejection;
- loopback URL and redirect enforcement for IPv4, IPv6, and `localhost`;
- release expiry and ephemeral key binding;
- prerequisite classification without mutation;
- MO2 unsupported detection;
- allow-listed Veloria path enforcement and traversal/reparse rejection;
- interrupted download and promotion rollback;
- fresh verification invalidation rules;
- direct root-level SKSE launch with no shell or secret arguments;
- credential and pairing redaction.

### Frontend tests

- recovered layout hierarchy and wallpaper asset reference;
- four readiness gates and right-side cards;
- locked and enabled Play transitions;
- failed-gate remediation view;
- progress and repair states;
- post-launch game-link transition and immediate code clearing;
- keyboard, focus, semantic status, reduced-motion, and 200% scaling contracts;
- no raw path or sensitive-value rendering.

### Integration and packaging tests

- secure local account provisioning rejects remote/production-like targets, arbitrary identities, plaintext arguments, and redirected input while producing usable backend-authenticated synthetic accounts;
- ephemeral capsule generation, signature verification, expiry, and private-key removal;
- deterministic Veloria package inventory;
- local stack unavailable/ready transitions;
- account and approved-character gating;
- full select, inspect, verify, repair, launch, and pair flow against disposable local services;
- unsigned Windows installer audit and explicit Staff Test labeling;
- production manifest/signature artifacts remain byte-unchanged.

The physical two-PC playtest remains a later Target 2 gate and is not claimed by these tests.

## Explicit exclusions

- Production or external staging endpoints.
- Starting or supervising Docker, MariaDB, Redis, Node, or SkyMP.
- Mod Organizer 2 VFS inspection or launch mediation.
- Downloading, installing, repairing, deleting, or redistributing third-party mods, SKSE, or SkyMP core.
- Shell execution, process injection, or arbitrary executable launching.
- Persistent plaintext credentials, tickets, pairing codes, or signing keys.
- Production Authenticode signing.
- Launcher-managed account creation, whitelist approval, or privilege elevation.
- Automatic merge, deployment, cohort activation, or replacement of the supervised physical playtest.

## Acceptance criteria

Target 1 is complete only when:

1. The approved wallpaper and recovered layout render correctly at 100–200% scaling.
2. The launcher accepts only an unexpired loopback Local Staff Test descriptor signed by its build-specific trust capsule.
3. Third-party prerequisites are inspected without mutation and MO2 is explicitly unsupported.
4. Only signed, allow-listed Veloria-owned files can be atomically installed or repaired.
5. Play remains locked until all six launch-gate conditions are freshly true.
6. The launcher directly starts only verified root-level `skse64_loader.exe`.
7. The one-time game-link exchange persists no ticket or code and consumes admission once.
8. Sanitized logs and UI expose no prohibited sensitive values.
9. The operator-only provisioner creates usable synthetic local accounts without accepting or retaining plaintext credentials.
10. Frontend, Rust, integration, packaging, and existing regression gates pass.
11. A Windows Local Staff Test installer is produced and clearly reported as unsigned unless separately Authenticode-signed.
