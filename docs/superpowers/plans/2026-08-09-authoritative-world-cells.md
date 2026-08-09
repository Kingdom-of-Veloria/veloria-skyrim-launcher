# Authoritative World Cells Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a server-scoped, MariaDB-authoritative world-cell lease, snapshot, and provisioned object-state service without introducing player authority, coordinates, arbitrary JSON, or a Redis event broker.

**Architecture:** A dedicated HMAC-protected internal command route is separate from character actions. MariaDB serializes one-cell commands with fixed-order locks, persistent fencing tokens, durable byte-exact idempotency, immutable object changes, and absolute snapshots. The reference SkyMP adapter consumes authoritative responses only after backend acceptance.

**Tech Stack:** Node 22.23.2, Fastify 5, TypeScript/TypeBox, direct `mysql2/promise`, MariaDB/InnoDB, Vitest, existing HMAC plugin and security nonce repository, pnpm 11.9.

## Global Constraints

- Implement only `world-cell.acquire-lease.v1`, `world-cell.renew-lease.v1`, and `world-cell.mutate-object-state.v1`.
- Migration version is `024`; migration `023_connection_world_delivery.sql` is immutable.
- IDs are `BINARY(16)` UUIDs; external identifiers, versions, revisions, and fencing tokens use canonical decimal strings where applicable.
- SkyMP server identity comes only from `request.skyMpServer`; request schemas contain no server, player, account, character, binding, actor, coordinate, client timestamp, or world-drop relocation fields.
- Leases use one MariaDB clock and a fixed 30-second duration. Absolute client expiry and requested duration are forbidden.
- Runtime commands cannot provision zones, cells, memberships, objects, or allowed states.
- State is a provisioned `stateKey`, never arbitrary JSON or a patch.
- MariaDB is authoritative. Do not add Redis Streams, broker semantics, character outbox events, or a second event pipeline.
- The generic character action envelope, `action_requests`, inventory, wallets, world drops, and character event streams remain unchanged.
- Every durable command outcome, security nonce, lease/object mutation, cell revision, and immutable change commits or rolls back together.
- The implementation must not access secrets, production services, or live data.

## Runtime Commands

All commands below run from `F:\Kingdoms-of-Veloria-Portable`. Project commands must use Node 22 explicitly:

```powershell
$node22 = 'F:\Tools\node-v22.23.2-win-x64\node.exe'
$pnpm = 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\node_modules\pnpm\bin\pnpm.mjs'
& $node22 $pnpm --dir backend <command>
```

---

### Task 1: Migration 024 and repository boundary

**Files:**

- Create: `backend/src/db/migrations/024_authoritative_world_cells.sql`
- Create: `backend/src/bridge/repositories/world-cells.ts`
- Create: `backend/tests/helpers/world-cells.ts`
- Modify: `backend/src/bridge/repositories/boundary.ts`
- Modify: `backend/tests/integration/schema.test.ts`
- Modify: `backend/tests/integration/bridge/schema.test.ts`
- Modify: `backend/tests/bridge/repository-boundary.test.ts`

**Interfaces:**

- Produces `WorldCellRepositoryError` with only `request_invalid`, `permission_denied`, `conflict`, and `temporarily_unavailable`.
- Produces strict decoded types `WorldZoneAuthority`, `WorldCellAuthority`, `WorldCellLease`, `WorldObjectState`, and `StoredWorldCellCommand`. `WorldCellLease` includes a redacted backend-generated lease ID plus fencing token; repository logging must never expose the lease ID.
- Produces repository operations used later: `lockWorldCellAuthority`, `lockOrCreateWorldCellLease`, `lockWorldObjectState`, `listWorldCellSnapshotObjects`, `createWorldCellCommand`, `findWorldCellCommand`, `finalizeWorldCellCommand`, `appendWorldObjectStateChange`, and affected-row-checked lease/state updates.

- [ ] **Step 1: Write failing schema and boundary tests**

Add assertions that migration 024 creates exactly the ten Task 13 tables, ASCII-binary key columns, restrictive compound foreign keys, positive/monotonic checks, unique server/idempotency and cell/revision keys, and update/delete rejection for `world_object_state_changes`. Assert that Task 13 tables contain no JSON, float/double/decimal, coordinates, actors, characters, bindings, inventory, world-drop relocation, or Redis-stream columns. Add repository-boundary tests proving UUID buffers and decimal strings are decoded strictly and the Task 13 idempotency unique constraint is mapped without exposing SQL text.

