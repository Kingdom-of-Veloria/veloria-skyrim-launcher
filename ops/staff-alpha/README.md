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

MariaDB binds only to `127.0.0.1:33306`; Redis binds only to `127.0.0.1:36379`. The script generates local random database credentials and never prints them.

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

The wrapper prompts twice without echo, sends the two records only through anonymous child stdin, and stores only Argon2id hashes in `veloria_staff_alpha`. It accepts no password argument and writes no password or hash to evidence.

## 5. Build the deterministic SkyMP bridge package

```powershell
node .\skymp-plugin\packaging\write-package.mjs `
  --output "$PWD\.staff-alpha\packages\staff-alpha" `
  --source-date-epoch 1723168800
```

The writer emits only Veloria bridge files and a SHA-256 inventory. It does not package Skyrim, SKSE, SkyMP, Nexus archives, Open Cities, Immersive Citizens, Populated Cities, Seasons, or any other third-party binary. Those components must be acquired and verified by each authorized tester under their own licenses.

## 6. Run the untrusted test-signing rehearsal

```powershell
.\ops\staff-alpha\Invoke-TestSigningRehearsal.ps1 -PythonPath (Get-Command python).Source
```

This creates a one-hour manifest, signs and verifies it with an ephemeral key, then deletes the private key. The result is deliberately marked `launcherTrusted=false`. A real launcher test release still requires the approved launcher signing key in the approved secret store and a two-person signing ceremony; never copy that key into this repository or chat.

## 7. Run the automated multiplayer simulation

```powershell
.\ops\staff-alpha\Invoke-AutomatedPlaytest.ps1 -NodePath (Get-Command node).Source
```

This verifies response-loss idempotency, two-player conservation, reconnect/restart recovery, event ordering/tamper rejection, cell fencing, and no speculative mutation. It is automated simulation evidence, not proof that Skyrim rendered or synchronized correctly.

## 8. Human-only gates

The following cannot be automated or truthfully marked complete without external authority and people:

1. Provision a network-isolated staging host with TLS, MariaDB TLS, Redis TLS, monitoring, and approved secrets.
2. Complete the approved launcher signing-key ceremony and distribute the signed test installer privately.
3. Install the reviewed base profile on two physical Windows PCs with two licensed Skyrim installations and two staff accounts.
4. Run `skymp-plugin/docs/staff-playtest.md` while an operator watches health, outbox, quarantine, durable work, economy, and inventory reconciliation.
5. Record human approvals and decide whether to remain disabled, continue observation, or roll back.

The immersion-lab profile remains disabled throughout the first human test.

## 9. Stop the local rehearsal

```powershell
docker compose --env-file .staff-alpha\runtime.env -f ops\staff-alpha\compose.yaml down
```

This stops containers but retains local named volumes and ignored evidence. Removing those volumes or evidence is a separate destructive action and is not performed by this runbook.
