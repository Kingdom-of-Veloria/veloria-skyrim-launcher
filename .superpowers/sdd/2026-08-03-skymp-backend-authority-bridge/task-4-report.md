# SkyMP Bridge Task 4 Report - Atomic Admission and Connection Bindings

## Scope

Implemented only SkyMP Bridge Task 4:

- `POST /internal/skymp/v1/admissions/consume`
- `POST /internal/skymp/v1/connections/:bindingId/close`
- atomic Account API game-ticket consumption, durable nonce reservation, character event-stream allocation, and connection binding
- owned, history-preserving, idempotent connection closure
- fail-closed production admission composition

No Task 5 action gateway, event delivery, gameplay mutation, production deployment, or production service contact was added.

## Authoritative Account API compatibility

- The implementation consumes the existing Account API Task 8 `game_tickets` table, HMAC-SHA-256 ticket digest key, and `veloria:game-ticket:v1\0` domain. It does not redefine ticket storage or keys.
- Account Task 8's persisted purpose is `admission`; the older bridge-plan spelling `skymp_admission` was not introduced because the Task 4 brief makes the completed Account API schema authoritative.
- `accounts.id BINARY(16)` is used as both `account_id` and the v1 `character_id`. No legacy `characters` table is read, changed, or created.
- The exact audience is the configured Account API value `skymp:<environment>:veloria-one`; it is checked against the authenticated server, current database server metadata, and ticket environment.

## RED evidence

All RED and GREEN runs used official Node `v22.23.2`.

- Route RED: `tests/bridge/skymp-admission.test.ts` ran as 1 failing file / 20 failing tests because the Task 4 routes returned `404` before route registration and service composition existed.
- MariaDB RED: `tests/integration/bridge/ticket-concurrency.test.ts` ran against disposable MariaDB `11.4.12` as 1 failing file / 12 failing tests because no admission or close route existed.
- Review-fix RED 1: a deterministic held-account-lock test advanced the trusted clock past both ticket and nonce expiry; the stale implementation returned `200` instead of `403`.
- Review-fix RED 2: Redis-unavailable HMAC authentication returned a schema-rewritten `admission_unavailable` instead of Task 3's `skymp_auth_failed`, and signed malformed JSON returned a schema-rewritten `request_invalid` instead of `invalid_body`.
- Review-fix RED 3: a deterministic held-binding-lock test advanced the trusted clock past nonce expiry; the stale close implementation returned `200` instead of `503`.
- Review-fix RED 4: a deterministic held-server-lock test proved that the durable nonce foreign-key wait could outlive its pre-insert freshness check; the stale close implementation returned `200` instead of `503`.
- Review-fix RED 5: runtime SQL-order instrumentation observed close locking `[binding, server]` instead of the required `[server, binding]`, exposing a deadlock inversion against admission.

## Implementation

- HMAC verification installs immutable, non-enumerable request digest, request timestamp, nonce digest, and nonce expiry fields on the already authenticated SkyMP server context. Raw nonce and signature values do not reach handlers or responses.
- Admission accepts only an exact JSON object containing a 256-bit opaque ticket and bounded SkyMP actor reference. The route uses an 8 KiB limit, rejects unknown fields, and returns fixed safe codes with `Cache-Control: no-store`.
- Production rejects arbitrary injected admission services and requires authoritative admission configuration using the same MySQL pool as server authentication. Bootstrap supplies the Account API ticket digest key and configured audience.
- The admission transaction performs a non-locking digest lookup only to identify the owning account, then follows account-first compatible lock order: account `FOR UPDATE`, ticket-by-digest `FOR UPDATE`, and current server metadata `FOR UPDATE`.
- After locks are acquired, the service re-reads the trusted clock and revalidates ticket expiry, maximum lifetime, durable nonce freshness, ticket purpose/audience/environment, current account `auth_version`, active and verified state, whitelist approval, game readiness, enabled server state, environment, and admission capability.
- In the same transaction it inserts the durable nonce, conditionally consumes the ticket, allocates or reuses the account's character event stream, and creates one active binding. Any denial or dependency failure rolls back every write.
- The response contains exactly `bindingId`, `character.id`, `character.displayName`, `expiresAt`, and `eventStreamId`.
- Close locks only the binding matching both the path ID and authenticated server ID. It rechecks durable nonce freshness after the binding lock, inserts that nonce in the close transaction, advances `active -> closed` with one version increment, preserves the row, and returns the same success for repeat owned close without another version advance. Foreign and absent bindings share `connection_not_found`.
- Task 3 authentication-unavailable and signed-body error codes are preserved through exact TypeBox response unions rather than silently rewritten by Fastify serialization.

## Verification evidence

The real-database tests used a new disposable localhost MariaDB `11.4.12` data directory from the previously checksum-verified official Windows archive. No IONOS, production database, production Redis, or production SkyMP service was contacted.

- Focused Task 4 route suite: 1 file, 22 tests passed.
- Focused Task 4 MariaDB suite: 1 file, 16 tests passed, including 20 concurrent consumes across two enabled servers with exactly one success and nineteen stable denials, BINARY(16) round trips, no partial durable writes, post-lock freshness, lock-order enforcement, and owned close behavior.
- Focused complete bridge suite: 7 files, 149 tests passed.
- Complete Account API and bridge suite against MariaDB: 37 files, 519 tests passed with one worker.
- TypeScript build: `tsc -p tsconfig.json` exited 0 under Node 22.
- `git diff --check`: passed after the final test and build runs.

## Review gate

An independent read-only review identified freshness, response-compatibility, and lock-order issues and no breaking schema conflict. Each issue received a focused failing regression test before its fix. The reviewer re-inspected the final revision, found no remaining Critical, Important, or Minor findings, and returned **Ready to merge: Yes**.

## Safety and repository state

- Routes contain no SQL.
- No response, error, or report includes opaque tickets, ticket hashes, HMAC secrets, raw nonces, email addresses, database URLs, or internal rows.
- Existing migrations were consumed unchanged; no production or legacy table was altered.
- The pre-existing untracked root `node_modules/` was not installed into, purged, staged, or committed.
