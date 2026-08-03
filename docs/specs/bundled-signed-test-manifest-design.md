# Bundled Signed Test Manifest Design

**Project:** Kingdoms of Veloria Launcher  
**Date:** 2026-08-03

## Goal

Replace the installed launcher's `Failed to fetch` verification error with a real offline signature-verification path suitable for private Windows testing.

## Design

The frontend will continue fetching `/manifest-v2.json` and `/manifest-v2.sig` from its own packaged webview origin. Vite will copy both files from `launcher/public/` into the bundled frontend without enabling arbitrary network access.

The test manifest will:

- use schema `2.0.0` and signing key ID `veloria-launcher-development-2026-01`;
- target launcher `0.1.0`, Skyrim `1.6.1170.0`, and SKSE `2.2.6`;
- contain zero managed assets, compatibility rules, and ignored paths;
- use the existing development-only Ed25519 trust root;
- contain no game files, mod files, credentials, private signing material, or repair payloads.

The detached signature will be generated outside the repository from the matching development test key. Only the manifest, 64-byte signature, and existing public key are committed and packaged.

## User Experience

After selecting a valid Skyrim Special Edition directory, Verify will authenticate and parse the bundled manifest through the existing Rust command. Success displays `Ready` and clarifies that the signed offline test manifest contains no managed assets. Repair remains disabled. Play remains non-launching and only shows the existing development-build notice.

Missing, malformed, tampered, expired, or wrongly signed manifest data must continue to fail closed.

## Testing and Packaging

- Add a Rust contract test that verifies the exact bundled manifest and signature with `development_trust_policy()`.
- Add a frontend test for the zero-asset successful status copy.
- Extend the installer audit to require both packaged manifest files and a 64-byte signature.
- Run frontend tests/build, Rust format/Clippy/tests, and installer audit.
- Rebuild the unsigned NSIS installer and record a new SHA-256 fingerprint.

## Deferred Work

Production signing keys, CDN manifests, real managed assets, automatic repair content, login, tickets, and game launching remain outside this test fix.
