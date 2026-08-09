# Authoritative Inventory and World Drops Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add conserved, durable character inventory drops and single-use world-drop claims to the authenticated SkyMP action bridge.

**Architecture:** Extend the existing strict action registry and `MySqlSkyMpActionService` transaction boundary with two high-risk actions. MariaDB owns stack quantities, drop state, mutation history, audit, durable idempotency outcomes, and signed outbox events; the public adapter exposes binding-scoped commands and never mutates engine state speculatively.

**Tech Stack:** Node 22, TypeScript, Fastify 5, TypeBox, `mysql2/promise`, MariaDB/InnoDB, Vitest, existing HMAC/WebSocket bridge.

## Global Constraints

- Use the existing `POST /internal/skymp/v1/actions`; do not add a public client route.
- Use `BINARY(16)` UUIDs, server-generated UUIDv7 action/mutation IDs, signed `BIGINT`, and canonical decimal strings on the wire.
- Derive the acting character from the retained authenticated binding; reject client durable identities.
- Keep movement, coordinates, proximity, physics, combat, and durable cell hosting outside Task 12.
- Store idempotency outcomes in existing `action_requests` and events in the existing MySQL transactional outbox.
- Redis remains disposable acceleration, never the authoritative broker or item store.
- Follow strict RED→GREEN TDD for every behavior; run focused tests before the full backend gate.
- Do not access secrets, production, or deployment systems.

---

## File map

**Create**

- `backend/src/db/migrations/022_authoritative_inventory.sql` — inventory, definitions, drops, immutable movement ledger.
- `backend/src/db/migrations/023_connection_world_delivery.sql` — authenticated binding world membership and bounded delivery lookup; Task 13 starts at 024.
- `backend/src/bridge/actions/inventory-contract.ts` — strict action/result schemas and canonical quantity parsing.
- `backend/src/bridge/repositories/inventory.ts` — discovery, deterministic locking, persistence, and snapshots.
- `backend/src/bridge/actions/inventory-drop.ts` — `inventory.drop.v1` registration and handler.
- `backend/src/bridge/actions/world-drop-claim.ts` — `inventory.claim-drop.v1` registration and handler.
- `backend/src/bridge/events/inventory-snapshot.ts` — strict inventory snapshots plus the domain-complete wallet/inventory recovery materializer.
- `backend/tests/bridge/inventory-contract.test.ts` — closed contract and canonical value tests.
- `backend/tests/integration/bridge/inventory-actions.test.ts` — happy path, replay, authority, and conservation tests.
- `backend/tests/integration/bridge/inventory-concurrency.test.ts` — concurrent claim and retry tests.
- `backend/tests/integration/bridge/inventory-faults.test.ts` — atomic rollback/fault injection.

**Modify**

- `backend/src/bridge/actions/action-registry.ts` — registered inventory rejection codes without weakening strict validation.
- `backend/src/bridge/protocol/action-envelope.ts` — exact inventory action union members.
- `backend/src/bridge/protocol/action-result.ts` — canonical inventory accepted/rejected results and status mapping.
- `backend/src/routes/internal/skymp-actions.ts` — response schema union.
- `backend/src/bridge/events/event-contract.ts` — strict absolute inventory/drop events.
- `backend/src/bridge/events/append-event-batch.ts` — inventory event support on authenticated character streams.
- `backend/src/bridge/audit/write-gameplay-audit.ts` — allow-listed inventory/drop projections.
- `backend/src/app.ts` — register both actions and snapshot provider.
- `backend/src/reference-skymp-adapter/action-client.ts` — pending inventory actions and exact result validation.
- `backend/src/reference-skymp-adapter/event-applier.ts` — idempotent absolute inventory/drop reconciliation.
- `backend/src/reference-skymp-adapter/index.ts` — public retained-binding inventory session.
- `backend/tests/integration/bridge/schema.test.ts` and adapter/event tests — schema and public-boundary coverage.

---

### Task 1: Persistence schema and repository boundary

**Interfaces:**

- Produces `InventoryRepositoryError`, `discoverInventoryStack`, `discoverWorldDrop`, `lockInventoryDropAuthority`, `lockWorldDropClaimAuthority`, `persistInventoryDrop`, `persistWorldDropClaim`, and `readInventorySnapshot`.
- Repository methods accept UUID strings and `bigint` domain values, convert UUIDs only at the redacted SQL boundary, and return canonical domain objects.

- [ ] **Step 1: Write failing migration and boundary tests**

Add assertions to `backend/tests/integration/bridge/schema.test.ts` for all Task 12 tables, BINARY UUIDs, signed BIGINT/check constraints, foreign keys, uniqueness, and state/claim consistency. Add `backend/tests/bridge/repository-boundary.test.ts` cases proving inventory repository exports do not accept tokens, raw credentials, HMACs, nonces, raw action bodies, or client character IDs.

