# Unified Tauri Launcher Design

## Goal

Replace the separate Electron and Tauri launchers with one Tauri 2 application that authenticates players, verifies and repairs approved client assets, obtains a short-lived game ticket, and launches the verified SkyMP client through SKSE.

The Electron build remains archived as untrusted reference material. It is not executed, bundled, or used as a runtime dependency.

## User Flow

1. The launcher locates or lets the player select the Skyrim Special Edition root containing `SkyrimSE.exe`.
2. The player signs in with a username or email and password.
3. The backend returns a short-lived access token and a rotating refresh credential valid for no more than 30 days.
4. The refresh credential is stored in Windows Credential Manager. The password is never stored.
5. The launcher authenticates a signed Manifest v2 document and verifies all `managed-strict` assets.
6. Missing or corrupted repairable assets are downloaded only from signed, HTTPS allow-listed URLs, verified, and atomically promoted.
7. The launcher separately reports non-blocking `detect-only` compatibility findings.
8. Play unlocks only when the account, whitelist, approved-character, installation, manifest, and SkyMP readiness gates all pass.
9. Play requests a single-use 60-second game ticket, writes a temporary SkyMP authentication handoff, launches root-level `skse64_loader.exe`, and removes the handoff within 120 seconds.

## Architecture

### Tauri Frontend

The existing interface remains the only player-facing application. It gains:

- signed-in account status and explicit sign-out;
- username/email and password inputs shown only while signed out;
- a remembered-session control explaining the 30-day maximum;
- distinct account, installation, integrity, compatibility, and server-readiness states;
- repair progress and actionable missing-prerequisite messages;
- a Play action that invokes a narrow native command without receiving filesystem paths, download URLs, tickets, or service secrets.

The frontend receives opaque installation, verification, and session identifiers. It never receives the canonical Skyrim path or the refresh credential.

### Native Launcher Core

Rust modules have single responsibilities:

- `auth.rs`: HTTPS account requests, access-token lifetime, refresh rotation, logout, and redacted errors.
- `credentials.rs`: Windows Credential Manager storage for the refresh credential only.
- `readiness.rs`: root-level SKSE and SkyMP prerequisite discovery using an explicit allow-list.
- `ticket.rs`: one-time ticket request and schema validation.
- `handoff.rs`: bounded creation and deletion of the SkyMP authentication handoff beneath the verified Skyrim root.
- existing `manifest.rs`, `paths.rs`, `verifier.rs`, and `repair.rs`: signed asset trust, filesystem confinement, integrity checking, and atomic repairs.
- `commands.rs`: typed Tauri commands that coordinate those modules through opaque state identifiers.

No command accepts an arbitrary executable path. The only approved launch target is canonical root-level `skse64_loader.exe`; ordinary `SkyrimSE.exe` may be exposed later as a separately labelled offline action but is not the Veloria Play path.

### Backend Contract

The launcher uses only `https://account.kingdomsofveloria.com` and the ticket endpoint embedded in the authenticated signed manifest. Redirects to other origins are rejected.

The required launcher-session contract is:

- `POST /auth/launcher/login` with `{ "identity": string, "password": string }` returns a short-lived access token, a rotating refresh credential, refresh expiry no greater than 2,592,000 seconds, and a public account summary.
- `POST /auth/launcher/refresh` with the stored refresh credential rotates it and returns a new short-lived access token and refresh credential.
- `DELETE /auth/launcher/session` revokes the current refresh credential.
- `GET /auth/me` validates the access token and returns public account, whitelist, and approved-character readiness without password hashes, database identifiers unnecessary to the client, or staff secrets.
- `POST /auth/game-ticket` uses the access token and returns a single-use ticket with an expiry no greater than 60 seconds. The ticket is never persisted by the launcher.

Authentication failures, bans, missing whitelist approval, and missing approved characters remain distinct safe messages. Detailed backend exceptions and database information are never shown.

## Signed Asset and Repair Rules

- Production manifests require the production Ed25519 key. The development key and zero-asset manifest remain explicitly development-only.
- Automatic repair applies only to signed `managed-strict` entries with `auto_repair: true`.
- The manifest cannot target `Skyrim.esm`, Bethesda archives, Steam executables, user saves, visual presets, or arbitrary third-party content.
- SKSE, SkyMP, and other third-party packages are downloadable only when their redistribution terms permit it and the exact approved artifact is represented in the signed manifest. Otherwise the launcher blocks Play and provides installation guidance.
- Downloads use HTTPS, an exact hostname and port allow-list, streaming size limits, SHA-256 verification, adjacent temporary files, and atomic replacement.
- Unknown player files are not inventoried, uploaded, deleted, or modified.

## Launch and Ticket Handoff

The launch command requires matching, unexpired opaque IDs for the selected installation, completed verification, and authenticated session. It rechecks the approved launch target immediately before spawning.

The handoff contains only the single-use ticket and the minimum public identity fields required by the verified SkyMP client contract. It is created with user-only permissions beneath `Data/Platform/PluginsNoLoad`, never logged, and removed after launch or on failure. The game process starts with the Skyrim root as its working directory.

If the SkyMP client contract changes, the signed manifest version and launcher contract must change together; the launcher fails closed instead of inventing packet fields.

## Failure Handling

- Network unavailable: preserve verified local state, keep Play locked, and offer retry.
- Refresh rejected or expired: erase the stored refresh credential and require sign-in.
- Account banned, unapproved, or not whitelisted: keep Play locked and show the backend's safe status message.
- Manifest signature, schema, expiry, runtime, or host policy failure: reject the manifest and disable repair and Play.
- Missing root-level SKSE or required SkyMP files: identify the missing approved component without searching outside the selected root.
- Ticket issuance failure: do not create a handoff or start a process.
- Process launch failure: delete the handoff immediately and return a safe launch error.

## Testing

- Rust unit tests cover credential expiry, refresh rotation, response validation, readiness gates, canonical launch-target selection, handoff confinement, cleanup, and failure paths.
- HTTP integration tests use a local test server and prove redirect rejection, token redaction, ticket expiry, and origin allow-list enforcement.
- Frontend tests cover sign-in, remembered-session restoration, readiness rendering, repair gating, and Play enablement.
- A packaged Windows smoke test verifies installation selection, signed-manifest loading, Credential Manager integration, repair with a harmless fixture, ticket acquisition against staging, handoff cleanup, and launch of an inert test executable through an injected test adapter.
- Real SkyMP sign-off requires a legally prepared client installation and two real clients. It cannot be replaced by a Node or mocked engine probe.

## Delivery Boundaries

The first unified release remains unsigned until a Windows code-signing certificate is configured. SmartScreen warnings are expected for test installers. Production distribution requires a production manifest signing key, approved CDN assets, live launcher-session endpoints, and a code-signed installer.
