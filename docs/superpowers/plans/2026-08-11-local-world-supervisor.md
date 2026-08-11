# Local Staff World Supervisor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make launcher 0.0.33 automatically verify installed Veloria files, securely restore remembered staff sessions, and start/adopt/monitor/stop the complete loopback-only Local Staff Test world from the installed launcher.

**Architecture:** Extend the existing Tauri launcher instead of adding a second user-facing application. A Veloria-owned Rust `local-world-host` sidecar owns a closed five-component lifecycle registry and persists after the launcher window closes; the Tauri process communicates with it through a current-user-only named pipe carrying lifecycle intents and sanitized absolute snapshots. The host starts only reviewed runtime bundles plus the fixed Docker Compose database/cache stack, while the backend gains an explicit `local_staff_test` composition that preserves the authoritative MySQL/HMAC/outbox contracts on loopback.

**Tech Stack:** Tauri 2, Rust 1.77.2, TypeScript 7, Node 22.23.2, pnpm 11.9.0, Fastify 5, MariaDB 11.4, Redis 7.4, Docker Compose, SkyMP pinned at `d85f18d808f877401c4e20484d2c2f6f73cf9caa`, Vitest 4, Python 3.12/pytest, PowerShell release tooling.

## Global Constraints

- This functionality exists only behind the Rust `local-staff-test` feature and a valid signed, unexpired `LOCAL STAFF TEST` profile.
- All service endpoints bind to loopback. No remote/VPS endpoint is accepted by this target.
- The public command surface accepts lifecycle intents and closed component IDs only; it never accepts executable paths, arguments, URLs, ports, Compose files, or environment values.
- Third-party Skyrim, SKSE, SkyMP client, Open Cities, and Nexus files remain read-only prerequisites. Only signed Veloria-owned files and reviewed GPL SkyMP packages may be installed.
- Passwords are never persisted. Windows Credential Manager stores only the rotated launcher refresh credential.
- Services survive launcher-window closure and stop only through **Stop Local World** or operating-system shutdown.
- Startup is dependency ordered: MariaDB and Redis, migrations and deterministic seed, Fastify, artifact server, then SkyMP. Explicit shutdown is the reverse game-facing order: SkyMP, artifact server, Fastify, Redis, MariaDB.
- Play remains fail-closed until the profile, all five services, account, prerequisites, managed-file verification, and signed launch gate are fresh and valid.
- No production trust file, production signing key, production endpoint, or staging configuration may change.
- Every monetary, inventory, outbox, and bridge authority contract remains server authoritative; SkyMP retains movement/combat authority.

## File Structure

- `launcher/src/verification-state.ts`: pure automatic-verification decision and view projection.
- `launcher/src/session-bootstrap.ts`: ordered local-world/session restoration coordinator.
- `launcher/src/local-world-model.ts`: pure sanitized Local World UI projection.
- `launcher/src/main.ts`: invokes the three pure coordinators and renders Start/Retry/Stop plus component rows.
- `launcher/src/types.ts`: frontend IPC types only.
- `launcher/src-tauri/src/local_world/contracts.rs`: closed component/status/error types exposed over IPC.
- `launcher/src-tauri/src/local_world/supervisor.rs`: serialized lifecycle state machine.
- `launcher/src-tauri/src/local_world/process.rs`: direct-child spawning, adoption identity checks, and bounded termination.
- `launcher/src-tauri/src/local_world/control.rs`: current-user-only named-pipe protocol between launcher and persistent host.
- `launcher/src-tauri/src/local_world/docker.rs`: fixed Docker Compose database/cache adapter.
- `launcher/src-tauri/src/local_world/artifacts.rs`: loopback allow-listed artifact HTTP server.
- `launcher/src-tauri/src/local_world/runtime.rs`: installer-resource discovery and SHA-256 inventory validation.
- `launcher/src-tauri/src/local_world/mod.rs`: feature-gated facade.
- `launcher/src-tauri/src/bin/local-world-host.rs`: detached Local Staff Test supervisor host process.
- `backend/src/local-staff/config.ts`: strict loopback-only local runtime configuration.
- `backend/src/local-staff/bootstrap.ts`: authoritative local Fastify composition.
- `backend/src/local-staff/server.ts`: local runtime entry point and signal handling.
- `backend/scripts/provision-local-bridge.mjs`: idempotent local server/key/capability provisioning without secret output.
- `launcher/scripts/build_backend_runtime.py`: deterministic production-dependency backend bundle.
- `launcher/scripts/build_skymp_server.py`: deterministic pinned SkyMP server bundle.
- `launcher/scripts/local_test_capsule.py`: signs inventories and embeds runtime metadata into the local profile.
- `launcher/scripts/New-LocalTestRelease.ps1`: builds all runtime bundles and launcher 0.0.33.

---

### Task 1: Verification Independence and Automatic Fresh Check

