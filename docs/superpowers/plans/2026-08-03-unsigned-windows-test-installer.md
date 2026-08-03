# Unsigned Windows Test Installer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a verified unsigned NSIS `.exe` installer for the Windows x64 Kingdoms of Veloria Launcher test milestone.

**Architecture:** Complete and commit the already-tested minimal frontend, then enable only Tauri's NSIS bundler. A repository-local audit gates the bundle configuration and forbidden content before the installer is built; the final executable is fingerprinted for handoff.

**Tech Stack:** Tauri 2, Rust 2021, Vanilla TypeScript, Vite, Vitest, pnpm, NSIS, PowerShell.

## Global Constraints

- Product name is `Kingdoms of Veloria Launcher` and version is `0.1.0`.
- Application identifier remains `com.kingdomsofveloria.launcher`.
- The installer is unsigned and intended only for private Windows testing.
- Play must not launch Skyrim or another process in this milestone.
- Do not package Bethesda assets, third-party mod binaries, credentials, private keys, production updater settings, or deployment configuration.
- Do not add shell, process, unrestricted filesystem, updater, or frontend HTTP permissions.
- Build one Windows x64 NSIS setup executable and record its SHA-256 digest and byte size.

---

## File and Responsibility Map

| Path | Responsibility |
|---|---|
| `launcher/src/main.test.ts` | Proves blocking, warning, repair, progress, and non-launching Play behavior. |
| `launcher/src/main.ts` | Implements the approved minimal launcher UI state machine. |
| `launcher/src/types.ts` | Mirrors safe serialized Rust DTOs. |
| `launcher/src/styles.css` | Implements the responsive Veloria test-launcher presentation. |
| `launcher/index.html` | Hosts the single Tauri application root. |
| `launcher/scripts/audit-installer.ps1` | Rejects unsafe bundle settings, permissions, and forbidden tracked/build content. |
| `launcher/src-tauri/tauri.conf.json` | Enables the NSIS bundle and declares approved Windows icon files. |
| `launcher/README.md` | Documents the unsigned test build, verification commands, and SmartScreen expectation. |

### Task 1: Seal the Minimal Frontend Milestone

**Files:**
- Modify: `launcher/index.html`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/styles.css`
- Modify: `launcher/src/types.ts`

**Interfaces:**
- Consumes: `select_game_directory`, `verify_installation`, and `repair_installation` Tauri commands.
- Produces: `renderLauncher(bridge, root)` and a non-launching Play control.

- [ ] **Step 1: Run the existing Phase 6 tests**

Run: `cd launcher; pnpm test`

Expected: all DOM state tests pass. If a test fails, make the smallest test-first correction and rerun the focused test.

- [ ] **Step 2: Run the production frontend build**

Run: `cd launcher; pnpm build`

Expected: TypeScript and Vite finish without errors.

- [ ] **Step 3: Commit only the frontend milestone**

```powershell
git add launcher/index.html launcher/src/main.test.ts launcher/src/main.ts launcher/src/styles.css launcher/src/types.ts
git commit -m "feat: add launcher verification interface"
```

### Task 2: Add a Failing Installer Safety Audit

**Files:**
- Create: `launcher/scripts/audit-installer.ps1`
- Modify: `launcher/src-tauri/tauri.conf.json`
- Modify: `launcher/README.md`

**Interfaces:**
- Consumes: repository files, Tauri configuration, capabilities, and bundle output.
- Produces: exit code `0` only when NSIS is enabled and package boundaries are clean.

- [ ] **Step 1: Write the audit before enabling bundling**

The audit must parse `src-tauri/tauri.conf.json` and fail unless:

```powershell
$config.bundle.active -eq $true
$config.bundle.targets -contains 'nsis'
$config.version -eq '0.1.0'
$config.identifier -eq 'com.kingdomsofveloria.launcher'
```

It must also fail when repository or bundle file names end in `.esm`, `.bsa`, `.ba2`, `.pem`, or `.key`, when text contains `BEGIN PRIVATE KEY`, `github_pat_`, or `VPS_SSH_KEY`, or when capabilities contain `shell:`, `process:`, `updater:`, unrestricted `fs:`, or frontend `http:` permissions. Exclude `.git`, `node_modules`, and Rust `target` dependency intermediates from content scanning; inspect only source/configuration files and final bundle directories.

- [ ] **Step 2: Run the audit and verify the expected failure**

Run: `cd launcher; powershell -ExecutionPolicy Bypass -File scripts/audit-installer.ps1`

Expected: FAIL because `bundle.active` is currently `false` and the NSIS target is not configured.

- [ ] **Step 3: Enable the minimal NSIS bundle**

Update `tauri.conf.json` to:

```json
"bundle": {
  "active": true,
  "targets": ["nsis"],
  "icon": ["icons/32x32.png", "icons/128x128.png", "icons/icon.ico"]
}
```

Do not configure signing, updater endpoints, shell permissions, install hooks, or custom executable arguments.

- [ ] **Step 4: Document the test installer**

Document `pnpm tauri build`, the expected `Unknown publisher` SmartScreen warning, the deferred Play behavior, and the bundle output under `src-tauri/target/release/bundle/nsis/`.

- [ ] **Step 5: Run the audit and commit**

Run: `cd launcher; powershell -ExecutionPolicy Bypass -File scripts/audit-installer.ps1`

Expected: PASS.

```powershell
git add launcher/scripts/audit-installer.ps1 launcher/src-tauri/tauri.conf.json launcher/README.md
git commit -m "build: configure unsigned Windows test installer"
```

### Task 3: Verify and Build the Installer

**Files:**
- Generated: `launcher/src-tauri/target/release/bundle/nsis/*.exe`

**Interfaces:**
- Consumes: completed launcher sources and NSIS configuration.
- Produces: one unsigned Windows x64 setup executable plus SHA-256 and size evidence.

- [ ] **Step 1: Run frontend verification**

Run: `cd launcher; pnpm test; if ($LASTEXITCODE) { exit $LASTEXITCODE }; pnpm build`

Expected: all frontend tests pass and the production frontend builds.

- [ ] **Step 2: Run Rust verification**

Run from `launcher/src-tauri`:

```powershell
cargo fmt --all --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-targets --all-features
```

Expected: formatting, Clippy, and all tests pass cleanly.

- [ ] **Step 3: Run the package-boundary audit**

Run: `cd launcher; powershell -ExecutionPolicy Bypass -File scripts/audit-installer.ps1`

Expected: PASS.

- [ ] **Step 4: Build the NSIS installer**

Run: `cd launcher; pnpm tauri build --bundles nsis`

Expected: Tauri produces one setup `.exe` under `src-tauri/target/release/bundle/nsis/`.

- [ ] **Step 5: Fingerprint the artifact**

```powershell
$installer = Get-ChildItem launcher/src-tauri/target/release/bundle/nsis/*.exe | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Get-FileHash -Algorithm SHA256 $installer.FullName
$installer | Select-Object FullName, Length, LastWriteTime
```

Expected: one existing executable with a non-empty SHA-256 value and non-zero size.

- [ ] **Step 6: Confirm the worktree state**

Run: `git status --short; git log -5 --oneline`

Expected: source changes are committed; generated `target` output remains ignored.
