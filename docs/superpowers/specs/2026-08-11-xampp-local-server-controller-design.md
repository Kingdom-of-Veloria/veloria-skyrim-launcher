# Veloria XAMPP Local Server Controller Design

## Goal

Replace the unreliable hidden named-pipe launcher helper with a visible, testable Veloria Local Server Controller. The controller uses the existing XAMPP installation at `C:\xampp` to start the local MariaDB database and supervises the other services required for a playable staff test.

## Scope

The controller manages five required components:

1. XAMPP MariaDB
2. Redis
3. Fastify backend
4. Signed artifact server
5. SkyMP server

The launcher remains responsible for Skyrim prerequisite inspection, staff authentication, signed Veloria-file installation and verification, and launching `skse64_loader.exe`.

For the Local Staff Test profile, initial Veloria bridge installation must not depend on Fastify or the artifact server being online. The signed bridge payload is bundled with the installer and verified locally before promotion into Skyrim.

XAMPP itself is not redistributed. The controller detects and controls the user's existing installation at `C:\xampp`.

## Architecture

The controller is a separate Veloria-owned Windows executable installed beside the launcher. The launcher opens it when Local World controls are requested, but the controller remains independently visible and operable.

The controller replaces the current request-per-connection named-pipe sidecar workflow. It owns service lifecycle state directly and exposes a loopback-only authenticated status/control endpoint to the launcher. Requests and responses use a fixed, versioned schema and the existing per-installation secret stored with current-user-only permissions.

The controller must remain alive after a launcher refresh, close, or reconnect. Restarting the launcher must not reset service state, the selected Skyrim installation, or the most recent successful plugin verification.

## XAMPP Database Integration

The controller detects these fixed paths:

- `C:\xampp\mysql\bin\mysqld.exe`
- `C:\xampp\mysql\bin\mysql.exe`
- `C:\xampp\mysql\bin\mysqladmin.exe`
- `C:\xampp\mysql\bin\my.ini`

It validates that the executable is the installed MariaDB distribution and binds only to loopback. It starts MariaDB without opening Apache, FileZilla, Mercury, or Tomcat.

Before Fastify starts, the controller performs a compatibility preflight against the detected MariaDB `10.4.32` instance:

- connect over `127.0.0.1:3306`;
- create or reuse the isolated `veloria_staff_alpha` database;
- apply migrations in order using the existing migration runner;
- execute a transaction and row-lock capability probe required by the authoritative economy and inventory services;
- fail closed with a stable `database_version_unsupported` or `database_migration_failed` result when the database cannot satisfy the contract.

No production database, remote host, or unrelated XAMPP database is accessed.

## Remaining Services

Redis continues to run as the existing loopback-only local test service. The controller owns its lifecycle and reports its actual readiness instead of assuming it is online.

Fastify runs from the signed packaged Node 22 runtime. It starts only after the database and Redis pass readiness checks. Its private `/readyz` endpoint must return `200` with the correct local-instance header.

The artifact server serves only routes allow-listed by the signed local profile for update and recovery testing. It starts only after Fastify is ready. It is not a prerequisite for the initial bundled bridge installation.

SkyMP starts last from the signed packaged runtime. Readiness requires both the loopback port and the signed readiness receipt.

## Controller Interface

The controller uses a compact XAMPP-style table. Each component row shows:

- component name;
- `Stopped`, `Starting`, `Ready`, or `Needs Attention`;
- loopback port when applicable;
- Start/Stop availability;
- a sanitized expandable error and log summary.

Primary controls are `Start All`, `Retry Failed`, and `Stop All`. `Start All` runs components in dependency order. `Stop All` runs them in reverse order.

The launcher Local World panel mirrors the controller's absolute status. It does not invent optimistic states.

## Persistent Launcher State

The selected Skyrim directory and successful prerequisite scan are stored as a non-secret local record bound to:

- canonical Skyrim installation path;
- relevant file sizes and modification timestamps;
- launcher/profile version;
- verification timestamp.

On restart, the launcher restores this record and performs a lightweight change check. It rescans only when relevant files changed, the profile changed, or the verification expired.

Authentication refresh credentials remain in Windows Credential Manager. Passwords are never stored. After session restoration, the UI shows the account name and a Sign Out action.

## Bundled Signed Bridge Installation

The Local Staff Test installer includes the signed manifest, detached signature, and all allow-listed Veloria-owned client files under its read-only application resources. The launcher verifies the detached signature with the embedded local-test public key, verifies the declared size and SHA-256 of every managed file, stages the payload under a temporary directory on the same destination volume, and atomically promotes only these paths:

- `Data/Platform/Plugins/VeloriaBridge.js`
- `Data/Platform/Plugins/VeloriaBridge-settings.txt`

The launcher never copies SKSE, Skyrim Platform, Open Cities, or other third-party files. A missing, expired, invalid, or mismatched signed package fails closed without changing the Skyrim installation.

After promotion, the launcher performs a fresh on-disk verification and records the successful result. This workflow works while MariaDB, Redis, Fastify, the artifact server, and SkyMP are all stopped, eliminating the previous artifact-server circular dependency.

## Failure Handling

Every failed component returns a stable public code and sanitized remediation text. Raw secrets, passwords, database URLs, account IDs, pairing codes, and private filesystem details are excluded from UI and logs.

The controller never labels the world Ready unless all five components pass their real probes. If the controller process exits, the launcher reports it as unavailable but preserves the last plugin scan record.

## Testing

Automated tests cover:

- detection and validation of the installed XAMPP paths;
- MariaDB version, migration, transaction, and locking preflight behavior;
- ordered Start All and reverse Stop All;
- restart/reconnect status recovery;
- real loopback Fastify and artifact readiness;
- SkyMP readiness receipt validation;
- persistent Skyrim/plugin verification restoration and invalidation;
- offline bundled bridge installation with signature, hash, atomic-promotion, and rollback coverage;
- staff session restoration without password persistence;
- fail-closed launch gating.

The final acceptance run must prove on the installed build:

1. all five component rows become Ready;
2. signed Veloria bridge files install and verify while every server component is stopped;
3. staff login succeeds after the local backend starts;
4. restarting the launcher preserves valid plugin readiness;
5. Play invokes `skse64_loader.exe` only after every gate passes.

If this controller cannot pass the installed acceptance run, development stops and the XAMPP control panel plus separately started Veloria services becomes the documented manual local-test workflow.