**Files:**
- Create: `launcher/src/verification-state.ts`
- Create: `launcher/src/verification-state.test.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src/local-view-model.test.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Produces: `deriveVerificationState(input: VerificationStateInput): VerificationStateView`
- Produces: `shouldAutoVerify(input: AutoVerifyInput): boolean`
- `VerificationStateView` is `{ valid: boolean; fresh: boolean; repairable: boolean; validCount: number; totalCount: number }`.
- `AutoVerifyInput` is `{ installationId: string | null; scannedInstallationId: string | null; managedFilesPresent: boolean; verification: VerificationSummary | null; nowMs: number }`.

- [ ] **Step 1: Write failing pure-state tests**

```ts
it("shows a fresh valid verification while signed out", () => {
  expect(deriveVerificationState({ verification: validSummary, nowMs: now }).valid).toBe(true);
});

it("requests one fresh verification after a trusted scan", () => {
  expect(shouldAutoVerify({
    installationId: "installation-1",
    scannedInstallationId: "installation-1",
    managedFilesPresent: true,
    verification: null,
    nowMs: now,
  })).toBe(true);
});
```

- [ ] **Step 2: Run RED**

Run: `cd launcher; pnpm exec vitest run src/verification-state.test.ts src/local-view-model.test.ts src/main.test.ts`

Expected: FAIL because `verification-state.ts` is absent and the signed-out row remains amber.

- [ ] **Step 3: Implement the pure verification projection**

```ts
export function deriveVerificationState(input: VerificationStateInput): VerificationStateView {
  const components = input.verification?.report.components ?? [];
  const fresh = Boolean(input.verification && Date.parse(input.verification.validUntil) > input.nowMs);
  const validCount = components.filter((component) => component.status === "valid").length;
  return Object.freeze({
    valid: fresh && components.length > 0 && validCount === components.length,
    fresh,
    repairable: components.some((component) => component.status === "missing" || component.status === "invalid"),
    validCount,
    totalCount: components.length,
  });
}
```

- [ ] **Step 4: Remove launch-gate coupling from the Veloria row**

Pass `verificationValid` and `verificationFresh` into `buildLocalLauncherView`; retain `launchGate.veloriaFilesReady` only in the final Play calculation.

- [ ] **Step 5: Trigger automatic verification exactly once per scan generation**

After `scanPrerequisites` resolves, call `verifyInstallation` only when `shouldAutoVerify` returns true. Preserve the existing manual **Install / Verify Veloria Files** route for missing/invalid assets. Do not repair automatically.

- [ ] **Step 6: Run GREEN and build**

Run: `cd launcher; pnpm exec vitest run src/verification-state.test.ts src/local-view-model.test.ts src/main.test.ts && pnpm build`

Expected: all tests and TypeScript/Vite build pass.

- [ ] **Step 7: Commit**

```powershell
git add launcher/src/verification-state.ts launcher/src/verification-state.test.ts launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts launcher/src/main.ts launcher/src/main.test.ts launcher/src/types.ts
git commit -m "fix: verify local Veloria files automatically"
```

### Task 2: Secure Remembered Session Bootstrap

**Files:**
- Create: `launcher/src/session-bootstrap.ts`
- Create: `launcher/src/session-bootstrap.test.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src-tauri/tests/credentials_contract.rs`
- Modify: `launcher/src-tauri/tests/auth_contract.rs`

**Interfaces:**
- Produces: `restoreRememberedSession(bridge, readiness): Promise<AccountSession | null>`.
- Consumes: `LauncherBridge.restoreSession()` and a local backend readiness state.
- Rule: no restore request is sent until Fastify reports ready; only one request may be in flight; `authentication_failed`/`session_expired` returns signed-out state after native credential deletion.

- [ ] **Step 1: Write RED tests for delayed restore and password non-persistence**

```ts
it("waits for Fastify readiness before restoring", async () => {
  const restore = vi.fn();
  await restoreRememberedSession({ restoreSession: restore }, { fastify: "starting" });
  expect(restore).not.toHaveBeenCalled();
});

it("renders restored StaffAlice with Sign out and no password value", async () => {
  // Start offline, transition Fastify to ready, resolve restore, then inspect DOM.
});
```

- [ ] **Step 2: Run RED**

Run: `cd launcher; pnpm exec vitest run src/session-bootstrap.test.ts src/main.test.ts`

Expected: FAIL because restoration currently fires once at application startup, even when the backend is offline.

- [ ] **Step 3: Implement readiness-triggered, single-flight restore**

```ts
export class SessionBootstrap {
  #attempt: Promise<AccountSession | null> | null = null;
  restore(bridge: Pick<LauncherBridge, "restoreSession">, fastify: LocalComponentState) {
    if (fastify !== "ready") return Promise.resolve(null);
    return this.#attempt ??= bridge.restoreSession().finally(() => { this.#attempt = null; });
  }
}
```

Call it after every absolute Local World snapshot and once after initial probe. Never repopulate the password input.

- [ ] **Step 4: Strengthen native credential contract tests**

Assert that `WindowsCredentialVault` stores only `RefreshCredential`, rotates it on restore, deletes it on logout/invalid refresh, and that `AccountSession` contains no password or refresh token field.

- [ ] **Step 5: Run GREEN**

Run: `cd launcher; pnpm exec vitest run src/session-bootstrap.test.ts src/main.test.ts; cd src-tauri; cargo test --features local-staff-test --test credentials_contract --test auth_contract`

Expected: frontend and Rust tests pass.

- [ ] **Step 6: Commit**

```powershell
git add launcher/src/session-bootstrap.ts launcher/src/session-bootstrap.test.ts launcher/src/main.ts launcher/src/main.test.ts launcher/src-tauri/tests/credentials_contract.rs launcher/src-tauri/tests/auth_contract.rs
git commit -m "fix: restore remembered staff sessions after startup"
```

### Task 3: Sanitized Local World IPC and UI

**Files:**
- Create: `launcher/src/local-world-model.ts`
- Create: `launcher/src/local-world-model.test.ts`
- Create: `launcher/src-tauri/src/local_world/contracts.rs`
- Create: `launcher/src-tauri/tests/local_world_contract.rs`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/styles.css`
- Modify: `launcher/src/layout-contract.test.ts`

