# Task 6 Report: Transactional Authoritative Events

## Scope completed

- Added a closed, versioned authoritative-event contract with deterministic payload hashing and HMAC authentication. Draft payloads, final payloads, events, append/audit inputs, and provider key envelopes require exact non-Proxy plain enumerable data properties and are reconstructed field-by-field before canonicalization, signing, verification, or persistence. Provider key versions and non-Proxy secret buffers are copied exactly once.
- Added an external file-backed channel-key provider with current/next verification overlap; key material is not stored in the repository or database.
- Added caller-owned transactional event append with locked per-stream sequence allocation and unsigned 64-bit overflow refusal.
- Added bounded, owner-scoped event leasing with cross-stream `SKIP LOCKED` concurrency, same-stream head-of-line ordering, expiry reclamation, and live-lease-only release/completion. Each claim receives a cryptographically random opaque UUID lease token, and transitions are fenced by owner, token, and attempt using database UTC time.
- Added an explicit scalar gameplay-audit boundary and composed audit plus signed event append into the Task 5 authoritative transaction.
- Added migration 014 for event authentication metadata and the claim index. It intentionally refuses migration when legacy undelivered rows require inspected recovery, while preserving already-delivered legacy history.
- Added migration 015 for unique `BINARY(16)` lease fencing tokens and exact leased-state invariants. Pre-token active leases are cleared and safely requeued so old workers cannot complete them.
- Bound each locked stream to the event payload character before signing, sequence advancement, or outbox insertion.

No Task 7 or later work was added. This task does not add WebSockets, workers, handoffs, movement, combat, inventory, timers, snapshots, or production operations.

## Test-driven evidence

The initial RED tests failed for the absent audit boundary, event contract/MAC, transactional append, and outbox leasing. Additional review-driven RED tests reproduced:

- a later same-stream sequence being claimable while its head was locked;
- legacy unsigned undelivered rows blocking signed stream delivery;
- an expired lease owner being able to release and reschedule work;
- symbol-keyed data bypassing the audit allowlist.
- symbol, hidden, accessor, and custom-prototype properties bypassing payload/event closure;
- a stateful audit getter changing after validation but before persistence;
- a stateful append getter selecting, signing, and updating different streams;
- a payload character not owning the locked event stream;
- stale same-owner workers completing a reclaimed lease;
- caller-backdated expiry transitions and wrong owner/token transitions;
- a shared or aging expiry causing later batch claims, or earlier claims after later work, to be returned expired.
- stateful Proxies changing draft, payload, event, audit, or append fields across validation and use;
- proxied or accessor-backed provider envelopes, key records, and secret buffers producing a self-unverifiable signature.

Each case was fixed before the final verification pass.

## Review

Independent read-only re-review found no remaining Critical, Important, or Minor issues after the exact-object, stream-binding, batch-expiry, migration, lease-transition, audit, and schema corrections.

## Verification

All verification used the official Node.js 22 runtime and a disposable local MariaDB 11.4 instance. No production system was contacted.

- Focused audit, event, and append Proxy regressions: 55 passed.
- Focused transactional outbox, Task 5, and schema integration tests against MariaDB: 55 passed.
- Full Account + Bridge suite, single worker: 46 files and 638 tests passed.
- TypeScript build/typecheck: passed.
- Whitespace/error diff check: passed.

The pre-existing untracked root `node_modules` cache was not modified or included.
