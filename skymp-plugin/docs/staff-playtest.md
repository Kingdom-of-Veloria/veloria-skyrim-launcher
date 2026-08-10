# Kingdoms of Veloria Staff Two-Player Playtest

This is a supervised, isolated staging rehearsal. It is not production approval. Stop immediately on any failed integrity check, unknown mod, credential exposure, duplicated gold/item, unsigned event, quarantine entry, non-monotonic cursor, or unreconciled state.

The automated rehearsal in `ops/staff-alpha/Invoke-AutomatedPlaytest.ps1` must pass first. It checks the transport and authority contracts with synthetic players, but it does not replace this human test: only two physical clients can reveal Creation Engine rendering, animation, cell-loading, UI, and real network behavior.

## Prerequisites

- Two Windows PCs with the approved Skyrim SE/AE runtime `1.6.1170`, the signed launcher test release, and two distinct staff accounts.
- The exact signed profile `veloria-staff-alpha-base-v1`; all ten foundation components must pass launcher verification.
- One isolated staging API/database/Redis/SkyMP server identified only by the approved staging IDs.
- A successful backup-restore rehearsal, closed-alpha preflight, and manual approval from the release, database, security, and incident owners.
- UTC evidence folder, sanitized log collection, and an operator ready to disable the canary.

Do not use production credentials. Do not enable `veloria-immersion-lab-v1`, Open Cities, Immersive Citizens, Populated Cities, Seasons, or any unlisted client mod in this playtest.

## Connection and account-link sequence

1. On both PCs, verify the launcher signature, manifest signature, file hashes, runtime, and base profile. Record only pass/fail, artifact SHA-256, commit, and UTC time.
2. Sign in as two different staff accounts. Start Skyrim from the launcher; confirm no plaintext ticket file exists under `Data/Platform/PluginsNoLoad`.
3. Each Skyrim client displays a different one-time link code. Enter each code only into its own still-open launcher and approve it.
4. Confirm both clients reach `ready`, see their own authoritative wallet/inventory, and never see another player's account details.

## Required interaction script

1. Record the starting combined gold and iron-ore quantity using approved read-only reconciliation queries.
2. Player A transfers exactly 25 gold to Player B while the operator drops the first HTTP response after commit. Retry must return the original outcome; balances change once.
3. Player A drops exactly two iron ore. Player B, while in the same trusted world and proximity, claims that drop. The drop disappears once and total ore remains constant.
4. Acquire the approved staging cell lease and mutate one allow-listed test object. A stale fence/version attempt must be rejected without changing state.
5. Interrupt Player A's event channel. Durable controls must disable during recovery, then re-enable only after ordered replay or an authoritative snapshot.
6. Restart only the plugin/server adapter process. Reconnect both clients. No action is repeated and both cursors remain monotonic.

## Evidence and acceptance

Collect sanitized server/plugin/launcher logs, test start/end UTC times, artifact and commit hashes, authoritative final balances, inventory/drop conservation totals, cell revision, cursor sequences, outbox depth/age, quarantine count, and durable-work count. Never collect codes, tokens, HMAC values, raw signed frames, passwords, connection strings, or personal information.

Accept only when both players are `ready`, the transfer/drop/claim each occurred exactly once, total gold and ore equal their starting totals, the cell mutation has one new revision, cursors are monotonic, quarantine is empty, and no durable work remains unfinished.

## Stop and rollback

On any stop condition, make no repair or retry beyond the scripted response-loss retry. Preserve sanitized evidence, disconnect both clients, disable the canary, revoke its active bridge channel credentials, leave all ledgers/outbox/audit rows intact, and follow `backend/docs/closed-alpha-rollout.md`. Reactivation requires a new approval.