**Interfaces:**
- `LocalComponentId = "mariadb" | "redis" | "fastify" | "artifact_server" | "skymp"`.
- `LocalComponentState = "stopped" | "starting" | "ready" | "needs_attention" | "stopping"`.
- `LocalWorldSnapshot = { operationId: string | null; state: "stopped" | "starting" | "ready" | "needs_attention" | "stopping"; components: readonly LocalComponentSnapshot[]; observedAt: string; validUntil: string }`.
- Public errors contain only stable codes: `profile_invalid`, `runtime_invalid`, `docker_unavailable`, `database_unavailable`, `cache_unavailable`, `backend_unavailable`, `artifact_server_unavailable`, `skymp_unavailable`, `operation_in_progress`, `stop_incomplete`.

- [ ] **Step 1: Write RED Rust serialization tests**

Assert exact component ordering, closed enum deserialization, unknown-field rejection, and absence of fields named `path`, `url`, `args`, `environment`, `secret`, `token`, `password`, or `command` in serialized snapshots.

- [ ] **Step 2: Write RED frontend rendering tests**

```ts
it("renders five independent services and explicit world controls", () => {
  expect(root.textContent).toContain("MariaDB");
  expect(root.textContent).toContain("Redis");
  expect(root.textContent).toContain("Fastify Backend");
  expect(root.textContent).toContain("Artifact Server");
  expect(root.textContent).toContain("SkyMP Server");
  expect(root.querySelector('[data-action="start-local-world"]')).not.toBeNull();
});
```

- [ ] **Step 3: Run RED**

Run: `cd launcher; pnpm exec vitest run src/local-world-model.test.ts src/main.test.ts src/layout-contract.test.ts; cd src-tauri; cargo test --features local-staff-test --test local_world_contract`

Expected: FAIL because only aggregate backend/SkyMP status exists.

- [ ] **Step 4: Implement contracts and pure UI projection**

`buildLocalWorldView(snapshot)` must derive button enablement from the absolute snapshot: Start for stopped, Retry for needs-attention, Stop for ready/needs-attention, and disabled controls during starting/stopping.

- [ ] **Step 5: Render expandable Local World service panel**

Keep the Account card visible at 820x600 and 100-200% scale. Make the service list independently scrollable and keyboard accessible. Do not replace the existing Readiness/Plugins navigation.

- [ ] **Step 6: Run GREEN and build**

Run: `cd launcher; pnpm exec vitest run src/local-world-model.test.ts src/main.test.ts src/layout-contract.test.ts && pnpm build; cd src-tauri; cargo test --features local-staff-test --test local_world_contract`

- [ ] **Step 7: Commit**

```powershell
git add launcher/src/local-world-model.ts launcher/src/local-world-model.test.ts launcher/src-tauri/src/local_world/contracts.rs launcher/src-tauri/tests/local_world_contract.rs launcher/src/types.ts launcher/src/main.ts launcher/src/main.test.ts launcher/src/styles.css launcher/src/layout-contract.test.ts
git commit -m "feat: add Local World service controls"
```

### Task 4: Serialized Native Supervisor Core

**Files:**
- Create: `launcher/src-tauri/src/local_world/mod.rs`
- Create: `launcher/src-tauri/src/local_world/supervisor.rs`
- Create: `launcher/src-tauri/src/local_world/process.rs`
- Create: `launcher/src-tauri/src/local_world/control.rs`
- Create: `launcher/src-tauri/src/bin/local-world-host.rs`
- Create: `launcher/src-tauri/tests/local_world_supervisor.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/Cargo.toml`

**Interfaces:**
- `trait LocalComponentAdapter { async fn probe(&self) -> ProbeResult; async fn start(&self) -> Result<OwnedProcess, LocalWorldError>; async fn stop(&self, process: OwnedProcess) -> Result<(), LocalWorldError>; }`
- `LocalWorldSupervisor::start()`, `retry()`, `stop()`, and `snapshot()` return sanitized `LocalWorldSnapshot`.
- `OwnedProcess` contains private PID, creation fingerprint, and ownership marker; none are serialized.
- `LocalWorldControlClient` sends only `{ schemaVersion: 1, intent: "snapshot" | "start" | "retry" | "stop" }` over a current-user-only named pipe; the host returns one `LocalWorldSnapshot`.

