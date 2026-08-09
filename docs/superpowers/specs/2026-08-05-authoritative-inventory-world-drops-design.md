# Authoritative Inventory and World Drops Design

**Status:** Approved written specification
**Date:** 2026-08-05
**Project:** Kingdoms of Veloria
**Scope:** Phase 2 Task 12, `inventory.drop.v1` and `inventory.claim-drop.v1`

## 1. Purpose

Task 12 adds durable item ownership and the first physical item loop to the existing SkyMP Backend Authority Bridge. An admitted character can ask its authenticated SkyMP server to place part of an authoritative inventory stack into the observed world instance, and another admitted character on that same server and world instance can claim that drop exactly once.

The feature extends `POST /internal/skymp/v1/actions`. It reuses the bridge HMAC and nonce checks, active binding authority, server-generated UUIDv7 idempotency keys, durable `action_requests`, sanitized audits, per-character streams, signed transactional outbox, WebSocket replay, snapshots, and Redis acceleration. It does not introduce a public inventory API, Redis message broker, client-authoritative item grant, or separate idempotency system.

The invariant is conservation: every accepted mutation moves an exact positive quantity between one authoritative character inventory and one authoritative world drop. Concurrent claims, retries, timeouts, or crashes cannot create or destroy items.

## 2. Authority boundaries

### 2.1 Game client

The client is an untrusted display and input terminal. It may select an item already presented by the adapter and ask to drop or claim it. It never supplies a durable character ID, server ID, account ID, balance, inventory version, item metadata, event sequence, idempotency key, or authoritative position. It never calls `addItem`, `removeItem`, or an equivalent durable mutation before an accepted response or verified event.

### 2.2 Trusted SkyMP adapter

The authenticated adapter owns live actor references and transient engine observations. It:

- generates UUIDv7 idempotency and correlation identifiers;
- derives the acting character from the retained admission binding;
- supplies the active world-instance reference already bound to the actor observation;
- sends only backend-issued inventory stack or drop identifiers and a canonical quantity;
- renders a drop or inventory update only after authoritative confirmation;
- applies ordered signed events idempotently and reconciles from snapshots after a gap.

The adapter does not decide item ownership, metadata, quantities, eligibility, or claim success. Movement, coordinates, proximity, line of sight, physics, and combat remain SkyMP authority and are not persisted or validated by this task.

### 2.3 Fastify backend

The backend owns durable stack quantities, world-drop lifecycle, inventory versions, mutation history, durable outcomes, audits, stream sequences, and signed events. `accounts.id` remains the v1 `character_id` and all durable UUIDs use `BINARY(16)`.

MariaDB is authoritative. Redis may accelerate completed-request hints and rate limits, but Redis loss cannot allow a duplicate item mutation or hide a durable outcome.

## 3. Scope and non-goals

Task 12 includes:

- authoritative character inventory stacks;
- backend-catalogued item definitions and canonical metadata digests;
- partial and complete stack drops;
- single-use world-drop claims;
- exact quantity conservation and optimistic inventory versions under pessimistic row locks;
- durable accepted and domain-rejected action outcomes;
- sanitized inventory and drop audits;
- signed, ordered, absolute-state events and inventory snapshots;
- adapter commands that retain the admitted binding identity;
- MariaDB concurrency, rollback, retry-after-response-loss, and forged-authority tests.

Task 12 does not include:

- crafting, vendors, mail, escrow, containers, equipment loadouts, decay, loot generation, or item minting;
- player-to-player inventory transfer;
- client-supplied item definitions or arbitrary metadata;
- player-authoritative cells, coordinates, proximity, movement, teleport, or combat;
- durable cell hosting or cell lease policy, which belongs to Task 13;
- Redis Streams or a second outbox dispatcher.

Initial inventory seeding is an administrative migration/test fixture concern and is not exposed as a player action.

## 4. Action contracts

Both actions use contract version 1, strict TypeBox objects with `additionalProperties: false`, the existing observation object, and exactly one target.

### 4.1 `inventory.drop.v1`

The target is the acting character's opaque backend-issued stack reference:

```json
{
  "contractVersion": 1,
  "actionVersion": 1,
  "bindingId": "019b0000-0000-7000-8000-000000000001",
  "idempotencyKey": "019b0000-0000-7000-8000-000000000002",
  "correlationId": "019b0000-0000-7000-8000-000000000003",
  "actionType": "inventory.drop.v1",
  "targets": [{ "type": "entity", "reference": "019b0000-0000-7000-8000-000000000004" }],
  "observation": {
    "actorReference": "source-actor",
    "worldInstance": "active-world-instance",
    "observedAt": "2026-08-05T12:00:00.000Z"
  },
  "intent": { "quantity": "2" }
}
```

