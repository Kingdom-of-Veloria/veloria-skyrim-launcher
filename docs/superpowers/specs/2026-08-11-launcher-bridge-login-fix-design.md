# Launcher Bridge Installation and Local Login Fix

**Date:** 2026-08-11
**Target:** Local Staff Test launcher 0.0.32
**Base:** `codex/local-test-launcher` at `36e9672`

## Problem

The 0.0.31 launcher presents signed Veloria bridge files as **Locked** whenever the current launcher process has not recorded a fresh verification. That wording incorrectly suggests that the files are absent. The two managed files can already exist with the exact signed hashes while the page still offers only **Verify Veloria Files**, leaving users unsure how to install them.

Local login has two separate problems. The synthetic account contract uses display names with spaces (`Staff Alice` and `Staff Bob`) while the required login names are `StaffAlice` and `StaffBob`. In addition, an unavailable local MariaDB dependency currently reaches the launcher as a generic authentication failure, making a server outage look like an incorrect username or password.

## Approved Behavior

### Signed Veloria files

- The Plugins page exposes one primary action named **Install / Verify Veloria Files**.
- The action first obtains and verifies the signed loopback manifest.
- If every managed Veloria file is present and valid, the action records the fresh verification without writing files.
- If a required managed Veloria file is missing or invalid and is eligible for repair, the same user action downloads, verifies, and atomically promotes only that allow-listed Veloria-owned file, then verifies again.
- Third-party Skyrim, SKSE, SkyMP, Skyrim Platform, Open Cities, and Nexus-managed files remain read-only and outside this action.
- Before a fresh verification, a bridge gate whose signed files are already present is described as **Installed — verification required**, not **Locked**.
- Download, signature, hash, promotion, or verification failures remain fail-closed. The launcher keeps Play disabled and shows a sanitized actionable message.

### Local staff usernames

- The only Target 1 synthetic login names are `StaffAlice` and `StaffBob`.
- Local canary seeding, secure password provisioning, tests, and staff documentation use those exact space-free names.
- Existing local staff-alpha databases are updated only through the reviewed local canary/provisioning workflow; no production account is renamed.
- Passwords remain entered through the existing no-echo provisioning wrapper and are never stored in scripts, logs, documentation, or launcher configuration.

### Authentication availability

- The launcher continues to return the same generic message for genuinely invalid credentials.
- If the loopback authentication service cannot reach its local database or otherwise returns a service-unavailable response, the launcher displays **Local account database is offline. Start the local server stack and try again.**
- The message contains no database host, credentials, account identifier, token, or internal exception.
- The local health probe and login route must distinguish dependency unavailability from an unauthorized login without weakening credential privacy.

## State and Data Flow

1. The user selects a direct/Vortex Skyrim installation.
2. The launcher scans third-party prerequisites without modifying them.
3. **Install / Verify Veloria Files** verifies the signed manifest and current managed files.
4. Valid files produce a fresh verification immediately. Repairable files are installed atomically and reverified in the same high-level operation.
5. Play remains disabled until managed files, prerequisites, local services, and the account gate are all fresh and valid.
6. The user signs in as `StaffAlice` or `StaffBob`. Unauthorized credentials and local-service outages produce different sanitized messages.

## Compatibility and Migration

- Launcher and installer version advance from 0.0.31 to 0.0.32.
- The signed local capsule and manifest are rebuilt; production trust material remains untouched.
- The local canary SQL is idempotent for the two fixed synthetic account IDs and updates their display/normalized names to the space-free contract.
- The local credential provisioner accepts only the two exact new names and preserves its local-host, database-name, sentinel, interactive-input, and rollback restrictions.

## Verification

Tests must prove:

- a single bridge action verifies already-valid files without downloading;
- the same action repairs missing or corrupt Veloria-owned files and returns a valid fresh report;
- third-party files are never repaired by the combined action;
- the pre-verification UI distinguishes installed files from absent or invalid files;
- `StaffAlice` and `StaffBob` provision and authenticate, while spaced or arbitrary aliases are rejected;
- an unavailable database produces the sanitized offline message, while wrong credentials retain the generic authentication failure;
- all launcher UI, Rust, backend provisioning/authentication, packaging, and installer-audit gates pass;
- the fresh 0.0.32 installer evidence hashes the exact installer, retains no private key, and leaves production trust files unchanged.

## Out of Scope

- Remote VPS or production login.
- Automatic startup of MariaDB, Redis, Fastify, SkyMP, or Docker.
- Mod Organizer 2 support.
- Automatic download or modification of third-party mods.
- New production accounts, privileges, or secrets.
