# Authoritative Economy Transfer Design

**Status:** Approved written specification
**Date:** 2026-08-05
**Project:** Kingdoms of Veloria
**Scope:** Rebaselined Phase 2 Task 11, `economy.transfer.v1`

## 1. Purpose

Task 11 adds the first durable economy mutation to the existing SkyMP Backend Authority Bridge. It supports a transfer of gold from one admitted playable character to another without introducing a second API, idempotency store, audit path, event bus, or authority model.

The user-approved Phase 2 roadmap begins after the completed Phase 1 Tasks 1-10 and explicitly assigns the authoritative economy to Phase 2 Task 11. This rebaseline does not erase the bridge fault-injection and operational-runbook work from the earlier bridge-only numbering; the relevant fault-injection gates are incorporated below, while broader bridge operations remain separate maintenance scope.

The implementation extends the authenticated SkyMP action gateway at `POST /internal/skymp/v1/actions`. It reuses the existing HMAC request authentication, nonce replay protection, action registry, durable `action_requests`, sanitized gameplay audit, character event streams, signed transactional outbox, replay and snapshot machinery, authenticated WebSocket delivery, and Redis acceleration.

The goal is conservation and deterministic recovery: every accepted transfer debits and credits exactly once, every durable retry returns the stored authoritative outcome, and any failure leaves all economic and event state unchanged.

## 2. Authority boundaries

### 2.1 Game client

The game client is untrusted. It may ask to transfer a positive amount to a target SkyMP actor reference. It must not provide or decide:

- the source account or character identity;
- the target account or character identity;
- balances, wallet versions, transaction identifiers, or ledger values;
- an idempotency key, correlation identifier, request signature, or server nonce;
- whether the transfer is accepted;
- any speculative inventory or currency mutation.

The client renders currency changes only after the SkyMP adapter receives and applies a verified authoritative event or accepted authoritative response.

### 2.2 Trusted SkyMP adapter

The authenticated SkyMP server adapter:

- owns the live actor references and world-instance observation;
- generates the UUIDv7 idempotency key and correlation identifier;
- binds the source actor reference to an active backend binding;
- transmits the target as an opaque SkyMP actor reference;
- signs the canonical HTTPS request with the approved HMAC protocol;
- waits for an authoritative outcome and does not invent balances;
- applies ordered signed events idempotently.

The adapter does not calculate or persist the transfer itself.

### 2.3 Fastify backend

The backend is authoritative for identity resolution, wallet balances, transaction history, ledger entries, idempotency outcomes, audit records, stream sequencing, and signed events. In v1, `accounts.id` is also the playable `character_id` and is stored as `BINARY(16)`.

Redis remains a disposable acceleration layer for rate limits and completed-request hints. MariaDB remains authoritative when Redis is empty, stale, or unavailable.

After authentication and identity preflight, the executor performs a bounded durable-outcome probe before consuming the high-risk mutation rate limit. A same-server, same-key, same-digest completed or rejected outcome is schema-validated and replayed without consuming the mutation allowance. A same-key, different-digest request conflicts. Only a genuinely new mutation enters the high-risk Redis-backed limiter. The authenticated transport limits, nonce guard, body limit, connection limits, and a separate bounded replay-query budget still protect this read-only path; Redis failure cannot turn an already durable outcome into `429` or `503`.

## 3. Scope and non-goals

Task 11 includes:

- one gold wallet per eligible v1 character;
- transfer-only currency mutations;
- a balanced two-entry immutable ledger;
- durable accepted and domain-rejected outcomes;
- one signed ordered event for each participant;
- reference-adapter support for the new action and event;
- real MariaDB concurrency, replay, rollback, and fault-injection coverage.

Task 11 does not include:

- minting, burning, rewards, vendors, taxes, banking, loans, escrow, or multiple currencies;
- inventory or world-drop persistence;
- client-supplied coordinates, movement, teleport, combat, or proximity authority;
- Redis Streams, a message broker, or a second outbox worker;
- implicit wallet creation during a transfer;
- public client access to the internal action route.

Initial wallet funding requires a separately specified trusted credit or migration mechanism. No player-facing mint capability is introduced here.

## 4. Action contract

### 4.1 Transport

The action uses the existing endpoint:

`POST /internal/skymp/v1/actions`

