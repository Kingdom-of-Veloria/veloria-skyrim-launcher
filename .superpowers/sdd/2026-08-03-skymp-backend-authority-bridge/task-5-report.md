# SkyMP Bridge Task 5 Report - Versioned Actions and Durable Idempotency

## Scope

Implemented only SkyMP Bridge Task 5 on base `8b4da5dbffa72bce3238c3e793344c5b84fbe427`:

- strict TypeBox `bridge.observation.v1` envelopes with UUIDv7 idempotency keys, bounded target references, trusted observation context, and closed nested objects;
- `POST /internal/skymp/v1/actions`, authenticated against exact raw bytes before JSON media, schema, or action semantics;
- a typed action registry/handler boundary whose registration owns action version, risk class, rate window, intent-size bound, closed result schema, and semantic result validator;
- active MySQL connection-binding/account identity derivation and transactional authority rechecks;
- Redis complete-result hints plus authoritative MySQL idempotency, request-digest collision handling, and canonical replay bytes;
- one synthetic non-economic observation handler that advances the character event-stream version and writes one pending outbox event;
- atomic durable nonce, action result, gameplay audit, event, and aggregate-version behavior;
- Redis sliding-window limits scoped to authenticated server, derived character, and registered action type, plus a bounded low-risk emergency limiter; and
- production composition using the existing authoritative MySQL pool and TLS Redis adapter.

No movement, combat, position, inventory, currency, pricing, balance, reward, permission, or Task 6+ behavior was added. Routes contain no SQL. No production endpoint, database, Redis instance, or credential was contacted.

## RED evidence

All feature and final verification runs used official Node `v22.23.2`.

- Initial focused RED: three Task 5 unit suites and one MariaDB integration suite failed at import because the requested Task 5 modules did not exist.
- Real-driver RED: MariaDB exposed that replayed JSON can arrive as a parsed driver value rather than only a string; the replay path was changed to validate and canonicalize either representation.
- Atomicity RED/GREEN: a MariaDB trigger forced gameplay-audit insertion failure and verified that action request, event, audit, durable nonce, and stream version all roll back.
- Production-limit interaction RED: with the registry's real 20/minute policy, 50 identical concurrent attempts failed with `rate_limited` when Redis members were random per transport request. Redis and emergency windows now identify an intent by a hash of the idempotency key and exact authenticated request digest, so byte-identical retries neither consume another slot nor let same-key/different-digest collisions bypass the limiter.
- Emergency-limiter RED: repeating the same idempotency key during injected Redis outage incorrectly consumed another emergency slot; the fallback now retains a bounded key-to-first-seen map.
- Replay-validation RED: a syntactically valid stored result containing an aggregate version above MySQL's unsigned `BIGINT` maximum replayed successfully. The validator now requires `1 <= aggregateVersion <= 18446744073709551615` after strict schema validation.
- Review-round authority RED: while an action waited for its account lock, a server disable could commit after the action's earlier nonlocking server read; the action then succeeded from stale authority. A deterministic MariaDB race now proves the account-first transaction takes a current server lock after the wait, returns `permission_denied`, and persists no nonce, action, audit, event, or aggregate change.
- Review-round result RED: missing, extra, unsafe numeric, zero, and above-`uint64` fresh handler results were not governed by a registry-owned result contract. The same closed schema and semantic validator now guard fresh execution and replay, before and after canonical serialization, entirely inside the transaction.

## Durable execution contract

The executor reads an active binding only to obtain the authenticated rate-limit scope, then rechecks server status/environment/capability, binding ownership/state/expiry, account eligibility, actor reference, and nonce freshness inside the mutation transaction. It locks the account first, then takes a current `FOR UPDATE` lock on the server and validates status/environment/actions capability, then locks the binding. This matches admission's shared account-before-server order and never takes a binding before the server, avoiding an inversion with close's server-then-binding order.

For a new digest, the same transaction creates the action request, reserves one character stream sequence, appends one pending observation event, validates the handler result and complete response, canonicalizes it, reparses and revalidates those exact bytes, writes one allow-listed accepted audit, and stores the canonical versioned result. Replays use the identical registry validator and canonical pipeline without invoking the handler. A same-key/different-digest attempt commits only its durable nonce and one sanitized rejected audit, then returns `conflict`; it does not mutate the aggregate or create an event. Any execution, validation, canonicalization, or persistence error rolls the transaction back and returns a safe `temporarily_unavailable` outcome.

Redis complete-result entries are hints only. Every hit, miss, stale hit, outage, restart, and response-loss retry is resolved from authoritative MySQL before a response is returned. A stale non-null hint rolls back its replay transaction, including the durable nonce attempt, before fresh execution.

## Rate and availability contract

The observation registry owns a low-risk limit of 20 distinct intents per 60 seconds and a 256-byte intent ceiling. Redis uses one sorted-set member derived from the idempotency key plus exact request digest under a scope containing authenticated `serverId`, derived `characterId`, and registered `actionType`. The Lua operation removes expired members, admits an existing member before the capacity check, calculates an exact retry-after from the oldest retained member, and adds new members atomically.

An injected Redis failure sends only the low-risk observation action through an in-process emergency limiter capped at 1,024 scopes with a 120-second TTL. The fallback applies the same key-plus-digest identity and fails closed when its scope capacity is full. Registry-classified high-risk actions fail closed immediately; none are registered in Task 5. Task 3 HMAC nonce authentication remains fail closed and was not weakened.

## Verification evidence

- Focused Task 5 unit tests: 3 files, 17 tests passed.
- Real MariaDB `11.4.12` Task 5 integration: 1 file, 16 tests passed, including response-loss replay across Redis hit/miss/stale-hit/outage/restart, audited digest collision, strict fresh/stored-result validation with full rollback, deterministic account/server authority races, admission-compatible locking, and 50 concurrent identical requests with one first execution plus 49 byte-equivalent replays.
- Full Account API plus Bridge suite against disposable MariaDB: 41 files, 559 tests passed on the review-round tree.
- TypeScript build passed under Node 22.
- The host `pnpm.cmd` wrapper is pinned to its own Node 24 runtime, so verification invoked the already-installed project Vitest and TypeScript entrypoints directly with the verified Node 22 executable. No dependency tree was refreshed or replaced.
- The pre-existing untracked root `node_modules/.vite/.../results.json` remained untouched and is excluded from the Task 5 commit.

## Review gate

The initial independent review's Critical and Important findings were resolved before the feature commit. Review fix round 1 then identified two Important gaps: stale server authority after an account-lock wait, and missing registry-owned validation of fresh handler results. Both were reproduced RED and fixed GREEN with real MariaDB rollback/race coverage. The remaining non-blocking coverage note is that the Redis Lua contract is exercised through the required injected adapter rather than a disposable Redis binary.