- [ ] **Step 1: Write deterministic fake-adapter RED tests**

Cover dependency order, reverse shutdown order, duplicate-start coalescing, launcher-close survival, host re-adoption, explicit stop, retry from failed boundary, unexpected child exit, and bounded timeout.

- [ ] **Step 2: Add hostile-input contract tests**

Attempt to deserialize lifecycle commands with `path`, `args`, `url`, `port`, `environment`, and unknown component IDs; every request must fail before lifecycle code executes.

- [ ] **Step 3: Run RED**

Run: `cd launcher/src-tauri; cargo test --features local-staff-test --test local_world_supervisor --test local_world_contract`

Expected: FAIL because supervisor types and commands do not exist.

- [ ] **Step 4: Implement the lifecycle state machine**

Use one `tokio::sync::Mutex<LifecycleState>` inside `local-world-host` and retain one shared in-flight operation. Publish a new absolute snapshot after every transition. Do not hold the mutex while waiting on a process or network readiness call. The Tauri launcher is only a control client and cannot mutate lifecycle state locally.

- [ ] **Step 5: Implement direct process ownership**

Use `std::process::Command` directly. Launch `local-world-host` with `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`, then close the parent handle so it survives launcher exit. Reject shell extensions (`.cmd`, `.bat`, `.ps1`) and verify bundled executables against the signed runtime inventory. For system Node and Docker prerequisites, search only Program Files/App Paths, require non-user-writable locations, exact approved version, and a valid Microsoft/Docker Authenticode publisher. Adoption requires both the component-specific readiness response and a matching local instance nonce.

- [ ] **Step 6: Implement the protected control channel**

Create `\\.\pipe\KingdomsOfVeloria-LocalWorld-v1` with a DACL granting the current Windows user only. Authenticate each request with the protected local instance nonce, cap frames at 16 KiB, reject unknown fields/intents, and redact all parse failures to stable codes. `stop` first stops all components and then exits the host; closing the launcher sends no lifecycle intent.

- [ ] **Step 7: Feature-gate command registration**

Only `#[cfg(feature = "local-staff-test")]` builds register `get_local_world`, `start_local_world`, `retry_local_world`, and `stop_local_world`. Non-local builds must not contain callable command symbols.

- [ ] **Step 8: Run GREEN**

Run: `cd launcher/src-tauri; cargo test --features local-staff-test --test local_world_supervisor --test local_world_contract --test command_contract`

- [ ] **Step 9: Commit**

```powershell
git add launcher/src-tauri/src/local_world launcher/src-tauri/src/bin/local-world-host.rs launcher/src-tauri/src/lib.rs launcher/src-tauri/src/commands.rs launcher/src-tauri/Cargo.toml launcher/src-tauri/Cargo.lock launcher/src-tauri/tests/local_world_supervisor.rs launcher/src-tauri/tests/local_world_contract.rs launcher/src-tauri/tests/command_contract.rs
git commit -m "feat: add serialized local world supervisor"
```

### Task 5: Docker Database/Cache and Protected Local Runtime State

**Files:**
- Create: `launcher/src-tauri/src/local_world/docker.rs`
- Create: `launcher/src-tauri/src/local_world/runtime.rs`
- Create: `launcher/src-tauri/tests/local_world_docker.rs`
- Create: `launcher/src-tauri/tests/local_world_runtime.rs`
- Modify: `ops/staff-alpha/compose.yaml`
- Modify: `ops/staff-alpha/Initialize-LocalCanary.ps1`
- Modify: `ops/staff-alpha/README.md`
- Modify: `launcher/src-tauri/Cargo.toml`

**Interfaces:**
- `RuntimeLayout::from_signed_inventory(resource_dir, app_data_dir) -> Result<RuntimeLayout, LocalWorldError>`.
- `DockerStack::probe/start/stop` invokes only reviewed Docker executable plus fixed `compose --project-name veloria-staff-alpha --file <signed resource> --env-file <protected file>` arguments assembled internally.
- Protected runtime state lives under `%LOCALAPPDATA%\Kingdoms of Veloria\LocalWorld`, not the Skyrim directory.

- [ ] **Step 1: Write RED runtime-boundary tests**

Cover altered Compose hash, symlink/reparse-point resources, non-loopback port mappings, missing Docker, wrong Docker identity, private runtime-state file ACL, and sanitized errors.

- [ ] **Step 2: Write RED adoption tests**

Seed fake listeners on 33306/36379 without the expected Compose project labels; the supervisor must report `needs_attention`, never adopt them.

- [ ] **Step 3: Run RED**

Run: `cd launcher/src-tauri; cargo test --features local-staff-test --test local_world_docker --test local_world_runtime`

- [ ] **Step 4: Implement signed resource validation**