The request must pass the existing raw-body HMAC verification, timestamp window, nonce replay guard, authenticated server lookup, request body limit, and production lifecycle checks before semantic action processing.

The authenticated server must be active and have both `actions` and `economy.transfer` capabilities. The new action is high risk and receives a separate bounded rate limit.

### 4.2 Envelope

The action envelope remains contract version 1 and adds a discriminated `economy.transfer.v1` member to the existing strict TypeBox action-envelope union:

```json
{
  "contractVersion": 1,
  "actionVersion": 1,
  "bindingId": "019b0000-0000-7000-8000-000000000001",
  "idempotencyKey": "019b0000-0000-7000-8000-000000000002",
  "correlationId": "019b0000-0000-7000-8000-000000000003",
  "actionType": "economy.transfer.v1",
  "targets": [
    { "type": "actor", "reference": "target-skymp-actor-reference" }
  ],
  "observation": {
    "actorReference": "source-skymp-actor-reference",
    "worldInstance": "active-world-instance",
    "observedAt": "2026-08-05T12:00:00.000Z"
  },
  "intent": {
    "amountMinor": "100"
  }
}
```

All object schemas use `additionalProperties: false`.

The transfer requires exactly one target with `type: "actor"`. The intent contains only `amountMinor`. Source and target character IDs, balances, transaction type, reason strings, and nested idempotency fields are forbidden.

`amountMinor` is canonical base-10 text matching `^[1-9][0-9]{0,18}$`. It is decoded only after schema validation and must be between `1` and the signed MariaDB `BIGINT` maximum, `9223372036854775807`. It is never converted through JavaScript `Number`.

### 4.3 Identity resolution

The source character is derived from the authenticated `bindingId`. The source observation actor reference must match that active binding.

The target character is resolved from an active, unexpired `game_connections` row whose `server_id` matches the authenticated SkyMP server and whose `actor_reference` matches the one target reference. The target account must remain active, game-ready, approved, and email-verified. The source and target character IDs must differ.

The backend does not trust a client or adapter to provide either durable character ID. A stale, closed, expired, ambiguous, or cross-server target fails closed.

### 4.4 Accepted response

The accepted response is canonical JSON and is stored in `action_requests.response_payload`:

```json
{
  "version": 1,
  "code": "accepted",
  "actionType": "economy.transfer.v1",
  "actionVersion": 1,
  "correlationId": "019b0000-0000-7000-8000-000000000003",
  "result": {
    "transactionId": "019b0000-0000-7000-8000-000000000004",
    "amountMinor": "100",
    "balanceMinor": "400",
    "walletVersion": "2"
  }
}
```

The response reports only the source character's new balance and wallet version. It does not expose the target's private balance, account identity, idempotency key, internal database state, SQL errors, or stack traces.

The route sets `Cache-Control: no-store`.

### 4.5 Durable rejected response

State-dependent domain rejections use the same canonical response envelope and a strict registered result schema. For insufficient funds:

```json
{
  "version": 1,
  "code": "insufficient_funds",
  "actionType": "economy.transfer.v1",
  "actionVersion": 1,
  "correlationId": "019b0000-0000-7000-8000-000000000003",
  "result": {
    "amountMinor": "100"
  }
}
```

For a target balance or wallet-version limit:

```json
{
  "version": 1,
  "code": "balance_limit_exceeded",
  "actionType": "economy.transfer.v1",
  "actionVersion": 1,
  "correlationId": "019b0000-0000-7000-8000-000000000003",
  "result": {
    "amountMinor": "100"
  }
}
```

Rejected responses disclose neither current balance nor the target identity. The action result contract becomes a discriminated accepted/rejected union. A handler returns a typed domain outcome instead of throwing for durable domain rejections. The executor validates the outcome, writes the appropriate audit projection, stores `action_requests.state = 'rejected'`, stores the canonical body and stable response code, and commits without wallet, ledger, sequence, or outbox changes.

## 5. Persistence model

Migration `021_authoritative_economy.sql` is additive. Migration numbering and checksums remain immutable, and the migration must not use `IF NOT EXISTS` to hide drift.

### 5.1 `character_wallets`