`quantity` is canonical positive decimal text in the signed BIGINT range. The stack reference is parsed as UUIDv7 only after strict schema validation. The source character is derived from the active binding, never from the target or intent.

An accepted result contains `mutationId`, `dropId`, `itemDefinitionId`, `quantity`, `remainingQuantity`, and `inventoryVersion`, all as canonical strings where numeric. It does not expose account data, metadata JSON, SQL state, or internal identifiers unrelated to reconciliation.

Domain rejections are durable and registered: `item_unavailable` when the stack is absent, no longer owned, or too small; `inventory_limit_exceeded` when a version/quantity bound would overflow.

### 4.2 `inventory.claim-drop.v1`

The target is exactly one backend-issued world-drop UUIDv7 with type `world`. The intent is an empty strict object. The acting character comes from the active binding.

The locked drop must be `available`, belong to the authenticated server and observed world instance, and reference a valid item definition. A successful claim atomically changes it to `claimed`, credits or creates the character's matching stack, increments the inventory version, and records the claimant and claim time.

An accepted result contains `mutationId`, `dropId`, `itemDefinitionId`, `quantity`, `stackId`, `stackQuantity`, and `inventoryVersion`. The durable `drop_unavailable` rejection covers missing, already claimed, wrong-server, wrong-world, or non-claimable drops without disclosing which authority check failed. `inventory_limit_exceeded` covers quantity/version overflow.

## 5. Persistence model

Migration `022_authoritative_inventory.sql` creates the inventory aggregates below. Migration
`023_connection_world_delivery.sql` separately adds the nullable, validated
`game_connections.world_instance` delivery membership and its lookup index so an already-applied
022 checksum never changes. Trusted authenticated observations refresh that membership inside the
normal action transaction.

### 5.1 `item_definitions`

- `id BINARY(16)` primary key;
- `form_key VARCHAR(128)` unique, bounded canonical engine/catalog identifier;
- `metadata_json JSON` containing server-owned immutable metadata;
- `metadata_sha256 BINARY(32)` with a unique `(form_key, metadata_sha256)` key;
- timestamps.

Player actions cannot insert or update definitions.

### 5.2 `character_inventories`

- `character_id BINARY(16)` primary and restricted foreign key to `accounts(id)`;
- `version BIGINT UNSIGNED NOT NULL DEFAULT 1`;
- timestamps and `version >= 1` check.

Existing accounts are backfilled with an empty version-1 inventory.

### 5.3 `character_inventory_stacks`

- `id BINARY(16)` primary key;
- `character_id BINARY(16)` restricted foreign key to `character_inventories`;
- `item_definition_id BINARY(16)` restricted foreign key;
- `quantity BIGINT NOT NULL` with `quantity > 0`;
- one canonical stack per `(character_id, item_definition_id)`;
- timestamps.

The stable stack ID remains unchanged when its quantity changes. A full drop deletes the source row; a later claim may create a new UUIDv7 stack.

### 5.4 `world_drops`

- `id BINARY(16)` primary key;
- `server_id BINARY(16)` restricted foreign key to `skymp_servers`;
- `world_instance VARCHAR(128)` copied from the authenticated observation;
- `item_definition_id BINARY(16)` restricted foreign key;
- `quantity BIGINT NOT NULL` with `quantity > 0`;
- `state ENUM('available','claimed')`;
- `dropped_by_character_id`, nullable `claimed_by_character_id`, created/claimed timestamps, and `version`;
- checks tying claimed state to claimant/time and available state to null claimant/time.

No coordinates or client timestamps define durable authority.

### 5.5 `inventory_mutations` and `inventory_ledger_entries`

`inventory_mutations` is an immutable header keyed by UUIDv7, unique on `action_request_id`, and records kind (`DROP` or `CLAIM`), character, item definition, drop, quantity, correlation, and server time.

`inventory_ledger_entries` records the balanced movement with exactly two entries per accepted mutation: character quantity delta and world-drop quantity delta. Deltas sum to zero, are non-zero signed BIGINT values, and include the resulting aggregate version. Service tests and repository constraints enforce the two-entry invariant.

## 6. Transaction and lock discipline

The existing action executor reserves and finalizes `action_requests`. Within that same MariaDB transaction, the action handler:

