# Task 6 Report: Transactional Authoritative Events

## Scope completed

- Added a closed, versioned authoritative-event contract with deterministic payload hashing and HMAC authentication.
- Added an external file-backed channel-key provider with current/next verification overlap; key material is not stored in the repository or database.
- Added caller-owned transactional event append with locked per-stream sequence allocation and unsigned 64-bit overflow refusal.
- Added bounded, owner-scoped event leasing with cross-stream `SKIP LOCKED` concurrency, same-stream head-of-line ordering, expiry reclamation, and live-lease-only release/completion.
- Added an explicit scalar gameplay-audit boundary and composed audit plus signed event append into the Task 5 authoritative transaction.
- Added migration 014 for event authentication metadata and the claim index. It intentionally refuses migration when legacy undelivered rows require inspected recovery, while preserving already-delivered legacy history.

No Task 7 or later work was added. This task does not add WebSockets, workers, handoffs, movement, combat, inventory, timers, snapshots, or production operations.

## Test-driven evidence

The initial RED tests failed for the absent audit boundary, event contract/MAC, transactional append, and outbox leasing. Additional review-driven RED tests reproduced:

- a later same-stream sequence being claimable while its head was locked;
- legacy unsigned undelivered rows blocking signed stream delivery;
- an expired lease owner being able to release and reschedule work;
- symbol-keyed data bypassing the audit allowlist.

Each case was fixed before the final verification pass.

## Review

Independent read-only review found no remaining Critical, Important, or Minor issues after the concurrency, migration, lease-transition, audit-key, and schema-test corrections.

## Verification

All verification used the official Node.js 22 runtime and a disposable local MariaDB 11.4 instance. No production system was contacted.

- Focused audit and event unit tests: 42 passed.
- Task 6 and schema integration tests against MariaDB: 51 passed.
- Full Account + Bridge suite, single worker: 44 files and 620 tests passed.
- TypeScript build/typecheck: passed.
- Whitespace/error diff check: passed.

The pre-existing untracked root `node_modules` cache was not modified or included.