- `character_id BINARY(16) NOT NULL PRIMARY KEY`
- `balance_minor BIGINT NOT NULL DEFAULT 0`
- `version BIGINT UNSIGNED NOT NULL DEFAULT 1`
- `created_at DATETIME(6) NOT NULL`
- `updated_at DATETIME(6) NOT NULL`
- foreign key `character_id -> accounts(id) ON DELETE RESTRICT`
- checks `balance_minor >= 0` and `version >= 1`

Migration 021 backfills one wallet for every existing account. The account creation lifecycle is extended in the same release so every subsequently created account receives a wallet transactionally. A transfer never upserts a missing wallet.

Deployment drains or stops old account-writer instances before enabling the new registration path. After the new code is active, an idempotent reconciliation statement inserts wallets for any accounts created in the migration-to-deploy window. The release gate requires a zero-row result from the missing-wallet preflight before `economy.transfer` capability is enabled.

### 5.2 `economy_transactions`

- `id BINARY(16) NOT NULL PRIMARY KEY`, generated as trusted UUIDv7
- `action_request_id BINARY(16) NOT NULL UNIQUE`
- `source_character_id BINARY(16) NOT NULL`
- `target_character_id BINARY(16) NOT NULL`
- `amount_minor BIGINT NOT NULL`
- `correlation_id BINARY(16) NOT NULL`
- `created_at DATETIME(6) NOT NULL`
- foreign keys to `action_requests(id)` and both `accounts(id)`, all `ON DELETE RESTRICT`
- check `amount_minor > 0`
- check `source_character_id <> target_character_id`
- indexes on `(source_character_id, created_at, id)`, `(target_character_id, created_at, id)`, and `correlation_id`

The table records transfer headers only. It does not contain speculative `MINT` or `BURN` modes.

### 5.3 `economy_ledger_entries`

- `transaction_id BINARY(16) NOT NULL`
- `entry_number TINYINT UNSIGNED NOT NULL`
- `character_id BINARY(16) NOT NULL`
- `delta_minor BIGINT NOT NULL`
- `balance_after_minor BIGINT NOT NULL`
- `wallet_version BIGINT UNSIGNED NOT NULL`
- primary key `(transaction_id, entry_number)`
- unique key `(transaction_id, character_id)`
- index `(character_id, transaction_id)`
- foreign keys to the transaction and wallet, both `ON DELETE RESTRICT`
- checks: entry number is 1 or 2, delta is nonzero, balance is nonnegative, and wallet version is positive

Every transaction writes exactly two entries: source `-amount_minor` and target `+amount_minor`. Their deltas must sum to zero. MariaDB cannot fully express the exact two-row conservation rule as a simple check constraint, so the transaction service and invariant tests enforce it.

## 6. Atomic execution and lock order

All authoritative work occurs on one `mysql2/promise` `PoolConnection` inside the existing transaction wrapper. Connections are always released. Any thrown or injected failure rolls back the entire unit.

The global lock order is deterministic:

1. Source and target `accounts` rows ordered by binary ID.
2. The authenticated `skymp_servers` row.
3. Source and target `game_connections` rows ordered by binary binding ID.
4. The security nonce and durable `action_requests` reservation or replay row.
5. Source and target `character_wallets` rows ordered by binary character ID.
6. Source and target `character_event_streams` rows ordered by binary stream ID.
7. Matching `bridge_stream_recovery` rows in the same stream order.

Before the transaction, the backend performs a read-only target lookup to discover the candidate target binding and character IDs. Those values are hints only. After transaction start, both accounts and both bindings are locked in the order above and the target actor reference, server ownership, account eligibility, connection state, and expiry are revalidated. If the mapping changes between discovery and lock acquisition, the action fails closed without mutation.

The economy action requires a batch event append path so both streams are locked and sequenced in this order. Calling the existing single-stream append helper twice without ordered pre-locking is not sufficient.

After all authority rows are revalidated under lock, the transaction:

1. verifies both wallets exist and the amount is valid;
2. rejects insufficient source funds;
3. rejects a target addition that would exceed signed `BIGINT`;
4. increments both wallet versions exactly once;
5. updates both wallet balances;
6. inserts one transaction header and two balanced ledger entries;
7. writes allow-listed gameplay audits;
8. appends one signed ordered event to each participant stream;
9. stores the canonical accepted response and completes `action_requests`;
10. commits.