- [ ] **Step 2: Run RED**

Run `pnpm.cmd --dir backend vitest run tests/integration/bridge/schema.test.ts tests/bridge/repository-boundary.test.ts` and confirm failure only because migration 022 and repository exports do not exist.

- [ ] **Step 3: Add migration and minimal repository types**

Create migration 022 exactly from the approved design. Implement strict UUID/decimal decoders, fail-closed row validation, non-locking discovery hints, deterministic account/server/binding/inventory/drop locks, affected-row assertions, mutation/ledger writes, and absolute snapshot reads. Do not expose a mint route or generic SQL connection.

- [ ] **Step 4: Run GREEN and migration re-run checks**

Run the focused tests plus `pnpm.cmd --dir backend vitest run tests/integration/schema.test.ts`; verify clean pass and immutable migration checksums.

### Task 2: Closed contracts and registry outcomes

**Interfaces:**

- Produces `InventoryDropIntentV1`, `InventoryClaimDropIntentV1`, strict accepted/rejected result unions, `parseInventoryQuantity`, and envelope variants for `inventory.drop.v1` and `inventory.claim-drop.v1`.
- Adds registered domain codes `item_unavailable`, `drop_unavailable`, and `inventory_limit_exceeded` without allowing arbitrary rejection strings.

- [ ] **Step 1: Write failing strict-contract tests**

In `backend/tests/bridge/inventory-contract.test.ts`, assert acceptance of only canonical positive quantities and UUIDv7 references. Assert rejection of zero, signs, leading zeroes, values above signed BIGINT, extra properties, client character/server IDs, wrong target kinds/counts, invalid action versions, accessors, proxies, and polluted prototypes. Extend action-result tests for exact accepted and rejection result shapes.

- [ ] **Step 2: Run RED**

Run the new test with action-contract/action-result tests and verify missing schemas/codes are the only failures.

- [ ] **Step 3: Implement minimal schemas and validators**

Add exact TypeBox schemas, explicit own-data-property checks where required by canonical serialization, `bigint` parsing, envelope union members, action-specific result unions, stable canonical JSON, and explicit HTTP mapping for registered domain rejections.

- [ ] **Step 4: Run GREEN**

Run `pnpm.cmd --dir backend vitest run tests/bridge/inventory-contract.test.ts tests/bridge/action-contract.test.ts tests/bridge/economy-contract.test.ts` and verify existing economy contracts remain unchanged.

### Task 3: Authoritative drop transaction

**Interfaces:**

- Produces `createInventoryDropRegistration({ pool, clock, random, channelKeys })`.
- Accepted execution returns absolute remaining stack state and a new available drop; rejected execution returns `item_unavailable` or `inventory_limit_exceeded`.

- [ ] **Step 1: Write failing drop integration tests**

Create fixtures with one catalog definition, inventory header, and stack. Prove partial drop, full drop, conservation, acting-character derivation, same-server/world binding checks, strict event/audit records, exact replay, different-digest conflict, and response-loss replay with Redis empty.

- [ ] **Step 2: Run RED**

Run `pnpm.cmd --dir backend vitest run tests/integration/bridge/inventory-actions.test.ts` and confirm it fails because the action is unregistered.

- [ ] **Step 3: Implement minimal drop action**

Prepare only a stack hint; revalidate active account/server/binding and stack ownership under lock. Lock inventory and stack, subtract/delete exactly once, create a world drop, insert mutation plus balanced entries, append allow-listed audit projections and signed absolute events, and let the existing executor finalize the durable response in the same transaction.

- [ ] **Step 4: Run GREEN**

Run the focused integration test and `backend/tests/integration/bridge/outbox-atomicity.test.ts`.

### Task 4: Single-use claim transaction and concurrency

**Interfaces:**

- Produces `createWorldDropClaimRegistration({ pool, clock, random, channelKeys })`.
- Accepted execution claims one drop and returns absolute claimant stack state; rejected execution returns the durable `drop_unavailable` or `inventory_limit_exceeded` result.

- [ ] **Step 1: Write failing claim and concurrency tests**

Test normal claim, merge into existing canonical stack, creation of a new stack, wrong server/world, expired/cloned/forged binding, and claimed-drop privacy. Use `Promise.all` with independent MariaDB connections to prove exactly one of 25 concurrent claims accepts, all other durable outcomes reject/replay safely, one mutation exists, and total quantity is conserved. Add cross-stack/drop lock-order stress to detect deadlocks.

- [ ] **Step 2: Run RED**

Run inventory actions and concurrency tests; confirm missing claim behavior causes the expected failures.

