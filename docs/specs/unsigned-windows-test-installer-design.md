# Unsigned Windows Test Installer Design

**Project:** Kingdoms of Veloria Launcher  
**Date:** 2026-08-03  
**Target:** Windows x64 test distribution

## Goal

Package the existing Tauri 2 launcher milestone as an installable Windows `.exe` for local testing. The installer is intentionally unsigned and is not a public production release.

## Package Format

Use Tauri's NSIS bundler to produce one Windows setup executable. NSIS is the primary test format because it provides a familiar installation wizard and a single file that can be copied to another Windows test computer.

The application version remains `0.1.0`, the identifier remains `com.kingdomsofveloria.launcher`, and the product name remains `Kingdoms of Veloria Launcher`.

## Included Functionality

The installed launcher will include the approved verifier milestone:

- select a Skyrim installation through the native directory picker;
- authenticate signed Manifest v2 data before trusting it;
- verify only signed managed and detect-only paths;
- report blocking integrity failures separately from compatibility warnings;
- repair only approved redistributable assets using guarded HTTPS downloads and atomic replacement;
- prevent overlapping verification and repair operations;
- keep private filesystem paths inside the Rust process.

The Play control remains non-launching. A successful verification may unlock its visual state, but selecting Play must only display that game launching is unavailable in this build.

## Package Boundaries

The installer must not contain:

- Skyrim, Bethesda, Creation Club, `.esm`, `.bsa`, or `.ba2` assets;
- third-party mod binaries that lack redistribution approval;
- signing private keys, passwords, tokens, SSH keys, database credentials, or VPS configuration;
- production auto-update configuration;
- unrestricted shell, process, filesystem, or frontend HTTP permissions;
- an implementation that starts Skyrim or connects to the game server.

The unsigned installer may trigger a Microsoft Defender SmartScreen warning identifying an unknown publisher. This is expected for this private test build and must be communicated clearly; the warning must not be bypassed programmatically.

## Configuration Changes

Enable Tauri bundling for the NSIS target and provide installer metadata suitable for Windows x64. Reuse an existing original Veloria icon if it satisfies Tauri's Windows icon requirements; otherwise create a simple original Veloria application icon without importing third-party artwork.

No updater endpoints, deployment workflows, or production certificates will be added.

## Verification

Before packaging:

1. Run the frontend test suite and production frontend build.
2. Run Rust formatting, Clippy with warnings denied, and all Rust tests.
3. Run the repository package-boundary audit.
4. Build the Tauri NSIS bundle.
5. Confirm the `.exe` exists and record its SHA-256 digest and size.
6. Inspect the bundle output to ensure no forbidden asset or secret type was included.

The milestone is complete only when the installer executable exists locally and all applicable checks pass. A successful compilation alone is not completion.

## Deferred Production Work

Public distribution, Windows code signing, automatic updates, launcher login, game tickets, actual game launch, CDN production manifests, and GitHub release publishing remain separate future milestones.