No network send occurs inside the database transaction.

## 7. Durable idempotency and rejection behavior

The trusted SkyMP adapter generates the UUIDv7 idempotency key. The request's canonical HMAC-verified digest binds that key to the exact envelope.

- Same authenticated server, key, and digest: return the exact stored HTTP status and canonical body without another mutation.
- Same server and key with a different digest: return `409 conflict`, write a sanitized rejection audit, and perform no domain mutation.
- Concurrent first attempts: the unique `(server_id, idempotency_key)` constraint serializes them; the loser replays the winner's stored outcome.
- Redis loss or restart: fall through to MariaDB and preserve exactly-once logical execution.

Domain rejections whose answer is authoritative and state-dependent are durable. `insufficient_funds` and `balance_limit_exceeded` store `action_requests.state = 'rejected'`, a stable response code, and a schema-validated canonical response. Reusing that key always returns the same rejection even if balances later change. A new player attempt requires a new trusted idempotency key.

Authentication failures, malformed envelopes, missing capabilities, rate limits, and transient infrastructure failures do not create durable economic outcomes.

Stored responses are parsed, validated against the registered action response schema, canonicalized, and compared before replay. Corrupt or incompatible stored payloads fail closed as `temporarily_unavailable`; they are never treated as cache misses that could re-execute a financial mutation.

## 8. Audit and event contracts

### 8.1 Gameplay audit

The action registry becomes registration-driven for typed accepted and rejected outcomes and for audit projection rather than hard-coding `bridge.observation.v1`. Economy audit records contain only allow-listed scalar fields. They do not contain balances, request bodies, actor references, secrets, nonces, signatures, or idempotency keys.

An accepted transfer records one audit projection for each affected wallet, with `aggregate_type = 'character-wallet'`, the relevant character ID, and before/after wallet versions. A durable rejection records a source-side rejection with null versions.

### 8.2 Signed authoritative events

Each participant receives one `economy.transfer.committed.v1` event on their existing character stream. The source event has `direction: "debit"`; the target event has `direction: "credit"`.

The payload contains:

- `version: 1`
- `actionType: "economy.transfer.v1"`
- `aggregateVersion`: that participant's character-stream sequence
- `transactionId`: trusted UUIDv7
- `characterId`: the participant receiving the event
- `direction`: `debit` or `credit`
- `amountMinor`: canonical decimal text
- `balanceMinor`: that participant's authoritative resulting balance
- `walletVersion`: that participant's wallet version

The outer event retains the existing UUIDv7 event ID, stream ID, sequence, `schemaVersion: 1`, creation time, SHA-256 payload digest, HMAC key version, and MAC. The idempotency key is never emitted. The payload `version` must equal the outer `schemaVersion`.

The new event uses the existing authoritative-event HMAC domain and key-rotation rules. Its canonical payload key order is:

`actionType`, `aggregateVersion`, `amountMinor`, `balanceMinor`, `characterId`, `direction`, `transactionId`, `version`, `walletVersion`.

The backend and reference adapter share a golden canonical-payload, SHA-256 digest, and MAC fixture for both debit and credit directions. Unknown keys, key reordering that does not canonicalize to the golden bytes, unknown schema versions, or unknown event types fail closed.

Both events, both sequence increments, both wallet mutations, both ledger entries, audits, and the action outcome commit in the same transaction. Existing WebSocket delivery, acknowledgement, replay, quarantine, and snapshot controls remain authoritative.

The reference SkyMP adapter adds a strict handler for this event. It verifies the outer MAC and digest, stream sequence, payload schema, intended character, and wallet version before applying the confirmed display state. It applies an absolute balance and wallet version, never an arithmetic debit or credit. State is applied only when the incoming wallet version is newer; an equal version with identical balance is an idempotent duplicate, while an equal version with a different balance fails closed and requests reconciliation. Tests cover response-first, event-first, duplicate, and reordered delivery so the source UI never applies a debit twice.

### 8.3 Wallet snapshot recovery

Task 11 extends the existing bridge snapshot mechanism with `economy.wallet.snapshot.v1`. Its payload contains exactly:

- `version: 1`
- `snapshotType: "economy.wallet.snapshot.v1"`
- `characterId`
- `balanceMinor` as canonical decimal text
- `walletVersion` as canonical decimal text
- `streamSequence` as canonical decimal text
- `generatedAt` as UTC ISO-8601 milliseconds

