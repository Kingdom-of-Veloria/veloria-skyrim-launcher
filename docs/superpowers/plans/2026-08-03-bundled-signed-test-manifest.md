# Bundled Signed Test Manifest Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make offline verification succeed in the unsigned Windows test installer using an authenticated zero-asset Manifest v2 payload.

**Architecture:** Package same-origin manifest and detached signature files through Vite. Verify their exact bytes with the existing Rust development trust policy, keep repair empty, and retain the non-launching Play behavior.

**Tech Stack:** Tauri 2, Rust, Ed25519, Vanilla TypeScript, Vite, Vitest, PowerShell, NSIS.

## Global Constraints

- Commit and package no private signing material.
- Package no Skyrim, Bethesda, Creation Club, or mod assets.
- Do not add frontend network permissions or production CDN configuration.
- Keep Play non-launching.
- Rebuild the unsigned NSIS installer at version `0.1.0`.

---

### Task 1: Add Failing Offline Manifest Contracts

**Files:**
- Create: `launcher/src-tauri/tests/bundled_manifest_contract.rs`
- Modify: `launcher/src/main.test.ts`
- Modify: `launcher/scripts/audit-installer.ps1`

**Interfaces:**
- Consumes: `development_trust_policy()` and `verify_and_parse_manifest(...)`.
- Produces: proof that the packaged files authenticate and that zero managed assets display a clear success state.

- [ ] Write a Rust test that loads `../../public/manifest-v2.json` and `.sig`, verifies them with `development_trust_policy()`, and asserts zero assets.
- [ ] Write a frontend test asserting a successful zero-component report displays `Ready` and `Signed offline test manifest verified; no managed assets listed.`
- [ ] Extend the audit to require both public files and require the detached signature length to equal 64 bytes.
- [ ] Run the focused tests and audit; confirm they fail because the public files and new copy do not exist.

### Task 2: Package the Signed Zero-Asset Manifest

**Files:**
- Create: `launcher/public/manifest-v2.json`
- Create: `launcher/public/manifest-v2.sig`
- Modify: `launcher/src/main.ts`

**Interfaces:**
- Consumes: development public key `veloria-launcher-development-2026-01`.
- Produces: same-origin signed bytes accepted by `verify_installation`.

- [ ] Add a canonical Manifest v2 JSON payload with supported runtimes, no assets/rules/patterns, and an expiry after the private test window.
- [ ] Generate its 64-byte detached Ed25519 signature outside the repository using the matching development test key; save only the signature.
- [ ] Add the zero-asset success copy without changing the blocking rules.
- [ ] Run focused frontend/Rust tests and audit; confirm all pass.
- [ ] Commit source, tests, public manifest, and signature.

### Task 3: Rebuild and Verify the Corrected Installer

**Files:**
- Generated: `launcher/src-tauri/target/release/bundle/nsis/Kingdoms of Veloria Launcher_0.1.0_x64-setup.exe`

**Interfaces:**
- Consumes: verified sources and packaged public files.
- Produces: replacement unsigned installer and SHA-256 evidence.

- [ ] Run frontend tests/build, Rust formatting/Clippy/tests, and installer audit.
- [ ] Run `pnpm tauri build --bundles nsis`.
- [ ] Confirm the built `dist` and installer resources include both manifest files.
- [ ] Record installer size, SHA-256, and unsigned Authenticode status.
- [ ] Confirm the Git worktree is clean.
