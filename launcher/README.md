# Kingdoms of Veloria Launcher

This directory contains the Windows-first Tauri 2 launcher integrity milestone.

## Current test-build capabilities

- Select a Skyrim installation using the native directory picker.
- Verify signed Manifest v2 managed assets.
- Display compatibility warnings without scanning unrelated player files.
- Atomically repair only approved redistributable Veloria assets.
- Keep Play non-launching until the authentication and game-start milestone is designed and implemented.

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
```

## Build the unsigned Windows test installer

```powershell
pnpm tauri build --bundles nsis
```

The setup executable is generated under `src-tauri\target\release\bundle\nsis\`.

This private test installer is not code-signed. Windows may therefore display a Microsoft Defender SmartScreen **Unknown publisher** warning. Production distribution, code signing, automatic updates, login, game tickets, and launching Skyrim are intentionally deferred.