The outer snapshot uses `schemaVersion: 1`. The snapshot provider reads the wallet and character stream in one consistent database transaction, stores the existing SHA-256 payload digest in `bridge_snapshots`, and serves the snapshot only through the authenticated channel to the server owning the active binding. The payload `streamSequence` must exactly equal both the outer `throughSequence` and outer `aggregateVersion`. The adapter validates those cross-field equalities, schema, digest, character identity, and monotonic wallet version, replaces its displayed wallet state with the absolute snapshot values, advances to `streamSequence`, and then requests later events. Economy events cannot be pruned past a consumer gap unless a valid wallet snapshot at or beyond the pruning boundary exists. Tests cover snapshot creation, cross-field mismatch, tampering, stale snapshots, gap recovery, and replay after the snapshot boundary.

## 9. Stable errors

External responses use only stable codes. HTTP status is reconstructed from a frozen code-to-status mapping; it is not independently stored in `action_requests`:

- `400 request_invalid` or `invalid_action`
- `401 skymp_auth_failed`
- `403 permission_denied`
- `409 conflict`, `insufficient_funds`, or `balance_limit_exceeded`
- `429 rate_limited`, with bounded `Retry-After`
- `503 temporarily_unavailable`

The precise classification is:

- missing wallet or missing character stream: non-durable `503 temporarily_unavailable` because deployment invariants are broken;
- closed, expired, disabled, ineligible, ambiguous, or wrong-server target: non-durable `403 permission_denied`;
- self-transfer or invalid amount syntax/range: non-durable `400 request_invalid`;
- insufficient funds: durable `409 insufficient_funds`;
- target balance overflow or wallet-version exhaustion: durable `409 balance_limit_exceeded`;
- stream sequence exhaustion, stream quarantine, signing/key failure, or database failure: non-durable `503 temporarily_unavailable` with full rollback.

No response includes raw SQL, database constraint names, internal actor or account IDs beyond the established safe contract, arbitrary exception text, credentials, or stack traces.

## 10. Required verification

Implementation follows RED-GREEN-refactor TDD. The acceptance gate includes:

### 10.1 Migration and contract tests

- migration 020 to 021 succeeds on MariaDB 11.4;
- duplicate migration numbering and checksum drift fail;
- exact columns, signedness, checks, foreign keys, and indexes are asserted;
- unsigned or public calls fail before semantics;
- the internal route requires both capabilities and the HMAC/nonce boundary;
- strict TypeBox schemas reject extra fields, client identities, nested idempotency, noncanonical amounts, self-transfer, and wrong target shapes;
- no `/api/v1/economy/transfer` public route exists.

### 10.2 Atomicity and idempotency tests

- a successful transfer proves both balances and versions, one transaction header, two opposite ledger entries summing to zero, two audit projections, one completed action outcome, two signed events, and two sequence increments commit together;
- insufficient funds creates one durable rejection and no wallet, ledger, or outbox mutation;
- replaying that rejection after later funding returns the original rejection;
- response loss followed by the same key and digest returns byte-identical success;
- the same key with a changed amount or target returns conflict;
- Redis flush or unavailability does not permit duplication;
- corrupt stored outcomes fail closed without re-execution.

The existing authenticated `requestDigest` is SHA-256 over the exact raw request-body bytes. It is not a semantic JSON digest. A retry must reuse the exact serialized body bytes, including the original correlation ID and UUIDv7 idempotency key, while using fresh valid transport timestamp and nonce headers. Semantically equivalent but byte-different JSON conflicts under the same idempotency key.

### 10.3 Concurrency and boundary tests

- ten independent transfers competing for insufficient total funds cannot overdraw the source;
- fifty concurrent copies of the same request produce one logical transfer;
- opposite-direction transfers use deterministic lock order, avoid deadlock, and conserve total currency;
- values beyond JavaScript's safe integer range remain exact;
- target overflow, missing wallets, stale bindings, closed or expired accounts, wrong-server targets, and unavailable event streams fail safely;
- a target actor mapping or connection state changed between preflight discovery and transactional locking fails closed;
- bounded generated transfer sequences preserve total currency and nonnegative balances after every commit and replay.