The runtime inventory uses `{ schemaVersion: 1, files: [{ path, size, sha256 }] }`. Resolve every file beneath the installed resource root, reject links, verify size/hash before use, and never return resolved paths through IPC.

- [ ] **Step 5: Implement protected generated secrets**

Generate database/root passwords and a local instance nonce with the OS RNG. Store them in a current-user-only file created with Windows DACL inheritance disabled; never print values. Reuse the file on adoption. The fixed Compose file reads only those named variables.

- [ ] **Step 6: Implement Docker lifecycle**

Start MariaDB/Redis with `docker compose up -d --wait mariadb redis`; probe container health and Compose project labels; stop with `docker compose stop redis mariadb` only after dependent native services are stopped. Do not delete volumes.

- [ ] **Step 7: Run GREEN and existing ops contract**

Run: `cd launcher/src-tauri; cargo test --features local-staff-test --test local_world_docker --test local_world_runtime; cd ../..; pnpm --dir backend exec vitest run tests/integration/bridge/schema.test.ts`

- [ ] **Step 8: Commit**

```powershell
git add launcher/src-tauri/src/local_world/docker.rs launcher/src-tauri/src/local_world/runtime.rs launcher/src-tauri/tests/local_world_docker.rs launcher/src-tauri/tests/local_world_runtime.rs launcher/src-tauri/Cargo.toml launcher/src-tauri/Cargo.lock ops/staff-alpha/compose.yaml ops/staff-alpha/Initialize-LocalCanary.ps1 ops/staff-alpha/README.md
git commit -m "feat: supervise local database and cache"
```

### Task 6: Authoritative Loopback Fastify Runtime and Local Bridge Identity

**Files:**
- Create: `backend/src/local-staff/config.ts`
- Create: `backend/src/local-staff/bootstrap.ts`
- Create: `backend/src/local-staff/server.ts`
- Create: `backend/tests/local-staff/config.test.ts`
- Create: `backend/tests/integration/local-staff/bootstrap.test.ts`
- Create: `backend/scripts/provision-local-bridge.mjs`
- Create: `backend/tests/integration/local-staff/provision-local-bridge.test.ts`
- Modify: `backend/src/app.ts`
- Modify: `backend/src/config.ts`
- Modify: `backend/package.json`
- Modify: `launcher/src-tauri/src/local_world/supervisor.rs`

**Interfaces:**
- New runtime mode: `local_staff_test`; accepted only by `buildLocalStaffApp`, never by `buildConfiguredApp` production composition.
- `LocalStaffConfig` requires exact loopback MariaDB/Redis/API endpoints, key-file paths beneath protected Local World state, fixed server UUID, and fixed audience.
- `provisionLocalBridge(pool, keyMaterial)` atomically upserts one `development` SkyMP server, active capabilities, and a current bridge-channel credential digest; it never returns raw key material.

- [ ] **Step 1: Write strict config RED tests**

Reject remote hosts, TLS downgrades outside loopback, missing keys, unknown environment variables, production key files, wrong server ID, and paths outside protected Local World state.

- [ ] **Step 2: Write MariaDB provisioning RED tests**

Assert first-run provisioning, exact replay, key rotation, disabled foreign server preservation, no credential output, rollback at each insert/update boundary, and no production/test-row mutation.

- [ ] **Step 3: Write bootstrap RED integration test**

Start disposable MariaDB/Redis, apply migrations, provision the local identity, build the local app, and require `/healthz` 200 plus `/readyz` 200 only after the outbox worker has a fresh healthy sample. Exercise StaffAlice login and one authenticated bridge credential issue.

- [ ] **Step 4: Run RED**

Run: `cd backend; pnpm exec vitest run tests/local-staff/config.test.ts tests/integration/local-staff/provision-local-bridge.test.ts tests/integration/local-staff/bootstrap.test.ts`

- [ ] **Step 5: Implement explicit local composition**

Reuse the same MySQL repositories, HMAC providers, action registry, transactional outbox, snapshots, event dispatcher, account/session repositories, and lifecycle hooks as production. Permit only `mysql://127.0.0.1` and `redis://127.0.0.1` in this mode. Do not call `buildApp({ mode: "test" })` and do not add a client-authority bypass.

- [ ] **Step 6: Implement idempotent local identity provisioning**

Generate versioned server/channel key JSON under the protected runtime directory, hash credentials before database insertion, use constant-time verification paths already present, and mark only the fixed local server active. Preserve existing StaffAlice/StaffBob password hashes while applying the deterministic canary seed.

- [ ] **Step 7: Start Fastify from the supervisor**

Invoke the exact trusted Node 22.23.2 executable located by the native prerequisite validator with no shell. Pass secrets only through inherited environment and protected file paths. Probe `/readyz` plus a local instance-nonce header before adoption.

- [ ] **Step 8: Run GREEN and bridge regressions**

Run: `cd backend; pnpm exec vitest run tests/local-staff tests/integration/local-staff tests/integration/bridge tests/bridge; pnpm build`

- [ ] **Step 9: Commit**