- [ ] **Step 2: Run RED tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/integration/schema.test.ts tests/integration/bridge/schema.test.ts tests/bridge/repository-boundary.test.ts
```

Expected: failures name missing migration 024/tables and missing world-cell repository exports; existing schema assertions remain green.

- [ ] **Step 3: Add migration 024**

Create InnoDB tables from the design:

```text
world_zones
world_cells
world_zone_server_memberships
world_object_definitions
world_object_allowed_states
world_cell_states
world_object_states
world_cell_leases
world_cell_commands
world_object_state_changes
```

Use `BINARY(16)`, `BIGINT UNSIGNED`, UTC `DATETIME(6)`, `VARCHAR ... CHARACTER SET ascii COLLATE ascii_bin` for keys, `MEDIUMBLOB` canonical response bytes, `BINARY(32)` request/response digests, and `ON DELETE RESTRICT`. Add single-statement MariaDB triggers that signal on update or delete of the change log. The command table state is closed to `received`, `completed`, or `rejected`; response fields are all-null while received and all-present when finalized.

- [ ] **Step 4: Implement the redacted repository**

Follow `backend/src/bridge/repositories/economy.ts` and `inventory.ts`: use `redactedConnection`, `repositoryOperation`, `uuidBuffer`, `uuidString`, strict `bigint` parsing, `Buffer` digest checks, deterministic binary ordering, and fail-closed invariant decoding. Do not return raw rows, SQL errors, pool/connection objects, response bodies containing secrets, or permissive `any` values.

The authority lock must accept only authenticated server ID plus provisioned zone/cell identifiers and required capability. It locks server and definitions/membership in the plan's order and returns canonical IDs. The cell row is locked before creating a missing lease row.

- [ ] **Step 5: Run GREEN schema/repository tests**

Run the Step 2 command. Expected: all named tests pass with no migration checksum or repository-boundary regression.

### Task 2: Strict server command and response contracts

**Files:**

- Create: `backend/src/bridge/world-cells/world-cell-contract.ts`
- Create: `backend/tests/bridge/world-cell-contract.test.ts`

**Interfaces:**

- Produces `WorldCellCommandV1Schema`, the three exact command envelope types, accepted/rejected response schemas, `isWorldCellCommandV1`, `worldCellResponseStatus`, `canonicalWorldCellResponseBytes`, and `parseStoredWorldCellResponse`.
- Consumes no character action types.

- [ ] **Step 1: Write failing closed-contract tests**

Cover all valid variants and reject unknown command/version, extra properties, `serverId`, player/binding/actor fields, coordinates, client timestamps, `leaseDurationSeconds`, arbitrary state objects, object creation/deletion, relocation fields, malformed UUIDs, malformed keys, leading-zero/signed/float/exponential version strings, and values above `18446744073709551615`.

Add canonical-response tests proving sorted-object snapshots, stable key order, schema-exact parsing, 512 KiB response cap, 2,048-object limit, corrupt UTF-8/JSON/schema rejection, and byte equality after parse/canonicalize.

- [ ] **Step 2: Run RED contract tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/bridge/world-cell-contract.test.ts
```

Expected: failure because `world-cell-contract.ts` does not exist.

- [ ] **Step 3: Implement TypeBox schemas and canonical codecs**

Use strict discriminated unions and explicit TypeScript guards. Implement one local recursive canonicalizer that accepts only schema-validated JSON-compatible values, sorts object keys, preserves array order, and serializes UTF-8 bytes. Do not generalize or modify the character action result codec.

Accepted acquire payload shape:

```typescript
{
  version: 1;
  outcome: "accepted";
  commandType: "world-cell.acquire-lease.v1";
  cellId: string;
  leaseId: string;
  fencingToken: string;
  leaseExpiresAt: string;
  snapshot: {
    zoneId: string; zoneKey: string; zoneDefinitionVersion: string;
    cellId: string; cellKey: string; cellDefinitionVersion: string;
    cellRevision: string;
    objects: readonly {
      objectDefinitionId: string; objectKey: string;
      definitionVersion: string; stateKey: string; objectVersion: string;
    }[];
  };
}
```

Define equally exact renew, mutation, and rejection shapes. Persist only validated canonical bytes.