### 10.4 Fault injection and delivery tests

Inject failure at each wallet update, transaction insert, each ledger insert, audit insert, signing operation, first and second event insert, sequence update, and action completion. Every injected failure must leave wallet balances and versions, ledger rows, audit rows, action outcome, outbox rows, and stream sequences unchanged.

Both events must verify their digests and MACs and reconcile through duplicate delivery, acknowledgement loss, disconnect, replay, and snapshot fallback.

The full existing Python, backend, launcher, and Rust suites must remain green. Verification uses the repository-pinned Node 22 and pnpm 11.9 commands against disposable local MariaDB. Production systems and credentials are out of scope.

## 11. Rollout and operational safeguards

The feature is disabled unless the authenticated server has the `economy.transfer` capability. Rollout proceeds through local integration, private SkyMP adapter testing, and a limited closed-alpha cohort. The operator dashboards must expose transfer acceptance, durable rejection, conflict, replay, rollback, event quarantine, and latency counts without high-cardinality identities or sensitive payloads.

Before enabling a funded cohort, operators must complete backup restoration rehearsal, wallet and ledger conservation preflight, outbox replay rehearsal, and rollback procedure verification. No automatic minting or production wallet funding is authorized by this task.

## 12. Backlog boundaries

The submitted Task 12 inventory draft is retained only as test-idea input. It requires a separate approved design that derives identities from bindings, treats spatial facts as trusted SkyMP observations, uses BINARY UUIDs, and reuses the bridge transaction and event pipeline.

The submitted Task 13 cell draft is not authoritative as written. A player actor cannot become the durable cell host, and client timestamps cannot define lease expiry. Any future cell persistence design must use authenticated SkyMP server or zone authority and a backend clock.

The submitted Task 14 Redis Streams dispatcher is rejected. The durable delivery path remains the existing MySQL transactional outbox over authenticated WebSockets. Redis is not a message broker in this architecture.

## 13. Implementation verification evidence

Task 11 acceptance was completed on 2026-08-05 with Node 22.23.2 and pnpm 11.9.0 against disposable `11.4.12-MariaDB-ubu2404` and Redis `7.4-alpine` services. After the first independent-review fix round, the Task 8 acceptance files passed 28 tests with no skips; the focused economy gate passed 65 tests with no skips; and the full backend gate passed 908 tests, with 10 unrelated pre-existing skips. Launcher tests passed 21 tests, Python passed 32 tests, and Rust passed 52 tests with none ignored. Backend and launcher builds passed, and both npm audits reported no known vulnerabilities.

The injected rollback matrix covered both wallet updates, transaction insertion, both ledger insertions, both accepted-audit insertions, signing, both stream-sequence updates, both outbox-event insertions, and action completion. The gate also covered response loss, real Redis flush and outage, acknowledgement loss, a MariaDB-backed `EventChannelSession` disconnect and byte-identical fresh-session replay, duplicate delivery, poisoned events, and signed wallet-snapshot fallback. RED acceptance cases required affected-row enforcement for both stream-sequence updates and durable action finalization, and corrected action-route telemetry to use the validated economy action type.

The rollout gate now uses the real SkyMP server repository boundary. It creates and reloads an ordinary actions-only server, proves the closed-alpha server does not yet exist while one wallet is missing, inserts exactly one wallet, requires `countMissingWallets() === 0`, proves a second reconciliation pass inserts zero, and only then creates and reloads the explicit closed-alpha server with `economy.transfer`. The repository has no separate capability-enablement operation, so the acceptance gate makes this release ordering explicit at the available creation boundary. No production system or credential was contacted, and no inventory, spatial authority, Redis Streams, mint, burn, or event-pruning behavior was added.

The repository's backend lint command remains unable to start because ESLint 10.8.0 has no `eslint.config.js`, `eslint.config.mjs`, or `eslint.config.cjs`; this pre-existing tooling issue was diagnosed but not used to weaken any test or widen Task 11 behavior. The upstream-blocked Linux-only `glib 0.18.5` advisory (GHSA-wrw7-89jp-8q8g / RUSTSEC-2024-0429) remains disclosed: current Tauri/Wry/GTK dependencies retain it for the Linux target, while the Windows target dependency tree does not compile it.
