# Kingdoms of Veloria

Private engineering repository for the Kingdoms of Veloria launcher, server integration, and platform specifications.

## Manifest generator

The Python generator creates a deterministic launcher manifest from an explicit, reviewed release definition. It hashes only listed `managed-strict` assets and signs the canonical JSON with a detached Ed25519 signature. It does not scan a player's Skyrim installation, infer redistribution rights from file extensions, deploy to the VPS, or publish signing keys.

Requirements:

- Python 3.11 or newer
- Skyrim target `1.6.1170.0`
- SKSE target `2.2.6`

### Local setup and tests

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e ".[test]"
.\.venv\Scripts\python.exe -m pytest -v
```

### Safe sample generation

Create a temporary test key outside any production secret store:

```powershell
openssl genpkey -algorithm ED25519 -out test-signing-key.pem
.\.venv\Scripts\veloria-manifest.exe generate --definition samples/release-definition.json --staging-root samples/staging --private-key test-signing-key.pem --output manifest.json --signature-output manifest.json.sig
```

The generated `manifest.json`, `manifest.json.sig`, and `*.pem` files are ignored by Git. Delete the temporary test key after testing. Production private keys must live only in an approved CI secret store and must never be pasted into chat, committed, logged, or copied to the launcher.

## Policy boundaries

- `managed-strict`: Veloria-owned or explicitly redistributable files only.
- `detect-only`: warnings and official guidance; never modifies a player's file.
- `ignored`: reviewed visual-only locations that are not inventoried or reported.

The repository must not contain Bethesda game files, paid content, third-party mod binaries without redistribution permission, access tokens, game tickets, database credentials, VPS private keys, or production signing keys.

## Current deployment status

Production deployment remains intentionally disabled. The public SkyMP listener, permanent ticket bridge, and real two-client synchronization test are separate gates and are not completed by this generator.
