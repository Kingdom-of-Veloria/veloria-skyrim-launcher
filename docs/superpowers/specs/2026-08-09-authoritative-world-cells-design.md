# Authoritative World Cells Design

**Status:** Approved for Task 13 implementation

## Purpose

Task 13 adds backend-owned authority for provisioned world zones, cells, and persistent object state. An authenticated SkyMP server can acquire a short lease for one cell, renew that lease, and apply an allowed object-state transition while it holds the current fencing token. A newly authoritative server receives a complete absolute snapshot before it begins serving the cell.

This service is deliberately server-scoped. It does not use character bindings, player observations, client coordinates, or the character action envelope. SkyMP remains authoritative for movement, combat, physics, and transient actors. MariaDB remains authoritative for the durable world-cell state defined here.

## Non-goals

Task 13 does not:

- accept player, account, character, binding, actor, coordinate, timestamp, or world-drop relocation fields;
- create zones, cells, objects, memberships, or allowed states at runtime;
- persist arbitrary JSON state or execute arbitrary engine commands;
- validate movement, combat, proximity, or physics;
- modify inventory, wallets, world drops, character event streams, or the transactional outbox;
- introduce Redis Streams, a Redis message broker, or a second event pipeline;
- replicate high-frequency state between game clients.

Provisioning remains an operator-controlled database or migration concern outside this API.

## Authority boundary

The only caller is a SkyMP server authenticated by the existing TLS/HMAC boundary. The route obtains the server ID and capability set exclusively from `request.skyMpServer`. Request bodies cannot supply or override server identity.

The service revalidates the server status, environment, required capability, zone membership, cell status, and lease state inside the MariaDB transaction. HMAC verification before the handler is necessary but is not treated as durable authorization because the server or membership can be revoked concurrently.

Required capabilities are:

- `world-cells.lease` for acquire and renew commands;
- `world-cells.mutate` for object-state mutation commands.

Unknown or disabled definitions, inactive membership, revoked capability, and cross-zone access return `permission_denied` without revealing which provisioning record is absent.

## Transport contract

### Route

`POST /internal/skymp/v1/world-cells/commands`

The Fastify route uses:

- `skyMpAuthenticated: true`;
- `skyMpJsonBody: true`;
- `Cache-Control: no-store`;
- a 16 KiB request-body limit;
- strict TypeBox schemas with `additionalProperties: false`.

The request is a discriminated union with common fields:

- `contractVersion: 1`;
- `commandVersion: 1`;
- `commandType`;
- server-generated UUIDv7 `idempotencyKey`;
- UUID `correlationId`;
- an exact typed `intent`.

The three v1 commands are:

1. `world-cell.acquire-lease.v1`
   - intent: `zoneKey`, `cellKey`
2. `world-cell.renew-lease.v1`
   - intent: `cellId`, `leaseId`, `fencingToken`
3. `world-cell.mutate-object-state.v1`
   - intent: `cellId`, `leaseId`, `fencingToken`, `objectDefinitionId`, `expectedObjectVersion`, `targetStateKey`

Fencing tokens, aggregate revisions, definition versions, and object versions are canonical unsigned decimal strings on the wire. JavaScript `number`, JSON numeric currency-style values, exponential notation, leading zeroes, signs, whitespace, floats, and values above MariaDB `BIGINT UNSIGNED` are rejected.

Zone, cell, object, and state keys use an ASCII identifier pattern and case-sensitive ASCII-binary database collation. Absolute client expiration times and requested durations are not accepted. The backend grants a fixed 30-second lease from one MariaDB transaction timestamp.

### Accepted responses

Acquire returns:

- cell ID;
- backend-generated UUIDv7 lease ID;
- fencing token;
- backend-computed lease expiration;
- an authoritative cell snapshot containing zone and cell definition versions, cell revision, and all active provisioned objects ordered by binary object ID;
- for each object: definition ID/key/version, state key, and object version.

Renew returns the unchanged lease ID and fencing token plus a new backend-computed expiration based on the current database time.

Mutation returns the immutable change ID, resulting cell revision, object definition ID, target state key, and resulting object version.

All accepted and durable rejected responses are validated against the exact schema, canonicalized to UTF-8 JSON bytes, hashed with SHA-256, and stored. Durable replay returns the exact original bytes and HTTP status without re-executing a lease or state mutation.

### Stable rejection codes

Transport and security failures use:

- `request_invalid` (400);
- `skymp_auth_failed` (401);
- `permission_denied` (403);
- `conflict` (409 for an idempotency digest conflict);
- `request_too_large` (413);
- `unsupported_media_type` (415);
- `temporarily_unavailable` (503).