```powershell
git add backend/src/local-staff backend/tests/local-staff backend/tests/integration/local-staff backend/scripts/provision-local-bridge.mjs backend/src/app.ts backend/src/config.ts backend/package.json launcher/src-tauri/src/local_world/supervisor.rs
git commit -m "feat: add authoritative local staff backend"
```

### Task 7: Signed Backend, SkyMP Server, and Artifact Runtime Bundles

**Files:**
- Create: `launcher/scripts/build_backend_runtime.py`
- Create: `launcher/scripts/build_skymp_server.py`
- Create: `launcher/tests/test_build_backend_runtime.py`
- Create: `launcher/tests/test_build_skymp_server.py`
- Create: `launcher/src-tauri/src/local_world/artifacts.rs`
- Create: `launcher/src-tauri/tests/local_artifact_server.rs`
- Modify: `launcher/scripts/local_test_capsule.py`
- Modify: `launcher/tests/test_local_test_capsule.py`
- Modify: `launcher/scripts/New-LocalTestRelease.ps1`
- Modify: `skymp-plugin/packaging/write-package.mjs`
- Modify: `skymp-plugin/packaging/write-package.test.mjs`

**Interfaces:**
- Backend package inventory component ID: `veloria-local-backend`, entry point `backend/dist/local-staff/server.js`.
- SkyMP server package inventory component ID: `skymp-server`, pinned revision `d85f18d808f877401c4e20484d2c2f6f73cf9caa`, entry point `server/dist_back/skymp5-server.js`.
- Artifact server serves only signed `manifest-v2.json`, `manifest-v2.sig`, `/files/<allow-listed asset>`, and `/packages/<allow-listed package>` from embedded resources on `127.0.0.1:33081`.

- [ ] **Step 1: Write packaging RED tests**

Require deterministic inventories, exact entry points, source revision/license metadata, no development dependency in the backend bundle, no `.git`, PEM, environment, cache, or absolute-path file, and cleanup of read-only Git pack files on Windows failure.

- [ ] **Step 2: Write artifact server RED tests**

Require GET/HEAD only, bounded headers, exact paths, no traversal/encoded traversal, no directory listing, correct content length/type, instance-nonce health response, and graceful stop.

- [ ] **Step 3: Run RED**

Run: `cd launcher; & 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe' -m pytest tests/test_build_backend_runtime.py tests/test_build_skymp_server.py tests/test_local_test_capsule.py -q; cd src-tauri; cargo test --features local-staff-test --test local_artifact_server`

- [ ] **Step 4: Implement backend runtime builder**

Build TypeScript first, create an isolated production dependency tree with pnpm 11.9, copy only `dist`, production `node_modules`, `package.json`, licenses, and a generated SHA-256 inventory, then atomically promote the output.

- [ ] **Step 5: Implement pinned SkyMP server builder**

Clone the exact revision recursively, configure with `BUILD_SERVER=ON`, build target `skymp5-server`, package the server output and Veloria server plugin, include GPL/source notices, and clear Windows read-only attributes only during owned temporary-directory cleanup.

- [ ] **Step 6: Extend the ephemeral capsule**

Add signed `runtimeBundles` records for backend, SkyMP server, fixed Compose, and artifact resources. The local profile identifies bundle IDs and hashes, not host filesystem paths. Continue deleting the ephemeral private key before packaging completes.

- [ ] **Step 7: Implement native artifact server**

Bind loopback only, validate the signed runtime inventory before serving, and retain its listener handle in the supervisor so launcher closure does not stop it. The explicit Stop operation closes it.

- [ ] **Step 8: Run GREEN**

Run: `cd launcher; & 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe' -m pytest tests/test_build_backend_runtime.py tests/test_build_skymp_server.py tests/test_local_test_capsule.py -q; cd src-tauri; cargo test --features local-staff-test --test local_artifact_server`

- [ ] **Step 9: Commit**

```powershell
git add launcher/scripts/build_backend_runtime.py launcher/scripts/build_skymp_server.py launcher/tests/test_build_backend_runtime.py launcher/tests/test_build_skymp_server.py launcher/scripts/local_test_capsule.py launcher/tests/test_local_test_capsule.py launcher/scripts/New-LocalTestRelease.ps1 launcher/src-tauri/src/local_world/artifacts.rs launcher/src-tauri/tests/local_artifact_server.rs skymp-plugin/packaging/write-package.mjs skymp-plugin/packaging/write-package.test.mjs
git commit -m "feat: package local world runtimes"
```

### Task 8: SkyMP Process Integration and Five-Service Vertical Slice

**Files:**
- Create: `launcher/src-tauri/tests/local_world_vertical_slice.rs`
- Create: `backend/tests/integration/local-staff/local-world-vertical-slice.test.ts`
- Modify: `launcher/src-tauri/src/local_world/supervisor.rs`
- Modify: `launcher/src-tauri/src/local_world/process.rs`
- Modify: `skymp-plugin/src/server/index.ts`
- Modify: `skymp-plugin/tests/server.test.ts`
- Modify: `ops/staff-alpha/README.md`

