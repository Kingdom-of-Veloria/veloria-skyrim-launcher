# Closed-Alpha Rollout and Rollback Runbook

This runbook is human-operated, deploy-disabled guidance for a staff-only closed alpha. Passing preflight is not deployment approval. The packaged reference adapter still requires the supervised two-player staging gate below before use. No automatic rollout, repair, provisioning, cohort activation, or rollback is permitted.

All timestamps and evidence filenames use UTC. Replace every `<PLACEHOLDER>` from an approved operator channel before running a command. Never place a password, token, credential, private key, nonce, HMAC value, raw account identifier, or connection string in evidence, chat, tickets, or command history. Supply sensitive process environment values through the approved secret manager and never echo them.

Before requesting external staging approval, complete the disposable local sequence in `ops/staff-alpha/README.md`. Its passing evidence proves tooling and recovery mechanics only; it cannot provision or authorize the externally managed canary described below.

## Stage 1 — Isolated restore rehearsal

Approval gate: the database owner and incident commander record approval for an isolated restore rehearsal. Do not use a live database or production network route.

1. Create an empty, access-restricted rehearsal database named `<ISOLATED_DATABASE_NAME>`.
2. Restore the approved backup `<BACKUP_FILE>` with the organization’s MariaDB restore procedure.
3. Set `DATABASE_URL` from the secret manager to `<ISOLATED_DATABASE_URL>`; do not paste or capture its resolved value.
4. Record backup SHA256, restore start/end UTC timestamps, row-count reconciliation, and the operator identities in `<EVIDENCE_DIRECTORY>`.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath '<BACKUP_FILE>'
$env:DATABASE_URL = '<ISOLATED_DATABASE_URL>'
```

Exit gate: restore checks reconcile and the database owner signs the restore evidence. Destroy the rehearsal database after evidence retention is confirmed.

## Stage 2 — Migration evidence and preflight evidence

Approval gate: a database reviewer confirms that the immutable migration ledger is contiguous from `001` through `025`, including `025_skymp_admission_challenges.sql`; migration `026` must not exist.

Set only bounded placeholders for the already externally provisioned canary. The preflight performs reads only and cannot seed, repair, enable, or deploy anything.

```powershell
$env:NODE_ENV = 'test'
$env:PUBLIC_ORIGIN = 'https://api.kingdomsofveloria.com'
$env:CLOSED_ALPHA_CANARY_SERVER_ID = '<CANARY_SERVER_UUID>'
$env:CLOSED_ALPHA_CANARY_CHARACTER_IDS = '<STAFF_CHARACTER_UUIDS_COMMA_SEPARATED>'
$env:CLOSED_ALPHA_CANARY_ZONE_ID = '<CANARY_ZONE_UUID>'
$env:CLOSED_ALPHA_COHORT_BOUND = '<APPROVED_COHORT_BOUND>'
$env:CLOSED_ALPHA_MAX_COHORT = '<CLOSED_ALPHA_MAXIMUM>'
$env:CLOSED_ALPHA_MAX_SNAPSHOT_BYTES = '524288'
$env:CLOSED_ALPHA_MAX_OUTBOX_DEPTH = '<APPROVED_OUTBOX_DEPTH>'
$env:CLOSED_ALPHA_MAX_OUTBOX_AGE_SECONDS = '<APPROVED_OUTBOX_AGE_SECONDS>'
pnpm run preflight:closed-alpha | Tee-Object -LiteralPath '<EVIDENCE_DIRECTORY>\preflight-redacted.json'
```

Capture the command exit code, redacted report SHA256, migration evidence, commit SHA, tool versions, and UTC timestamp. A failure stops the procedure; do not repair data from this runbook.

## Stage 3 — One disabled canary

Approval gate: two operators confirm the named canary exists, remains a disabled canary, has only the approved capability allow-list, and has the required active zone membership. Canary accounts, wallets, inventories, and cohort membership must already have been externally provisioned.

Required capabilities are exactly: `admission`, `actions`, `economy.transfer`, `events`, `inventory.mutate`, `world-drop.claim`, `world-cells.lease`, and `world-cells.mutate`.

No command in this stage enables the server. Capture redacted read-only evidence and obtain release-owner sign-off.

## Stage 4 — Manual enable approval and staff-only cohort

Approval gate: release owner, database owner, security operator, and incident commander record manual enable approval. Confirm the staff-only cohort size equals the approved cohort bound and does not exceed the closed-alpha maximum.

After all approvals, one database operator may perform the controlled status transition in a short transaction, substituting the approved server UUID. A second operator verifies exactly one affected row. This command is never run by preflight.

```sql
START TRANSACTION;
UPDATE skymp_servers
SET status = 'active', updated_at = UTC_TIMESTAMP(6)
WHERE id = UNHEX(REPLACE('<CANARY_SERVER_UUID>', '-', '')) AND status = 'disabled';
SELECT ROW_COUNT() AS affected_rows;
COMMIT;
```

Enable the externally managed staff-only cohort only after the canary transition is verified. Do not add accounts or expand the cohort during the observation window.

## Stage 5 — Bounded observation window

Run an explicitly approved `<OBSERVATION_MINUTES>` observation window. Every five minutes capture a UTC timestamp, `GET https://api.kingdomsofveloria.com/readyz` status, sanitized preflight report, outbox depth/age, quarantine count, unfinished durable work, snapshot maximum, and conservation results.