1. revalidates and locks the acting account, authenticated server, and active binding using the existing deterministic authority order;
2. locks the character inventory row;
3. locks the source stack for a drop, or the world drop followed by the canonical matching stack for a claim;
4. computes quantities using `bigint`, never JavaScript `number`;
5. updates/deletes/inserts stacks and updates the world-drop lifecycle;
6. inserts the mutation header and two ledger entries;
7. appends allow-listed gameplay audits;
8. appends signed events to existing character streams;
9. stores the canonical durable action outcome.

All locks are selected in deterministic binary-ID order whenever multiple rows of one class are touched. No network or Redis call occurs while MariaDB locks are held. Any failed insert, event append, audit, or outcome persistence rolls back the entire mutation.

## 7. Events, snapshots, and adapter behavior

Accepted drops emit `inventory.stack.changed.v1` to the acting character and one
`inventory.world-drop.changed.v1` absolute-state event to every active authenticated character
stream currently observed on the same server and world instance. Accepted claims emit an absolute
inventory stack state to the claimant plus the absolute `claimed` drop state to that same bounded
audience. Cross-server, cross-world, expired, and unauthenticated bindings receive no event. The
deterministically ordered fanout uses the existing signed character-stream MySQL outbox in the
mutation transaction; there is no global or Redis broker stream. Payloads include aggregate
sequence/version, authoritative quantity, IDs, and state; they do not contain deltas alone.

The existing event MAC, payload digest, monotonic sequence, lease, replay, poison quarantine, and authenticated WebSocket rules apply unchanged. Event schemas are strict and fail closed.

Inventory-only snapshots list canonical absolute stacks ordered by binary stack ID and include
inventory version. Production recovery materializes a signed, domain-complete character-state
snapshot containing both the wallet and inventory at one stream sequence, then replays strictly
after that shared cursor. The adapter rejects an incomplete single-domain snapshot when it retains
both domains and reconciles both absolute states before advancing its durable cursor. Snapshot
recovery verifies schema, digest, MAC, character identity, and cursor equality before application.
The adapter tracks inventory/drop event IDs and sequence numbers, applies each once, and requests
replay or snapshot on a gap. It never speculatively grants or removes durable items.

## 8. Security, privacy, and error behavior

Both actions require active server capabilities `actions` and `inventory.mutate`; claim additionally requires `world-drop.claim`. They use the high-risk mutation limiter.

Identity, server, binding, stack ownership, world instance, account eligibility, and drop state are revalidated under locks. Cross-server, cross-world, stale-binding, cloned-binding, forged-character, and invalid-stack requests fail closed.

Audits are allow-listed projections only: character ID where authorized, aggregate type/ID, before/after version, outcome, action type, and correlation. Raw bodies, item metadata, HMACs, nonces, idempotency keys, actor references, and SQL errors are excluded.

Stable HTTP/action error codes reuse the bridge model: malformed contracts are `request_invalid`, failed authority is `permission_denied`, durable domain outcomes use the registered codes above, digest conflicts use `idempotency_conflict`, overload uses `rate_limited`, and internal failures use `temporarily_unavailable` with a correlation ID.

## 9. Required verification

Task 12 is not complete until automated tests prove:

- strict contracts reject extra fields, client character IDs, noncanonical quantities, invalid UUIDs, and unsupported action versions;
- a partial drop conserves quantity and increments inventory/drop versions once;
- a full drop deletes the character stack without losing the item;
- exactly one of many concurrent claims succeeds and total quantity remains constant;
- exact retries return the stored outcome without a second mutation or event;
- a retry after response loss recovers the durable result with Redis empty;
- different-digest reuse conflicts and does not mutate;
- forged, cloned, expired, cross-server, and wrong-world authority fails closed;
- event, audit, ledger, action outcome, and stack/drop changes roll back together under injected failures;
- signed events and snapshots reject tampering, restore wallet plus inventory at one cursor, and reconcile absolute state;
- passive authenticated same-world observations receive the first subsequent drop state while cross-world and cross-server bindings do not;
- the public adapter exposes only binding-scoped drop/claim commands and performs no speculative engine mutation;
- the complete backend test suite and TypeScript build pass on Node 22 and pnpm 11.9.

## 10. Rollout

The capability is disabled by default. Rollout proceeds through migration and fixture verification, private trusted-server enablement, forced response-loss and Redis-loss drills, a small inventory cohort, and then broader enablement. Before each expansion, operators must verify zero conservation violations, no duplicate accepted mutation per action request, healthy outbox lag, no unexplained claim conflicts, and successful backup restoration.

Task 13 may later bind drops to durable backend-owned zone/cell state. This design intentionally stores only the authenticated server and opaque observed world instance so Task 12 cannot accidentally make a player or client authoritative for spatial state.