**Interfaces:**
- SkyMP is started with the fixed packaged server entry point, fixed packaged settings, fixed local server ID, protected HMAC key-file environment, and loopback port 7777.
- SkyMP readiness requires TCP availability plus a signed backend admission/channel handshake for the fixed server ID; an arbitrary listener is rejected.

- [ ] **Step 1: Write SkyMP lifecycle RED tests**

Cover missing server bundle, altered server inventory, wrong Node major, foreign port listener, invalid HMAC key version, backend unavailable, unexpected server exit, adoption of a matching surviving server, and explicit stop.

- [ ] **Step 2: Write real five-service vertical-slice RED test**

The test must start disposable MariaDB/Redis, provision the local bridge identity, start Fastify/artifact/SkyMP through supervisor adapters, authenticate StaffAlice, issue/consume one game link, execute one idempotent economy or inventory intent, receive and ACK its signed WebSocket outbox event, then explicitly stop all five services with zero unfinished durable work.

- [ ] **Step 3: Run RED**

Run: `cd launcher/src-tauri; cargo test --features local-staff-test --test local_world_vertical_slice; cd ../../../backend; pnpm exec vitest run tests/integration/local-staff/local-world-vertical-slice.test.ts`

- [ ] **Step 4: Implement fixed SkyMP startup/adoption**

Start the packaged server with the exact trusted Node 22.23.2 executable, fixed working directory, and environment allow-list. Capture stdout/stderr into bounded, redacted rotating logs under Local World app data. Never expose command lines or private paths through the UI.

- [ ] **Step 5: Wire Veloria server plugin to the packaged SkyMP runtime**

Use the existing reference adapter contracts for admission, action intents, outbox sequence reconciliation, and snapshots. Do not persist or validate client movement coordinates in Fastify.

- [ ] **Step 6: Run GREEN and concurrency checks**

Run: `cd skymp-plugin; pnpm test && pnpm build; cd ../launcher/src-tauri; cargo test --features local-staff-test --test local_world_vertical_slice; cd ../../backend; pnpm exec vitest run tests/integration/local-staff/local-world-vertical-slice.test.ts tests/integration/bridge/idempotency-concurrency.test.ts tests/integration/bridge/inventory-concurrency.test.ts`

- [ ] **Step 7: Commit**

```powershell
git add launcher/src-tauri/tests/local_world_vertical_slice.rs launcher/src-tauri/src/local_world/supervisor.rs launcher/src-tauri/src/local_world/process.rs backend/tests/integration/local-staff/local-world-vertical-slice.test.ts skymp-plugin/src/server/index.ts skymp-plugin/tests/server.test.ts ops/staff-alpha/README.md
git commit -m "feat: connect the supervised SkyMP local world"
```

### Task 9: Frontend Command Wiring, Persistence, and Play Relocking

**Files:**
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/local-world-model.ts`
- Modify: `launcher/src/local-world-model.test.ts`
- Modify: `launcher/src/local-view-model.ts`
- Modify: `launcher/src/local-view-model.test.ts`
- Modify: `launcher/src/types.ts`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/tests/local_test_vertical_slice.rs`

**Interfaces:**
- Frontend bridge adds `getLocalWorld()`, `startLocalWorld()`, `retryLocalWorld()`, and `stopLocalWorld()` with no arguments.
- Poll absolute world state at a bounded interval while starting/stopping and otherwise on focus/manual refresh; stale snapshots relock Play.

- [ ] **Step 1: Write UI integration RED tests**

Cover Start→component progress→ready, Retry from Fastify failure, explicit Stop confirmation, launcher close with no stop invocation, reopen/adopt, automatic verification, restored StaffAlice display, logout, stale/unexpected-exit Play relock, and no password restoration.

- [ ] **Step 2: Run RED**

Run: `cd launcher; pnpm exec vitest run src/main.test.ts src/local-world-model.test.ts src/local-view-model.test.ts`

- [ ] **Step 3: Wire commands and absolute-state rendering**

Never optimistically mark a service ready. Every button awaits a native snapshot and replaces the local snapshot atomically. Preserve status visibility when one component fails.

- [ ] **Step 4: Wire startup order in the UI**

On application load: inspect/select Skyrim, get/adopt Local World state, start only after the user presses Start, auto-scan/verify client files, then restore remembered session once Fastify is ready. Do not auto-start the world merely by opening the launcher.

- [ ] **Step 5: Run GREEN, accessibility, and build**

Run: `cd launcher; pnpm exec vitest run && pnpm build; cd src-tauri; cargo test --features local-staff-test --test local_test_vertical_slice --test local_world_contract --test local_world_supervisor`

- [ ] **Step 6: Commit**

```powershell
git add launcher/src/main.ts launcher/src/main.test.ts launcher/src/local-world-model.ts launcher/src/local-world-model.test.ts launcher/src/local-view-model.ts launcher/src/local-view-model.test.ts launcher/src/types.ts launcher/src-tauri/src/lib.rs launcher/src-tauri/tests/local_test_vertical_slice.rs
git commit -m "feat: complete local world launcher workflow"
```

### Task 10: Launcher 0.0.33 Installer, Runbook, and Definitive Gates

