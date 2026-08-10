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

The tracked sample is deliberately expired and points at the non-routable `staging.invalid` host. Copy it outside the repository, set a short reviewed UTC release window and the approved isolated staging host, then create a temporary test key outside any production secret store:

```powershell
Copy-Item samples/release-definition.json $env:TEMP/veloria-release-definition.json
# Review and update only the temporary copy before continuing.
openssl genpkey -algorithm ED25519 -out test-signing-key.pem
.\.venv\Scripts\veloria-manifest.exe generate --definition $env:TEMP/veloria-release-definition.json --staging-root samples/staging --private-key test-signing-key.pem --output manifest.json --signature-output manifest.json.sig
```

The generator rejects an expired release definition. The generated `manifest.json`, `manifest.json.sig`, and `*.pem` files are ignored by Git. Delete the temporary definition and test key after testing. Production private keys must live only in an approved CI secret store and must never be pasted into chat, committed, logged, or copied to the launcher.

## Policy boundaries

- `managed-strict`: Veloria-owned or explicitly redistributable files only.
- `detect-only`: warnings and official guidance; never modifies a player's file.
- `ignored`: reviewed visual-only locations that are not inventoried or reported.

The repository must not contain Bethesda game files, paid content, third-party mod binaries without redistribution permission, access tokens, game tickets, database credentials, VPS private keys, or production signing keys.

## Current deployment status

Production deployment remains intentionally disabled. The authority backend and staff-alpha SkyMP bridge are implemented, but a signed real-asset launcher release, isolated canary deployment, and supervised two-player Skyrim rehearsal remain separate approval gates and are not completed by this generator.

## Account API boundary

The TypeScript account API lives in `backend/`. Its only production public origin is `https://api.kingdomsofveloria.com`; it is intended to sit behind a TLS-terminating reverse proxy while the Fastify process listens on loopback. Runtime configuration is supplied only through environment variables and is rejected when required production values are missing.

Character-name compatibility is intentionally narrow in V1: Latin-script letters whose compatibility-decomposed base (after removing diacritics) case-folds entirely to ASCII letters, decimal digits, collapsed ordinary spaces, ASCII hyphens, and ASCII apostrophes. Common accented letters such as `É`, `ñ`, and `ü` remain valid; Latin homoglyph bases such as dotless `ı` and Latin alpha `ɑ`, other scripts, and non-Latin combining marks are rejected to keep account identity comparisons auditable and resistant to spoofing.

The password hashing policy is selected once at process startup with `ARGON2_MEMORY_COST_KIB` (19,456–131,072; default 65,536), `ARGON2_TIME_COST` (2–5; default 3), and `ARGON2_PARALLELISM` (1–4; default 1). Invalid values stop configuration loading, and request handling cannot override the bound Argon2id costs.

```powershell
cd backend
pnpm.cmd install --frozen-lockfile
pnpm.cmd test -- tests/health.test.ts
pnpm.cmd build
```

`backend/scripts/check-database-connectivity.mjs` is a read-only deployment preflight. It requires `DATABASE_URL`, verifies TLS, reads only the server version, selected database name, and row counts for `accounts`, `account_sessions`, `characters`, and `game_tickets`, and exits nonzero unless every count is zero. Run it only against a disposable local database during development; run it against IONOS only from the intended Fastify VPS during the production preflight. Never paste a database URL into a command, chat, or repository.
