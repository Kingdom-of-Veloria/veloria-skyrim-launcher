# Kingdoms of Veloria Launcher

This directory contains the Windows-first Tauri 2 launcher integrity milestone.

## Current test-build capabilities

- Select a Skyrim installation using the native directory picker.
- Verify signed Manifest v2 managed assets.
- Display compatibility warnings without scanning unrelated player files.
- Atomically repair only approved redistributable Veloria assets.
- Store remembered refresh credentials in Windows Credential Manager for no more than 30 days.
- Require a whitelisted account, approved character, signed SkyMP readiness, and a fresh verification before Play unlocks.
- Request a short-lived one-time ticket and launch only root-level `skse64_loader.exe` without a shell.
- Delete the temporary SkyMP ticket handoff automatically after launch.

The bundled manifest is a signed offline development fixture with no distributable SkyMP assets. It proves the trust pipeline but intentionally cannot make a real game client ready. Production Play also requires the three account endpoints documented in `tests/fixtures/launcher-auth-contract.json`.

## Live staging status (August 3, 2026)

- `POST /auth/game-ticket` is present and rejects anonymous requests with `401`, as expected.
- `POST /auth/launcher/login` currently returns `404`.
- `POST /auth/launcher/refresh` currently returns `404`.

The unsigned integration installer may be tested for its local security and interface behavior, but live launcher sign-in remains blocked until the two missing account routes are deployed.

## Verification

From this directory:

```powershell
$env:CI='true'
pnpm install --frozen-lockfile
pnpm test
pnpm build
cd src-tauri
cargo fmt --all --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-targets --all-features
cd ..
powershell -ExecutionPolicy Bypass -File scripts\audit-installer.ps1
powershell -ExecutionPolicy Bypass -File scripts\check-staging-contract.ps1
```

## Build the unsigned Windows test installer

```powershell
pnpm tauri build --bundles nsis
```

The setup executable is generated under `src-tauri\target\release\bundle\nsis\`.

This private test installer is not code-signed. Windows may therefore display a Microsoft Defender SmartScreen **Unknown publisher** warning. A successful build proves the local integration only; it does not prove that the production account routes, signed asset release, or two-client SkyMP synchronization are live.
