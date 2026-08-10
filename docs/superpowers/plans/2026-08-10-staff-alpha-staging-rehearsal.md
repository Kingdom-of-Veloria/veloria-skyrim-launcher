# Staff-Alpha Staging Rehearsal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a reproducible, non-production staff-alpha rehearsal that security-checks the repository, starts disposable MariaDB and Redis services, applies migrations, proves backup restoration, packages the SkyMP bridge, prepares a bounded canary cohort, generates sanitized evidence, and leaves only the trusted-key ceremony and human two-PC Skyrim playtest as explicit manual gates.

**Architecture:** Docker Compose owns disposable data services only; the backend and SkyMP bridge remain repository-built processes so production-only TLS and secret boundaries are not weakened for local convenience. PowerShell orchestration creates ignored local secrets and evidence, invokes existing authoritative tests, and fails closed. No Bethesda or third-party mod binary is copied or redistributed.

**Tech Stack:** Node 22.23.2, pnpm 11.9.0, Fastify 5, MariaDB 11.4, Redis 7.4, TypeScript, Vitest, PowerShell 7/Windows PowerShell, Python 3.12, Ed25519, GitHub Actions.

## Global Constraints

- Work only on isolated local staging; never contact or modify production.
- Keep all passwords, HMAC keys, signing keys, database dumps, account identifiers, and evidence under ignored `.staff-alpha/` paths.
- Never commit Bethesda assets or third-party Nexus mod archives.
- The approved base profile is `veloria-staff-alpha-base-v1`; the immersion-lab profile remains disabled.
- Device-code admission, authoritative economy/inventory/world-cell contracts, MySQL outbox delivery, and SkyMP movement authority remain unchanged.
- A test manifest signed by an ephemeral key is rehearsal evidence only; a launcher-trusted release requires the separately held approved signing key.

---

### Task 1: Security and CI gate

**Files:**
- Modify: `.github/workflows/ci.yml`
- Test: GitHub Actions plus local package commands

**Interfaces:**
- Consumes: the three Node workspaces and Python/Rust projects already in the repository.
- Produces: a required `SkyMP plugin` CI job and dependency-audit evidence.

- [ ] Confirm the GitHub Dependabot API returns no open alert.
- [ ] Add a Node 22/pnpm 11.9 job that installs, builds, probes the pinned SDK, and tests `skymp-plugin/`.
- [ ] Run frozen-lockfile audits for the backend, launcher, and SkyMP plugin without applying broad upgrades.
- [ ] Run the local SkyMP plugin build and tests, then commit the CI gate.

### Task 2: Disposable staging services

**Files:**
- Create: `ops/staff-alpha/compose.yaml`
- Create: `ops/staff-alpha/New-LocalStaffAlpha.ps1`
- Modify: `.gitignore`
- Test: `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Produces: an ignored `.staff-alpha/runtime.env`, loopback-only MariaDB/Redis ports, named disposable volumes, and health-checked services.

- [ ] Write tests that require loopback port bindings, health checks, no literal secret, and ignored state paths.
- [ ] Verify the tests fail before the files exist.
- [ ] Implement cryptographically random local password/key generation and Compose startup.
- [ ] Verify Docker reports both services healthy and repository status contains no generated secret.

### Task 3: Migration and backup-restore rehearsal

**Files:**
- Create: `backend/scripts/run-migrations.mjs`
- Modify: `backend/package.json`
- Create: `ops/staff-alpha/Invoke-BackupRestoreRehearsal.ps1`
- Test: `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Produces: `pnpm db:migrate` and a rehearsal that restores into a distinct temporary database, compares schema/table counts, hashes the dump, then removes only that temporary database.

- [ ] Add failing contract tests for the migration and rehearsal commands.
- [ ] Implement the migration CLI with generic errors and guaranteed pool cleanup.
- [ ] Implement the restore script with an allow-listed rehearsal database prefix and sanitized JSON evidence.
- [ ] Apply migrations to the disposable primary database and execute the restore rehearsal.