**Files:**
- Modify: `launcher/package.json`
- Modify: `launcher/src-tauri/Cargo.toml`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/src-tauri/build.rs`
- Modify: `launcher/scripts/audit-installer.ps1`
- Modify: `launcher/scripts/Test-LocalLauncherRelease.ps1`
- Modify: `launcher/scripts/New-LocalTestRelease.ps1`
- Modify: `launcher/tests/test_local_test_capsule.py`
- Create: `docs/local-world-playtest.md`
- Modify: `ops/staff-alpha/README.md`

**Interfaces:**
- Unified launcher version is exactly `0.0.33`.
- Expected installer is exactly `Kingdoms of Veloria Launcher_0.0.33_x64-setup.exe`.
- Build evidence includes installer SHA-256, runtime inventory digest, pinned SkyMP revision, `privateKeyRetained=false`, and `productionManifestUnchanged=true`.

- [ ] **Step 1: Write version/release RED tests**

Require exact 0.0.33 versions, exact installer selection when older installers coexist, signed runtime inventory inclusion, no PEM/private key, and rejection of a missing/modified backend or SkyMP bundle.

- [ ] **Step 2: Update runbook contract tests**

Require instructions for Start, Retry, Stop, password provisioning, remembered-session restore, file auto-verification, service adoption, log locations without private-path examples, backup preservation, and rollback to the prior installer.

- [ ] **Step 3: Run RED**

Run: `cd launcher; pnpm exec vitest run; & 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe' -m pytest tests/test_local_test_capsule.py -q; powershell -NoProfile -ExecutionPolicy Bypass -File scripts/audit-installer.ps1 -ContractOnly`

- [ ] **Step 4: Apply version and audit changes**

Update all three version surfaces and make the release script select only the exact 0.0.33 installer. Audit installed resources, closed IPC commands, local-only endpoints, runtime hashes, and absence of secrets.

Build `local-world-host.exe` first with `cargo build --release --features local-staff-test --bin local-world-host`, copy it to the Tauri target-triple sidecar name under an ignored `src-tauri/binaries` staging directory, and declare that exact name in `bundle.externalBin`. `build.rs` must reject a missing sidecar or a digest that differs from the signed runtime inventory before the main launcher is packaged.

- [ ] **Step 5: Run definitive source gates**

Run in this order with Node 22.23.2 and pnpm 11.9.0:

```powershell
cd backend
pnpm exec vitest run --no-file-parallelism --maxWorkers=1 --testTimeout=30000
pnpm build
cd ..\skymp-plugin
pnpm test
pnpm build
cd ..\launcher
pnpm exec vitest run
pnpm build
cd src-tauri
cargo test --features local-staff-test
```

Expected: zero active-test failures; only previously documented platform skips are allowed.

- [ ] **Step 6: Build one fresh installer**

Archive only the exact current ignored local release/package directories after confirming they are under `.staff-alpha`. Run `New-LocalTestRelease.ps1` once with the pinned toolchain and a 30-minute bound. Do not overwrite or delete historical archives.

- [ ] **Step 7: Verify the produced installer and runtime**

Run `Test-LocalLauncherRelease.ps1`, confirm the recorded installer hash equals the exact 0.0.33 installer, confirm zero retained PEM/private keys, and install into a disposable Windows profile. Start/adopt/stop the Local World, restore StaffAlice, auto-verify files, launch through SKSE, and confirm the Play gate relocks after explicit stop.

- [ ] **Step 8: Check scope and commit**

Run:

```powershell
git diff --check
git status --short
git diff -- launcher/public/manifest-v2.json launcher/public/manifest-v2.sig
```

Expected: diff check clean, production manifest/signature byte-identical, no generated runtime, credential, key, log, database, or installer staged.

```powershell
git add launcher/package.json launcher/src-tauri/Cargo.toml launcher/src-tauri/tauri.conf.json launcher/src-tauri/build.rs launcher/scripts/audit-installer.ps1 launcher/scripts/Test-LocalLauncherRelease.ps1 launcher/scripts/New-LocalTestRelease.ps1 launcher/tests/test_local_test_capsule.py docs/local-world-playtest.md ops/staff-alpha/README.md
git commit -m "release: build local world launcher 0.0.33"
```

## Final Acceptance Gate

- The installed 0.0.33 launcher can start or adopt MariaDB, Redis, Fastify, artifact server, and SkyMP without repository-only ad-hoc scripts.
- Closing the launcher leaves the world running; **Stop Local World** stops it in the approved order without deleting MariaDB/Redis volumes.
- Veloria files become green after a fresh automatic read-only verification while signed out.
- Remembered StaffAlice/StaffBob sessions restore only after Fastify is ready; the password is never persisted or repopulated.
- An arbitrary listener, altered runtime bundle, expired profile, stale snapshot, failed worker, bad HMAC identity, or unavailable dependency relocks Play.
- One real local bridge action commits state, audit, idempotency, and signed outbox event atomically and survives reconnect/replay.
- Production trust artifacts and all staging/production settings remain unchanged.