- [ ] **Step 4: Run GREEN contract tests and build**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/bridge/world-cell-contract.test.ts
& $node22 $pnpm --dir backend build
```

Expected: contract tests and TypeScript build pass.

### Task 3: Transactional acquire and renew service

**Files:**

- Create: `backend/src/bridge/world-cells/world-cell-service.ts`
- Create: `backend/tests/integration/bridge/world-cell-actions.test.ts`
- Modify: `backend/tests/helpers/world-cells.ts`

**Interfaces:**

- Produces `SkyMpWorldCellService.execute({ command, server }): Promise<{ statusCode: number; body: Buffer }>`.
- Implements `MySqlSkyMpWorldCellService` with injected pool, clock/random only for identifiers, and existing authenticated-server/security-nonce inputs. Lease time comes from MariaDB, not the injected clock.
- Consumes Task 1 repository and Task 2 contracts.

- [ ] **Step 1: Write failing acquire/renew/idempotency tests**

Seed two zones/cells, memberships, allowed capabilities, and deterministic object definitions/states. Test complete sorted acquire snapshot, fixed 30-second database lease, backend-generated UUIDv7 lease ID, live-lease rejection without holder disclosure, renew retaining lease ID and fencing token, expired takeover creating a new lease ID and incrementing the token, same-server reacquire requiring expiry, capability/membership/status revocation, cross-zone isolation, byte-exact replay, digest conflict, different-server key isolation, response loss, Redis irrelevance, canonical stored response digest, corrupt stored bytes/digest fail-closed, and durable nonce insertion.

- [ ] **Step 2: Run RED service tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/integration/bridge/world-cell-actions.test.ts
```

Expected: missing service implementation failures; schema fixtures remain valid.

- [ ] **Step 3: Implement transaction and replay engine**

Implement fresh and replay paths without using `action_requests` or character identity. Fresh path:

```text
validate -> begin -> shared server lock -> shared zone lock -> shared membership lock
-> exclusive cell lock -> lease lock/create -> DB time -> cell state lock
-> received command + security nonce -> domain result -> final lease recheck
-> canonical response/hash/finalize -> commit
```

Replay path revalidates current authorization, locks the stored command, writes the fresh security nonce, verifies request digest plus stored response digest/schema/canonical bytes, and returns the exact `Buffer`. A unique-key race rolls back and enters replay recovery.

Use durable domain rejection helpers so `cell_lease_held`, `cell_lease_expired`, `cell_lease_fenced`, and limit outcomes finalize the command without partial domain mutation. Permission and malformed-input failures are not persisted when no authorized cell can be resolved.

- [ ] **Step 4: Run GREEN acquire/renew tests**

Run the Step 2 command. Expected: all acquire, renew, authority, and replay tests pass.

### Task 4: Fenced object-state mutation and immutable history

**Files:**

- Modify: `backend/src/bridge/world-cells/world-cell-service.ts`
- Modify: `backend/src/bridge/repositories/world-cells.ts`
- Modify: `backend/tests/integration/bridge/world-cell-actions.test.ts`
- Create: `backend/tests/integration/bridge/world-cell-faults.test.ts`

**Interfaces:**

- Mutation consumes exact `cellId`, `fencingToken`, `objectDefinitionId`, `expectedObjectVersion`, and provisioned `targetStateKey`.
- Produces one absolute accepted result and one immutable `world_object_state_changes` row.

- [ ] **Step 1: Write failing mutation and rollback tests**

Test accepted allowed transition, unchanged/invalid/unavailable state, wrong cell/object, stale lease ID, stale fence, expired lease, expected-version conflict, overflow, final expiry recheck, immutable change rows, no create/delete behavior, and exact replay. Add fault injection after command insert, nonce insert, lease check, object update, cell revision, change append, response hash/finalization, and before commit. Each injected failure must leave command, nonce, object, cell revision, lease, and change surfaces in their prior state.

- [ ] **Step 2: Run RED mutation/fault tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/integration/bridge/world-cell-actions.test.ts tests/integration/bridge/world-cell-faults.test.ts
```

Expected: mutation cases fail before implementation; existing acquire/renew cases remain green.

- [ ] **Step 3: Implement mutation inside the existing transaction**

After locking cell/lease/cell state, lock object definition, target allowed state, and object state. Require exact holder server, lease ID, fencing token, live lease, object ownership, active definitions, target allow-list membership, and expected version. Update object and cell revision with affected-row checks, append one immutable change, then re-read MariaDB time and revalidate the lease before finalizing. Never emit a character outbox event.

- [ ] **Step 4: Run GREEN mutation/fault tests**

Run the Step 2 command. Expected: all mutation and rollback cases pass with no partial durable state.

### Task 5: HMAC-protected route and server-scoped reference adapter

**Files:**

- Create: `backend/src/routes/internal/skymp-world-cells.ts`
- Create: `backend/src/reference-skymp-adapter/world-cell-client.ts`
- Create: `backend/tests/bridge/world-cell-route.test.ts`
- Create: `backend/tests/bridge/world-cell-reference-adapter.test.ts`
- Modify: `backend/src/reference-skymp-adapter/index.ts`
- Modify: `backend/src/app.ts`
- Modify: `backend/tests/server-bootstrap.test.ts`

**Interfaces:**

- Route injects authenticated `request.skyMpServer` and sends the service's canonical `Buffer` unchanged as `application/json; charset=utf-8`.
- Reference client accepts a server-side authenticated transport callback and UUID source; it has no admission binding and never owns HMAC secrets in the game client.

- [ ] **Step 1: Write failing route/bootstrap/adapter tests**

Test 401 unsigned, 415 content type, 413 body limit, strict 400 validation, authenticated server identity not body-controlled, status mapping, `Cache-Control`, exact response bytes, injected service, production factory registration, and absence of a public route. Adapter tests prove server-generated UUIDv7 keys, identical command bytes plus fresh transport authentication on retry, no binding/player fields, absolute snapshot application only after accepted response, and no speculative engine callback on rejected/transport-failed commands.

- [ ] **Step 2: Run RED route/adapter tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/bridge/world-cell-route.test.ts tests/bridge/world-cell-reference-adapter.test.ts tests/server-bootstrap.test.ts
```