Durable semantic rejections use HTTP 409:

- `cell_lease_held`;
- `cell_lease_expired`;
- `cell_lease_fenced`;
- `object_unavailable`;
- `object_state_invalid`;
- `object_state_unchanged`;
- `object_version_conflict`;
- `world_state_limit_exceeded`.

`cell_lease_held` may return a bounded retry delay or expiration, but never the current holder server ID.

## Database model

Migration `024_authoritative_world_cells.sql` creates normalized InnoDB tables using `BINARY(16)` identifiers, UTC `DATETIME(6)`, `BIGINT UNSIGNED` versions, restrictive foreign keys, and no JSON or floating-point columns.

### Provisioned definitions

- `world_zones`: immutable ID and `zone_key`, definition version, active/disabled status, timestamps.
- `world_cells`: immutable ID, owning zone, `cell_key`, definition version, active/disabled status, timestamps. `(zone_id, cell_key)` is unique.
- `world_zone_server_memberships`: `(zone_id, server_id)` primary key, active/disabled status, timestamps.
- `world_object_definitions`: immutable ID, owning cell, `object_key`, definition version, active/disabled status, timestamps. `(cell_id, object_key)` is unique.
- `world_object_allowed_states`: provisioned `(object_definition_id, state_key)` primary key.

The allowed-state table provides a closed per-object codec without embedding arbitrary payloads in commands or state rows.

### Mutable authority state

- `world_cell_states`: one row per cell with monotonic `revision` and timestamps.
- `world_object_states`: one row per object definition with redundant `cell_id`, current allowed state key, monotonic object version, and timestamp. Compound foreign keys prove that the object belongs to the cell and the state is allowed for that object.
- `world_cell_leases`: one persistent row per cell containing zone, holder server, backend-generated UUIDv7 lease ID, monotonic fencing token, acquisition, renewal, and expiration timestamps. Rows are retained after expiry so takeover cannot reuse an old lease generation.

### Durable command and change records

- `world_cell_commands`: server-scoped idempotency record containing command ID, authenticated server ID, idempotency key, request digest, command type/version, cell ID, correlation ID, received/completed/rejected state, HTTP status, response code, canonical response bytes, response digest, and timestamps. `(server_id, idempotency_key)` is unique.
- `world_object_state_changes`: append-only mutation record containing change ID, command ID, cell/object/server IDs, fencing token, from/to states, before/after object versions, resulting cell revision, correlation ID, and timestamp.

The change table requires exactly one version increment and one cell revision per committed mutation, rejects unchanged states, and has unique command and `(cell_id, cell_revision)` constraints. MariaDB triggers fail closed on update or delete, making the application-visible log immutable.

Stored response bodies use `MEDIUMBLOB`, are capped by the service at 512 KiB, and must match their stored SHA-256 digest and canonical schema before replay. A cell snapshot is capped at 2,048 active objects; larger cells reject with `world_state_limit_exceeded` and must be provisioned as smaller cells.

## Lease and fencing semantics

- Database time is the only lease clock.
- Initial acquisition uses fencing token `1`.
- Every acquisition creates a new random lease ID. Every acquisition after an expired lease increments the fencing token exactly once, even if the same server reacquires.
- A live lease cannot be reacquired; only renew can extend it.
- Renew retains the current lease ID and fencing token and sets expiration to database time plus 30 seconds, not previous expiration plus 30 seconds.
- Renew requires the exact holder server, cell, lease ID, current fencing token, active membership, capability, and an unexpired lease.
- Mutation requires the same checks plus an exact object version.
- A stale holder can never renew or mutate after takeover, even if it retries an old command.
- Acquire, renew, and mutation recheck lease validity immediately before durable response finalization, so work paused past expiry cannot commit after the authority window.
- Fencing-token, cell-revision, or object-version overflow fails closed without partial mutation.

The first lease row is created only after the cell row is locked. This serializes concurrent initial acquisitions without relying on a race-prone `SELECT` followed by an unlocked insert.

## Transaction and lock order

Every fresh command uses one MariaDB transaction:

