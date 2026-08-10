# Kingdoms of Veloria Launcher

This directory contains the Windows-first Tauri 2 launcher. The current Target 1 profile is an **Unsigned Local Staff Test installer** for direct or Vortex deployments only.

SKSE, SkyMP, Open Cities Skyrim, and all Nexus content are third-party prerequisites. These third-party prerequisites are installed manually by each authorized tester. The launcher scans them read-only and never downloads, repairs, bundles, or redistributes them. Mod Organizer 2 is not supported in Target 1; use a direct or Vortex deployment.

## Current test-build capabilities

- Select a Skyrim installation using the native directory picker.
- Verify signed Manifest v2 managed assets.
- Display compatibility warnings without scanning unrelated player files.
- Atomically repair only approved redistributable Veloria assets.
- Store remembered refresh credentials in Windows Credential Manager for no more than 30 days.
- Require a whitelisted account, approved character, signed SkyMP readiness, and a fresh verification before Play unlocks.
- Launch only root-level `skse64_loader.exe` without a shell.
- Approve the one-time `XXXX-XXXX` game-link code through the authenticated launcher without exposing the internal ticket to Skyrim or the filesystem.

The bundled manifest is a signed offline development fixture with no distributable SkyMP assets. It proves the trust pipeline but intentionally cannot make a real game client ready. Staff-alpha Play also requires the login, refresh, and game-link approval endpoints documented in `tests/fixtures/launcher-auth-contract.json`.

## Deployment status

- This checkout does not claim that a live staging deployment has been verified.
- Run `scripts\check-staging-contract.ps1 -ContractOnly` to inspect the expected public endpoint contract without making network requests.
- Run the script without `-ContractOnly` only during an approved isolated staging rehearsal.

The unsigned integration installer may be tested for local security and interface behavior. A real staff-alpha release still requires an approved staging host, reviewed redistributable assets, an external signing key, and the supervised two-player gate.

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

For the exact Local Staff Test sequence, including secure staff credential prompts, ephemeral capsule creation, loopback artifact service, launcher selection, verification, repair, launch, and one-time game link approval, follow `..\ops\staff-alpha\README.md`. Never place a password, signing key, pairing code, or production credential on a command line.

## Prepare a staff-alpha manifest

`samples/release-definition.json` is deliberately expired and uses the non-routable `staging.invalid` host. Copy it to an approved operator-only location, replace the release window and staging host immediately before signing, and keep the private Ed25519 key outside the repository. The generator refuses to sign an already expired definition. Do not replace `public/manifest-v2.json` or its detached signature until the release owner approves the exact generated artifact hashes.