Expected: missing route/client/factory failures; existing bootstrap tests remain green.

- [ ] **Step 3: Implement route, app factory, and adapter**

Keep HMAC verification in the existing plugin. The route uses no character action code and performs no identity derivation from the body. The adapter prepares the complete canonical command once, retries that same byte sequence through an authenticated server transport, validates canonical responses, and applies only absolute accepted state through an injected callback.

- [ ] **Step 4: Run GREEN route/adapter tests and build**

Run the Step 2 command, then `& $node22 $pnpm --dir backend build`. Expected: all pass.

### Task 6: Concurrency, fencing, and completion gates

**Files:**

- Create: `backend/tests/integration/bridge/world-cell-concurrency.test.ts`
- Modify: `docs/superpowers/specs/2026-08-09-authoritative-world-cells-design.md` only if implementation discovered a factual mismatch; do not expand scope.

**Interfaces:**

- Exercises the public service/repository boundary only; tests may use fixtures for provisioning and controlled MariaDB time/locks.

- [ ] **Step 1: Write concurrency tests**

Cover 25 simultaneous first acquisitions with one winner, renew-versus-expired takeover, stale mutation paused across takeover, A-to-B-to-A fencing/ABA, simultaneous mutations at one expected object version, independent-cell progress while one cell is locked, and deterministic multi-object snapshot order. Assert no `ER_LOCK_DEADLOCK`, no gaps/duplicates in accepted cell revisions, no dual live authority, and no retry mechanism masking a deadlock.

- [ ] **Step 2: Run RED concurrency tests**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/integration/bridge/world-cell-concurrency.test.ts
```

Expected: at least the deliberately introduced contention assertions fail until lock/final-fence details are complete.

- [ ] **Step 3: Make minimal lock/fence corrections**

Correct only Task 13 lock ordering and final conditional checks. Do not add generic deadlock retry, global mutexes, Redis locks, or unrelated repository refactors.

- [ ] **Step 4: Run Task 13 focused gate**

```powershell
& $node22 $pnpm --dir backend test -- --run tests/bridge/world-cell-contract.test.ts tests/bridge/world-cell-route.test.ts tests/bridge/world-cell-reference-adapter.test.ts tests/bridge/repository-boundary.test.ts tests/integration/schema.test.ts tests/integration/bridge/schema.test.ts tests/integration/bridge/world-cell-actions.test.ts tests/integration/bridge/world-cell-concurrency.test.ts tests/integration/bridge/world-cell-faults.test.ts tests/server-bootstrap.test.ts
```

Expected: every focused Task 13 test passes.

- [ ] **Step 5: Run shared regression, build, and diff gates**

Run the existing bridge action/security/economy/inventory/outbox/replay/reference-adapter suites affected by app/bootstrap and repository changes, then:

```powershell
& $node22 $pnpm --dir backend test -- --no-file-parallelism --maxWorkers=1 --testTimeout=15000
& $node22 $pnpm --dir backend build
$git = 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\git\cmd\git.exe'
& $git diff --check
& $git status --short
```

Expected: full backend passes with only pre-existing documented skips; build and diff check exit zero; only Task 13 files are changed; no secret or ignored SDD file is staged.

- [ ] **Step 6: Update Task 13 report and commit**

Write the ignored SDD report with RED/GREEN evidence, exact test counts, runtime/tool versions, concerns, and final commit. Stage only Task 13 files and commit:

```powershell
& $git commit -m "feat: add authoritative world cell state"
```

Do not push until the single final Task 13 review is clean.
