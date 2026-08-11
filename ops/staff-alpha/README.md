# Staff-Alpha Rehearsal Operations

This directory drives an isolated local rehearsal. It does not authorize production deployment, enable a real canary, publish a launcher release, or replace the supervised Skyrim playtest. Generated passwords, dumps, package artifacts, signing material, logs, and evidence stay under ignored `.staff-alpha/` storage.

## Prerequisites

- Docker Desktop with a responding engine.
- Node `22.23.2` and pnpm `11.9.0`.
- Python 3.12 with this repository installed (`python -m pip install -e ".[test]"`).
- No production environment variables or credentials in the shell.

## 1. Start disposable data services

From the repository root:

```powershell
.\ops\staff-alpha\New-LocalStaffAlpha.ps1
docker compose --env-file .staff-alpha\runtime.env -f ops\staff-alpha\compose.yaml ps
```

MariaDB binds only to `127.0.0.1:33306`; Redis binds only to `127.0.0.1:36379`. The script generates local random database credentials and an opaque local instance identity, and never prints them. The installed 0.0.33 Local Staff Test launcher uses an equivalent current-user-only runtime file under `%LOCALAPPDATA%\Kingdoms of Veloria\LocalWorld` rather than the repository rehearsal directory.

## 2. Apply the immutable migration ledger

Load the ignored environment file into a local hashtable, set `NODE_ENV=test` and `DATABASE_URL` for this process only, build `backend/`, then invoke `backend/scripts/run-migrations.mjs`. The packaged command is `pnpm db:migrate`; operators with multiple Node versions should verify `node --version` and `pnpm --version` first.

Expected output:

```json
{"schemaVersion":1,"status":"applied"}
```

## 3. Rehearse backup restoration

```powershell
.\ops\staff-alpha\Invoke-BackupRestoreRehearsal.ps1
```

The script writes an ignored dump, restores it into a uniquely named `veloria_restore_YYYYMMDDHHMMSS` database, compares table counts, records a SHA-256, and drops only that rehearsal database. It never drops or overwrites the source database.

## 4. Create the disabled local canary and two-person cohort

```powershell
.\ops\staff-alpha\Initialize-LocalCanary.ps1
```

The seed is local-only and deterministic. It creates one disabled synthetic server, exactly two synthetic staff identities, eight exact capabilities, one zone/cell/test object, 1,000 combined gold, and eight combined iron ore. It issues no bridge channel credential and cannot admit a real player.

Activate only those two local identities from an interactive console after the seed completes:

```powershell
.\ops\staff-alpha\Set-LocalStaffCredentials.ps1 -NodePath (Get-Command node).Source
```

The wrapper prompts without echo for the exact local identities `StaffAlice` and `StaffBob`, sends the two records only through anonymous child stdin, and stores only Argon2id hashes in `veloria_staff_alpha`. It accepts no password argument and writes no password or hash to evidence.

The wrapper uses `Read-Host -AsSecureString`; do not substitute plaintext command arguments.

## 5. Build the Local Staff Test launcher and ephemeral capsule

Confirm `node --version` is `v22.23.2` and `pnpm --version` is `11.9.0`, then run:

```powershell
$nodePath = (Get-Command node).Source
$pnpmPath = (Get-Command pnpm.cmd).Source
$pythonPath = (Get-Command python).Source
$skyrimRoot = Read-Host 'Enter the Skyrim installation folder for this local build'
.\launcher\scripts\New-LocalTestRelease.ps1 `
  -NodePath $nodePath `
  -PnpmPath $pnpmPath `
  -PythonPath $pythonPath `
  -SkyrimRoot $skyrimRoot
```

The build embeds the expiring `LOCAL STAFF TEST` profile and its public verification key. It also builds the signed SkyMP client package from the pinned reviewed revision. The ephemeral private key must be deleted by the capsule builder. The unsigned installer is test-only and is never a trusted production release.

## 6. Start the loopback artifact server

```powershell
.\launcher\scripts\Start-LocalArtifactServer.ps1 `
  -ReleaseRoot "$PWD\.staff-alpha\local-release"