1. Validate the strict request and authenticated security context outside the transaction.
2. Perform an optional non-authoritative idempotency hint read.
3. Begin the transaction.
4. Lock the current `skymp_servers` authority in shared mode and revalidate status, environment, and capability.
5. Lock the zone definition in shared mode.
6. Lock the zone-server membership in shared mode.
7. Lock the cell aggregate exclusively.
8. Lock or create and then lock the lease row.
9. Read one `UTC_TIMESTAMP(6)` transaction time after the lease lock.
10. Lock `world_cell_states`.
11. For mutation, lock object definition, target allowed-state row, and object state in that order.
12. Insert the received `world_cell_commands` row and durable security nonce.
13. Apply the lease or object/cell state mutation.
14. For mutation, append one immutable state-change row.
15. Re-read MariaDB time and revalidate the exact holder, lease ID, fencing token, and unexpired lease after all object work. A command that crossed its expiry boundary rolls back instead of committing late.
16. Build, schema-validate, canonicalize, hash, and finalize the durable response.
17. Commit.

Acquire locks and reads snapshot objects in binary object-ID order while the cell aggregate is held. Mutation, renewal, takeover, and snapshot assembly therefore cannot observe a partially updated cell.

Shared locks on server, zone, and membership rows preserve revocation safety without serializing independent cells on one global server row. Runtime commands touch one cell only. Provisioning tooling must use the same server/zone/membership/cell ordering.

Replay uses the same authority order, locks the durable command row, stores the fresh security nonce, verifies request digest, stored response digest, canonical bytes, exact response schema, and current authorization, then commits and returns the original bytes. If two fresh commands race on one idempotency key, the loser rolls back and enters this replay path.

## Idempotency and failure behavior

Idempotency scope is exactly `(authenticated_server_id, idempotency_key)`.

- Same server, key, and digest: byte-exact replay.
- Same server and key with a different digest: `409 conflict`, with no overwrite.
- Different servers may reuse the same key independently.
- Redis is not authoritative and is not required for command replay.
- Every accepted mutation, durable rejection, command result, security nonce, and state-change row commits or rolls back together.
- Corrupt response bytes, digest mismatch, invalid stored schema, impossible database invariants, or unknown constraint failures return `temporarily_unavailable` and do not guess.

A replayed acquire intentionally returns its original snapshot. A caller needing current state must use a new idempotency key and acquire only after the prior lease expires or is released by operational tooling.

## Reference SkyMP adapter

The reference adapter receives a server-scoped world-cell client independent of character admission. It:

- creates canonical commands with server-generated UUIDv7 idempotency keys;
- signs each HTTPS attempt with a fresh HMAC nonce while preserving identical command bytes across transport retries;
- treats accepted snapshots and mutations as authoritative absolute state;
- never mutates the game world before backend acceptance;
- never exposes service secrets to a game client.

Lease IDs are acquisition-scoped credentials. They may appear only in authenticated lease commands and durable acquire/renew responses required for replay; they are excluded from ordinary logs, change rows, metrics, and snapshots.

Applying snapshots or state changes to the engine remains an adapter callback outside the database transaction. A callback failure does not rewrite backend history; the server retries/reacquires and reconciles from authoritative state.

## Verification

Task 13 must prove:

### Schema and contract

- migration 024 upgrades a populated migration-23 database;
- every key, foreign key, check, collation, immutable-log trigger, and version invariant is enforced;
- Task 13 adds no JSON, float, coordinate, actor, character, binding, inventory, world-drop relocation, or Redis-stream state;
- strict schemas reject extra properties, server identity, player fields, absolute timestamps, requested lease duration, arbitrary state objects, object creation, and coordinates;
- unsigned or incorrectly signed requests fail before the service.

### Authority and behavior

- acquire returns a deterministic complete authoritative snapshot;
- renew retains the lease ID and fencing token and uses database time;
- expired takeover increments the token;
- stale tokens cannot renew or mutate;
- capability or membership revocation fails inside the transaction;
- mutation cannot create an object or use an unprovisioned state;
- accepted mutation increments object version and cell revision once and appends one immutable change;
- cross-zone and cross-server access is isolated.

### Concurrency and faults

- 25 simultaneous first acquisitions produce exactly one accepted lease;
- renew-versus-takeover cannot create dual authority;
- a stale mutation racing takeover cannot commit after the new fence;
- concurrent mutations at one expected version produce one accepted change;
- independent cells do not serialize on a global exclusive server lock;
- injected failures at nonce insert, command insert/finalization, lease update, object update, cell revision, change append, and response persistence roll back every durable surface;
- response-loss retry is byte-exact and does not repeat mutation;
- digest conflict, corrupt stored bytes, and corrupt stored digest fail closed;
- no inventory, wallet, world-drop, character outbox, or Redis stream changes occur.

## Rollout boundary

Task 13 ships migrations, internal contracts, service/repository logic, protected route, reference adapter, tests, and operational documentation only. Production provisioning, live zone assignment, engine callbacks, and multi-region orchestration remain disabled until their later rollout gates.
