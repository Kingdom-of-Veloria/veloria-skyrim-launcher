# Task 2 Report: SkyMP bridge persistence

## Status and commits

- Status: complete.
- Base commit: `b8c8bbae4c57053e4c0f3e89a18c8e4e92246aa2`.
- Baseline implementation commit: `ccdca830a416b6bbf7e81914aad9b562f49a05ca` (`feat: add SkyMP bridge persistence`).
- Final commit: `HEAD` at the accompanying `fix: harden SkyMP bridge persistence` commit. `HEAD` avoids a self-referential immutable hash while keeping the report in the reviewed fix range.

## Delivered files and interfaces

- `backend/src/db/migrations/002_skymp_authority_bridge.sql`: the 11-table durable bridge schema.
- `backend/src/db/transaction.ts`: `withTransaction<T>(pool, operation)` acquires, begins, commits or rolls back, and releases exactly one connection.
- `backend/src/bridge/repositories/{servers,connections,actions,events,nonces,audit}.ts`: typed direct-`mysql2` operations. Mutation APIs require a caller-supplied `PoolConnection`; none creates a pool or a transaction.
- `backend/tests/bridge/repository-boundary.test.ts`: transaction ownership, supplied-connection mutation, safe JSON decoding, bigint precision, and safe error boundary tests.
- `backend/tests/integration/bridge/schema.test.ts`: disposable MariaDB schema invariants.

## Schema decisions

- All bridge tables use InnoDB, `utf8mb4`, `DATETIME(6)` UTC application timestamps, strict ASCII-binary UUID columns with validation checks, and `ON DELETE RESTRICT` foreign keys. There are no deletion cascades.
- Monotonic event, cursor, stream, snapshot, and version values use `BIGINT UNSIGNED`; monetary-capable action values use signed `BIGINT` minor units. No floating-point columns are present.
- State values use bounded `VARCHAR` plus `CHECK`, never database `ENUM`. JSON is limited to versioned action-response, event, and snapshot payloads.
- Durable idempotency is unique on `(server_id, idempotency_key)` and event ordering is unique on `(stream_id, sequence_number)`. Explicit expiry, delivery-state, stream, and correlation indexes support cleanup and transactional dispatch.
- `skymp_servers` contains only public identity, status, and key-version metadata. `bridge_channel_credentials` stores a fixed binary digest only. Nonces and snapshot payloads are digest-bound. Worker lease names are unique and include owner and expiry.

## RED/GREEN evidence

- RED: under official Node `v22.20.0`, the repository-boundary suite failed because the requested repository modules did not exist. The schema suite initially failed before the migration existed, and later exposed two corrected test-environment issues: the MariaDB image has no Docker `HEALTHCHECK`, and its synthetic predecessor tables needed the same strict ASCII UUID collation as bridge FKs.
- GREEN: official Node `v22.20.0` completed `repository-boundary.test.ts` with 5 passing tests and the disposable `mariadb:11.4` integration suite with 1 passing test.
- Build: `tsc -p tsconfig.json` passed under official Node `v22.20.0`.
- Diff: `git diff --check` passed.

## Isolation and self-review

- Integration used a fresh, automatically removed Docker MariaDB `11.4` container and only synthetic rows/tables. No IONOS or production database, API, account, ticket, credential, or secret was contacted, stored, or logged.
- Reviewed foreign keys and retention semantics: bridge history is retained under `RESTRICT`; expiration is indexed for operational pruning rather than implicit destructive cascades. Repositories compose caller-owned transactions for action, audit, sequence, outbox, cursor, lease, snapshot, and nonce work.
- Reviewed secret-bearing fields: none exist for server or channel secret material; channel and nonce values are fixed-size digests. Repository decode and operational errors use safe bridge error codes rather than SQL or connection details.

## Concerns

- This repository snapshot does not include the predecessor `001_unified_accounts.sql`; the disposable test creates minimal synthetic `accounts`, `characters`, and `game_tickets` tables with matching ASCII-binary UUID FKs. Deployment must apply the bridge migration only after the account migration establishes the same UUID representation.
- The workspace default Node is 24, which pnpm rejects for this Node 22-only project. Verification used a temporary official Node 22.20.0 binary and direct local Vitest/TypeScript entrypoints; the temporary runtime was removed after verification.

## Fix round 1 evidence

- Added canonical lowercase ASCII UUID `CHECK` constraints for every bridge UUID identifier and UUID foreign-key column. Bounded non-UUID values remain intentionally unconstrained by UUID format: actor references, lease names/owners, public names, state, and key-version metadata retain their own bounded column types.
- Added fail-closed version-envelope checks for action responses, outbox events, and snapshots. MariaDB `CHECK` expressions use `COALESCE(..., 0)` because a missing JSON path otherwise evaluates to `UNKNOWN`; outbox payload versions must also equal the positive integer `schema_version`.
- Added `BridgeRepositoryError` with safe `conflict`, `invalid_record`, and `unavailable` codes. A connection proxy redacts raw `mysql2` failures for every Task 2 repository method while retaining duplicate-key conflict classification for later idempotency work.
- Reworked first lease acquisition to a single `INSERT ... ON DUPLICATE KEY UPDATE` ownership transition, followed by a typed ownership read. Two concurrent MariaDB transactions produce exactly one winner without a raw duplicate-key error.
- Expanded the disposable MariaDB 11.4 suite to assert all required bridge foreign keys exactly, UUID constraint coverage and rejection, JSON/state CHECK rejection, UTF-8/InnoDB/index rules, lease name/owner/expiry, snapshot uniqueness/digest, non-UTC-session `DATETIME` stability, and concurrent lease acquisition.
- Fresh verification: official Node `v22.20.0` ran 16 focused tests (12 repository-boundary plus 4 MariaDB integration) with zero failures; `tsc -p tsconfig.json` and `git diff --check` passed. Docker resources were disposable and automatically stopped; no production connection or secret was used.
- Dependency gate remains: predecessor account tables are synthetic test parents with ASCII-binary UUID IDs. This Task 2 migration must follow account migration 001 that establishes the same representation; no account migration was defined or changed.

## Fix round 2 evidence

- `findActionRequest` and `reserveNextSequence` now preserve `BridgeRepositoryError` instances emitted by the redacted `mysql2` boundary. Malformed persisted JSON, invalid action state, missing sequence rows, and invalid numeric values still use the explicit `bridge_repository_invalid_record` domain error.
- Added focused regressions that inject credential-bearing `ER_ACCESS_DENIED` errors into both methods and assert the typed `BridgeRepositoryError` with code `bridge_repository_unavailable`; neither raw URL nor credential-bearing message is exposed.
- Fresh official Node `v22.20.0` verification: repository-boundary suite passed 14 tests, `tsc -p tsconfig.json` passed, and `git diff --check` passed. No database/container was started for this read-path-only fix.