Stop conditions requiring immediate rollback approval are:

- `GET /readyz` returns `503 {"status":"unavailable"}` or authentication failure rates exceed `<AUTH_FAILURE_THRESHOLD>`;
- any quarantined outbox event appears;
- any unfinished durable action or command remains beyond `<DURABLE_WORK_LIMIT_SECONDS>`;
- economy or inventory/world-drop conservation does not reconcile;
- a snapshot exceeds the approved byte cap;
- outbox depth or age exceeds its approved limit;
- worker failure, duplicate mutation, non-monotonic cursor, invalid signature, or unexpected binding is observed.

Do not continue observation after a stop condition. Preserve current evidence and request rollback approval.

## Stage 6 — Explicit rollback procedure

Rollback approval: the incident commander and database owner record the trigger and authorize these manual, reversible steps.

1. Disable the canary and verify exactly one affected row.
2. Revoke its active bridge channel credentials so reconnects fail closed.
3. Disable the externally managed staff cohort without deleting accounts or aggregates.
4. Drain/close active canary connections using the approved operator procedure.
5. Do not delete outbox, ledger, inventory, world-drop, snapshot, action, command, audit, or binding evidence.

```sql
START TRANSACTION;
UPDATE skymp_servers
SET status = 'disabled', updated_at = UTC_TIMESTAMP(6)
WHERE id = UNHEX(REPLACE('<CANARY_SERVER_UUID>', '-', '')) AND status IN ('active', 'draining');

UPDATE bridge_channel_credentials
SET revoked_at = UTC_TIMESTAMP(6)
WHERE server_id = UNHEX(REPLACE('<CANARY_SERVER_UUID>', '-', '')) AND revoked_at IS NULL;
COMMIT;
```

If either update affects an unexpected number of rows, stop and escalate; do not improvise a repair or delete durable state.

## Stage 7 — Post-rollback reconciliation and incident evidence

Approval gate: the database owner reviews post-rollback reconciliation before the incident is closed.

Confirm the canary is disabled, no live credential remains, the staff cohort is disabled, no conflicting active binding remains, cursors are monotonic, snapshots remain within the byte cap, quarantined outbox and unfinished durable counts are understood, and economy plus inventory/world-drop conservation reconcile. Run the read-only preflight again; a failing result remains evidence and is not an instruction to repair.

The incident evidence package contains only redacted reports, SHA256 hashes, commit and migration identifiers, UTC timestamps, approval records, affected-row counts, monitoring graphs without identities, and the written stop condition. A security reviewer verifies that it contains no password, token, credential, connection string, nonce, signing material, raw account identifier, or raw server identifier.

The release owner records one of two outcomes: remain rolled back, or schedule a new separately approved rehearsal. This runbook never authorizes automatic retry or reactivation.

## Staff two-player gameplay gate

Before any closed-alpha observation window, complete the supervised procedure in `skymp-plugin/docs/staff-playtest.md` against the isolated canary. Its base-profile, two-account, response-loss, transfer, drop/claim, cell-fencing, event-interruption, restart, conservation, evidence, and stop-condition requirements are mandatory. The immersion-lab profile remains prohibited. Passing this gate records evidence only; it does not authorize production deployment or cohort expansion.
