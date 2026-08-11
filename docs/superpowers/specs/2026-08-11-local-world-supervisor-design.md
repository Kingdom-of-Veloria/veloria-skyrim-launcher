# Local Staff Test World Supervisor Design

**Date:** 2026-08-11
**Status:** Approved design
**Scope:** `LOCAL STAFF TEST` launcher only

## Purpose

The Local Staff Test launcher currently detects a separately started local stack, but that workflow is too fragmented for routine playtesting. It also couples the visible Veloria file state to account login, requires manual verification after launcher restart, collapses several server dependencies into one misleading status, and does not reliably present a restored remembered account.

This design adds a native Local World Supervisor for the test profile while preserving the zero-trust boundaries of staging and production.

## Locked requirements

- The supervisor exists only in builds compiled with `local-staff-test` and a valid signed `LOCAL STAFF TEST` profile.
- It starts and monitors MariaDB, Redis, Fastify, SkyMP, and the signed artifact server.
- Services remain running after the launcher window closes and stop only through an explicit **Stop Local World** action or an operator-controlled system shutdown.
- Reopening the launcher adopts matching healthy local services instead of starting duplicates.
- Successful managed-file verification turns green independently of login or server readiness.
- A fresh read-only verification runs automatically after a trusted Skyrim scan; the manual install/verify action remains available for repair and retry.
- `StaffAlice` and `StaffBob` restore through a refresh credential in Windows Credential Manager. The password is never persisted.
- Play remains fail-closed until every required service, account, prerequisite, verification, and launch gate is fresh and valid.

## Architecture and authority boundaries

The Rust launcher owns a `LocalWorldSupervisor` behind the `local-staff-test` feature. Production and staging constructors do not expose supervisor commands or state.

The supervisor uses a closed component registry. Each entry defines a fixed component identifier, dependencies, startup adapter, readiness adapter, and shutdown adapter. The public UI passes only component identifiers and lifecycle intents; it cannot supply executable paths, URLs, environment values, Compose files, shell fragments, or arguments.

The supervisor may invoke Docker Compose through the reviewed Docker executable and the fixed `ops/staff-alpha/compose.yaml` plus ignored `.staff-alpha/runtime.env`. It starts native Node, Python, and SkyMP processes directly through process APIs. It must not invoke `cmd.exe`, PowerShell, or a user-controlled shell. Generated credentials are supplied through inherited environment state or protected local files, never command arguments, UI responses, or logs.

The supervisor applies the existing immutable migration ledger before the canary seed. The deterministic local seed updates the fixed staff identities to `StaffAlice` and `StaffBob` without replacing an already provisioned password hash. Password provisioning remains an explicit no-echo operator action and is not automated by the launcher.

## Startup and adoption flow

1. Validate the embedded local profile, expiry, loopback origins, and signing identity.
2. Acquire a single local supervisor lifecycle lock.
3. Probe fixed ports and component-specific health contracts.
4. Adopt an already running component only when its identity and readiness response match the expected local contract.
5. Start MariaDB and Redis through the fixed Compose project when they are absent.
6. Wait for database and cache readiness using bounded condition polling.
7. Apply migrations and the deterministic local canary seed.
8. Start Fastify, SkyMP, and the artifact server in dependency order.
9. Wait for all component readiness contracts.
10. Publish a sanitized absolute status snapshot to the UI.
11. Run the existing trusted Skyrim scan and automatic managed-file verification when an installation is selected or recovered.
12. Restore a remembered launcher session from Windows Credential Manager.

Repeated startup requests while a lifecycle operation is active return the same in-progress state and never spawn duplicates.

## Shutdown flow

**Stop Local World** is explicit and serialized. It stops game-facing services first, then the artifact server, Fastify, Redis, and MariaDB. Each step is bounded and records only a stable component/result code. A failed stop leaves the component marked **Needs Attention** and does not pretend it stopped.

Closing the launcher window does not call this flow. This prevents accidental world loss while Skyrim is active.

## Service state model

Each component reports one of:

- `stopped`
- `starting`
- `ready`
- `needs_attention`
- `stopping`

The UI receives component ID, public label, state, and a stable sanitized remediation code. It never receives secrets, raw database URLs, command lines, account IDs, tokens, or private filesystem paths.

The Local World card exposes:

- MariaDB
- Redis
- Fastify Backend
- SkyMP Server
- Artifact Server

The aggregate world is ready only when every required component is `ready` within its freshness window.

## Verification behavior

Managed-file verification is a client-integrity concern and must not depend on an account session or launch-gate response. The launcher derives the green **VERIFIED** row directly from the latest accepted verification summary.

After a trusted Skyrim selection or scan completes, the launcher automatically requests fresh verification when managed Veloria files are present. Valid files are hashed read-only and immediately become green. Missing or invalid signed Veloria-owned files remain blocked and expose the existing **Install / Verify Veloria Files** action. Repair remains restricted to allow-listed manifest assets and atomic promotion.

No stale green state is trusted blindly across process restarts. Automatic verification removes the repeated manual action while retaining a fresh cryptographic check.

## Remembered account behavior

Selecting **Remember securely** stores only the rotated refresh credential in Windows Credential Manager. On launcher startup, session restoration runs after the local Fastify service is ready. A valid restoration displays `StaffAlice · Staff` or `StaffBob · Staff` and a **Sign out** control.

Invalid, expired, or revoked refresh credentials are deleted and return the UI to the sign-in form. The launcher never stores or repopulates the password field.

## Interface behavior

The existing Command Center layout and Plugins page remain intact. The Local World card becomes an expandable service panel with:

- **Start Local World**
- **Retry** for the failed dependency boundary
- **Stop Local World**
- one status row per component

Automatic file checks use the existing progress display. The manual verification button remains available for retries and repair. Play stays locked until the local world, account, prerequisites, verification, and signed launch-gate checks all pass.

## Failure handling

- Invalid profile or non-loopback configuration: supervisor unavailable and fail closed.
- Missing reviewed executable or fixed project file: affected component is **Needs Attention** with a stable remediation code.
- Startup timeout: dependent components are not started.
- Partial startup: healthy independent components remain visible; Retry resumes from the failed dependency.
- Unexpected process exit: status becomes **Needs Attention** and Play relocks.
- Artifact or verification failure: installed third-party files remain untouched and the last completed prerequisite scan remains visible.
- Database unavailable during login or refresh: show the existing explicit local database-offline message.
- Credential restoration failure: delete only the unusable refresh credential; never expose its contents.

## Test strategy

Tests must cover:

- local-feature and signed-profile gating;
- closed component IDs and rejection of injected executable, argument, URL, or path input;
- dependency-ordered startup and reverse-ordered shutdown;
- lifecycle serialization and duplicate-start prevention;
- safe adoption of matching services and rejection of foreign listeners;
- bounded readiness, failure, retry, and unexpected-exit transitions;
- absence of credentials and command details from public state and logs;
- database migration and local seed sequencing;
- verification becoming green while signed out;
- automatic verification after a trusted scan;
- signed repair remaining fail-closed;
- refresh-based session restoration, password non-persistence, and sign-out;
- component-level Local World rendering and Play relocking;
- launcher UI/build, Rust, backend integration, Python release, and installer audit regressions.

## Out of scope

- Starting, stopping, or configuring staging or production services.
- Persisting passwords.
- Accepting arbitrary Compose files, executable paths, process arguments, ports, or endpoints from the UI.
- Bundling third-party Nexus assets.
- Replacing SkyMP movement or combat authority.
- Treating service presence alone as proof of identity or readiness.