### Task 4: Local canary and bounded cohort

**Files:**
- Create: `ops/staff-alpha/Initialize-LocalCanary.ps1`
- Create: `ops/staff-alpha/sql/local-canary.sql`
- Test: `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Produces: one disabled synthetic canary, exactly two synthetic staff identities, the approved capability list, one zone membership, wallets/inventory, and no live credential.

- [ ] Add failing tests for disabled-by-default state, exactly-two bound, and exact capabilities.
- [ ] Implement idempotent local-only SQL guarded by database name and environment.
- [ ] Seed and query the disposable database, recording only counts and synthetic IDs in ignored evidence.

### Task 5: Deterministic SkyMP package and mod lock

**Files:**
- Modify: `skymp-plugin/packaging/build-package.mjs`
- Modify: `skymp-plugin/package.json`
- Create: `skymp-plugin/packaging/write-package.mjs`
- Test: `skymp-plugin/tests/package-layout.test.ts`

**Interfaces:**
- Produces: an ignored deterministic package directory, SHA-256 inventory, public client files, private server files, and the already reviewed base/immersion profile declarations.

- [ ] Add a failing package-writer test for deterministic bytes and secret separation.
- [ ] Implement atomic package output and an inventory file without third-party assets.
- [ ] Build twice and verify identical package inventory hashes.

### Task 6: Launcher test-signing rehearsal

**Files:**
- Create: `ops/staff-alpha/Invoke-TestSigningRehearsal.ps1`
- Test: `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Produces: an ephemeral Ed25519 key outside tracked paths, a short-lived local manifest/signature, signature-verification evidence, and secure key deletion.

- [ ] Add failing tests requiring short expiry, explicit `rehearsalOnly`, and no trusted-key overwrite.
- [ ] Generate a temporary definition from the expired sample without modifying bundled launcher assets.
- [ ] Sign and verify the generated manifest, hash outputs, delete the private key, and label the artifact untrusted by the launcher.

### Task 7: Automated multiplayer and consistency rehearsal

**Files:**
- Create: `ops/staff-alpha/Invoke-AutomatedPlaytest.ps1`
- Modify: `skymp-plugin/docs/staff-playtest.md`
- Test: existing SkyMP integration tests plus `tests/test_staff_alpha_operations.py`

**Interfaces:**
- Produces: sanitized pass/fail evidence for two players, response loss, reconnect, restart, economy conservation, inventory conservation, fencing, cursor order, and quarantine/durable-work checks.

- [ ] Add a failing orchestration contract test requiring every acceptance signal.
- [ ] Run the real repository integration tests with pinned Node/pnpm and capture only counts/hashes.
- [ ] Fail closed when any expected test file is skipped, missing, or failing.

### Task 8: Human staging handoff and rollback packet

**Files:**
- Modify: `backend/docs/closed-alpha-rollout.md`
- Modify: `skymp-plugin/docs/staff-playtest.md`
- Create: `ops/staff-alpha/README.md`

**Interfaces:**
- Produces: exact operator commands for startup, restore, preflight, disabled-canary inspection, package verification, trusted signing ceremony, two-PC playtest, stop conditions, and teardown.

- [ ] Document which automated gates are complete and which require a human, host, two game licenses, or approved signing key.
- [ ] Document rollback without destructive ledger/outbox cleanup.
- [ ] Run runbook contract tests and scan all evidence templates for secret-bearing fields.

### Task 9: Final release gate and publication

**Files:**
- Modify: this plan checklist only as tasks complete.

**Interfaces:**
- Produces: one reviewed feature branch and draft PR; it does not authorize production or merge itself.

- [ ] Run Python, backend, launcher web/Rust, and SkyMP plugin suites and builds.
- [ ] Run dependency audits, secret scan, `git diff --check`, generated-artifact exclusion, and Compose validation.
- [ ] Commit intentional changes, push the feature branch, open a draft PR, and wait for CI.
- [ ] Report live blockers separately: trusted signing key ceremony, external staging host credentials, and two-human Skyrim playtest.