```

For legacy command-line rehearsals, keep this terminal open. It serves exact signed Veloria-owned artifacts and the single approved SkyMP package only on loopback. The 0.0.33 Local Staff Test launcher instead controls the signed Local World sidecar, which starts or adopts the five reviewed local components without exposing commands or secrets to the UI.

## 7. Launch and approve the game link

Install the unsigned launcher on the staff PC. In the launcher:

1. If Skyrim is absent, use **Install Skyrim** to open its official Steam page. Complete installation before continuing.
2. Use **Select Skyrim** for a direct or Vortex deployment. Mod Organizer 2 is not supported in Target 1. Selection immediately performs an offline read-only scan.
3. Use **Install Prerequisites**. The launcher processes missing components in dependency order. SKSE, Address Library, SSE Engine Fixes, Skyrim Platform, and Open Cities open only their reviewed official pages and remain manual installations.
4. For SkyMP, **Install Prerequisites** downloads only the signed SkyMP client package from the loopback artifact server. SkyMP is distributed under GPL-3.0 from the pinned source revision disclosed in the launcher notice. No Nexus archive is bundled or downloaded by Veloria.
5. After each manual installation, use **Scan Installed Files**. Scanning works while the backend is offline and never repairs or replaces a file.
6. Use **Install / Verify Veloria Files** only after the loopback artifact server is running. Existing valid files are verified in place; missing or invalid signed Veloria-owned files are repaired automatically. It never changes Skyrim, SKSE, Open Cities, or another Nexus-managed file.
7. If an operation shows **FAILED — RETRY**, correct the reported prerequisite or restart the loopback artifact server, then retry. A failed download or promotion preserves existing files and the prior completed scan remains visible.
8. Sign in as `StaffAlice` or `StaffBob` and select **PLAY LOCAL TEST** only when all fresh gates pass. If the launcher reports that the local account database is offline, start the local server stack before retrying.
9. After Skyrim starts, enter the displayed code in **Approve Game Link**. The code is cleared before the network request and is never persisted.

Stop immediately if a remote URL appears, the profile is expired, the wallpaper or manifest hash differs, a private key remains, a third-party file changes, or Play unlocks with a failed gate.

## 8. Build the deterministic SkyMP bridge package

```powershell
node .\skymp-plugin\packaging\write-package.mjs `
  --output "$PWD\.staff-alpha\packages\staff-alpha" `
  --source-date-epoch 1723168800
```

The writer emits only Veloria bridge files and a SHA-256 inventory. It does not package Skyrim, SKSE, Nexus archives, Open Cities, Immersive Citizens, Populated Cities, Seasons, or any other Nexus-distributed binary. The separate release wrapper builds only the reviewed SkyMP client source at the disclosed revision and packages it with its GPL-3.0 notice.

## 9. Run the untrusted test-signing rehearsal

```powershell
.\ops\staff-alpha\Invoke-TestSigningRehearsal.ps1 -PythonPath (Get-Command python).Source
```

This creates a one-hour manifest, signs and verifies it with an ephemeral key, then deletes the private key. The result is deliberately marked `launcherTrusted=false`. A real launcher test release still requires the approved launcher signing key in the approved secret store and a two-person signing ceremony; never copy that key into this repository or chat.

## 10. Run the automated multiplayer simulation

```powershell
.\ops\staff-alpha\Invoke-AutomatedPlaytest.ps1 -NodePath (Get-Command node).Source
```

This verifies response-loss idempotency, two-player conservation, reconnect/restart recovery, event ordering/tamper rejection, cell fencing, and no speculative mutation. It is automated simulation evidence, not proof that Skyrim rendered or synchronized correctly.

The sanitized JSON must report `humanPlaytestComplete=false`. It may contain UTC timestamps, test names, and SHA-256 values only—never tokens, private paths, pairing codes, account identifiers, passwords, or connection strings.

## 11. Human-only gates

The following cannot be automated or truthfully marked complete without external authority and people:

1. Provision a network-isolated staging host with TLS, MariaDB TLS, Redis TLS, monitoring, and approved secrets.
2. Complete the approved launcher signing-key ceremony and distribute the signed test installer privately.
3. Install the reviewed base profile on two physical Windows PCs with two licensed Skyrim installations and two staff accounts.
4. Run `skymp-plugin/docs/staff-playtest.md` while an operator watches health, outbox, quarantine, durable work, economy, and inventory reconciliation.
5. Record human approvals and decide whether to remain disabled, continue observation, or roll back.

The immersion-lab profile remains disabled throughout the first human test.

## 12. Stop the local rehearsal

Use **Stop** in the launcher's Local World panel. The legacy rehearsal command remains `docker compose --env-file .staff-alpha\runtime.env -f ops\staff-alpha\compose.yaml stop redis mariadb`.

This stops containers but retains local named volumes and ignored evidence. It never runs `down -v`. Removing volumes or evidence is a separate destructive action and is not performed by this runbook.

### SkyMP supervised boundary

The launcher starts the signed SkyMP server bundle only with the reviewed Node 22.23.2 runtime, the packaged `server-settings.json`, the fixed local server identity, and the protected server-key file. The server listens on loopback port 7777 and loads only `VeloriaBridgeServer.js` as its gamemode. Secrets are inherited through an allow-listed environment and never appear in command arguments or UI messages.

SkyMP is not considered ready merely because port 7777 is open. The Veloria server plugin must first complete its HMAC-authenticated backend channel handshake and publish a short-lived signed readiness receipt. The launcher checks both TCP and that receipt; a foreign listener, stale receipt, altered key version, unavailable backend, or exited server keeps **Play** locked.

On explicit **Stop**, the launcher terminates SkyMP first, removes the readiness receipt, then stops the artifact server, Fastify, Redis, and MariaDB in reverse dependency order. Closing only the launcher window does not request a stop. Reopening the launcher may adopt a surviving world only after every component-specific identity and readiness proof matches.