- [ ] **Step 3: Implement minimal claim action**

Revalidate and lock authority, inventory, drop, and canonical target stack in the documented order. Atomically mark the drop claimed, increment/insert the stack and inventory version, insert mutation/ledger/audits, append signed absolute events, and return a strict durable result.

- [ ] **Step 4: Run GREEN**

Run both focused files repeatedly enough to exercise real MariaDB contention; no deadlock retry may mask inconsistent lock order.

### Task 5: Atomic fault handling, events, and snapshots

**Interfaces:**

- Produces strict `inventory.stack.changed.v1` and `inventory.world-drop.changed.v1` event schemas and a domain-complete wallet/inventory recovery snapshot.
- Event and snapshot numeric values are canonical strings; event payloads are MAC/digest verified before application.

- [ ] **Step 1: Write failing rollback and tamper tests**

Inject failures after stack change, drop change, ledger insert, audit insert, event append, and durable outcome finalization. Assert each failure leaves stacks, drop, ledger, audits, action outcome, streams, and outbox unchanged. Add event/snapshot extra-field, digest, MAC, sequence-gap, duplicate, and reordered-stack tests.

- [ ] **Step 2: Run RED**

Run inventory fault tests with existing event append/MAC/snapshot tests and confirm missing inventory event support is the cause.

- [ ] **Step 3: Implement strict events and snapshots**

Extend the closed event unions and append batch builder. Emit inventory stack state to the actor and
fan out drop absolute state deterministically to active authenticated character streams on the same
server/world only; record membership from the normal trusted observation path and do not invent a
Redis/world broker stream. Materialize wallet and inventory together at one recovery cursor,
register it in the production app, and require atomic adapter reconciliation before cursor advance.

- [ ] **Step 4: Run GREEN**

Run the focused inventory fault/event/snapshot tests and existing economy fault tests to verify shared infrastructure did not regress.

### Task 6: Public binding-scoped adapter

**Interfaces:**

- Adds `adapter.inventory(binding)` returning a retained-binding session with `prepareDrop`, `submitDrop`, `prepareClaimDrop`, and `submitClaimDrop`.
- The session accepts backend-issued stack/drop references only; source identity and action identifiers remain private and server-generated.

- [ ] **Step 1: Write failing public-adapter tests**

Using only `backend/src/reference-skymp-adapter/index.ts` exports, prove a retained binding can prepare/submit both actions, cloned bindings are rejected, exact responses/events are verified, duplicates are idempotent, gaps request recovery, and no engine mutation callback occurs before accepted confirmation.

- [ ] **Step 2: Run RED**

Run reference adapter unit/E2E tests and confirm the public inventory API is absent.

- [ ] **Step 3: Implement the minimal adapter surface**

Extend pending action/result validation, expose the retained-binding inventory session, add absolute inventory/drop event application, and preserve existing observation/economy public APIs.

- [ ] **Step 4: Run GREEN**

Run all reference adapter, reconnect/replay, and inventory tests.

### Task 7: Final verification, review, and publication

- [ ] **Step 1: Run focused Task 12 suite**

Run all inventory contract/integration/concurrency/fault/adapter tests. Record exact pass/skip counts and verify no unexpected warnings.

- [ ] **Step 2: Run complete backend gates**

With Node 22 and pnpm 11.9, run `pnpm.cmd --dir backend test` and `pnpm.cmd --dir backend build`. Run `git diff --check` and confirm no secrets or generated runtime files are present.

- [ ] **Step 3: Perform one final independent review**

Review the complete Task 12 diff once for authority bypass, conservation failure, idempotency race, lock-order inversion, unsafe numeric conversion, event/outbox drift, audit leakage, and adapter speculation. Fix only confirmed issues with a failing regression test, then rerun the relevant focused and full gates. Do not restart repetitive review loops after green verification.

- [ ] **Step 4: Commit and push**

Commit the complete approved Task 12 deliverable on `codex/authoritative-inventory-task12`, push it to GitHub, and create/update a stacked draft PR against `codex/authoritative-economy-task11`. Report the commit, PR, exact test/build evidence, and any genuinely unfinished work before beginning Task 13.

---

## Self-review

- Spec coverage: authority, schema, contracts, conservation, transactions, concurrency, idempotency, outbox, audits, snapshots, adapter, rollout, and non-goals each map to a plan task.
- Placeholder scan: no TBD/TODO or unspecified implementation steps remain.
- Type consistency: both actions use canonical decimal quantity strings, UUIDv7 references, existing `ActionContext`, registered domain outcomes, character streams, and absolute event/snapshot state.
- Scope control: direct P2P transfers, crafting, coordinates, durable cell authority, and Redis Streams remain excluded.
