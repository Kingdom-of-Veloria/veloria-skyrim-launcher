# Authoritative Economy Transfer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an exactly-once, server-authoritative `economy.transfer.v1` action that conserves gold, records a balanced ledger, and delivers signed state to both characters through the existing SkyMP bridge.

**Architecture:** Extend the existing authenticated `POST /internal/skymp/v1/actions` registry and transaction executor. MariaDB stores wallets, transfer headers, two-entry ledger rows, durable action outcomes, audits, stream sequences, snapshots, and signed outbox events in the approved boundaries; Redis remains only a rate-limit and replay-hint accelerator. The game client supplies only untrusted amount and target actor intent, while the authenticated SkyMP adapter supplies the UUIDv7 idempotency key and live actor references.

**Tech Stack:** Node 22, TypeScript, Fastify 5, TypeBox, direct `mysql2/promise`, MariaDB 11.4, pnpm 11.9, Vitest 4, Testcontainers, HMAC-SHA256, authenticated WebSockets.

## Global Constraints

- Implement the approved design in `docs/superpowers/specs/2026-08-05-authoritative-economy-transfer-design.md` without adding inventory, world-cell, mint, burn, vendor, tax, or Redis Streams behavior.
- Use migration `021_authoritative_economy.sql`; never edit migrations 001-020 and never use `IF NOT EXISTS` to mask drift.
- Store UUIDv7 identifiers and character/account identities as `BINARY(16)`; use the repository UUID boundary helpers.
- Store money as signed MariaDB `BIGINT`, operate on JavaScript `bigint`, and serialize it as canonical decimal strings.
- Derive the source from the authenticated binding and the target from an active same-server SkyMP actor reference; never accept durable character IDs from the client.
- Reuse `action_requests`, `gameplay_audit`, `character_event_streams`, `outbox_events`, snapshot recovery, HMAC authentication, and authenticated WebSockets.
- Keep the wallet mutation, balanced ledger, durable outcome, audits, both events, and both sequence increments in one MariaDB transaction.
- Replays use the exact raw request-body digest. Same key and digest replay; same key with different bytes conflicts.
- High-risk mutation limiting applies only to new mutations. A valid durable replay remains available when Redis is unavailable.
- Do not stage or commit the root `node_modules/` directory. Do not access production systems or secrets.

---

## File structure

### New files

- `backend/src/db/migrations/021_authoritative_economy.sql` — wallet, transaction header, and double-entry ledger schema plus existing-account backfill.
- `backend/src/bridge/actions/economy-contract.ts` — strict intent, accepted result, durable rejection, and event payload schemas.
- `backend/src/bridge/repositories/economy.ts` — ordered target/binding/wallet/stream locks and atomic wallet/ledger persistence on a supplied connection.
- `backend/src/bridge/actions/economy-transfer.ts` — registered high-risk action and its transaction handler, outcome projection, audits, and participant events.
- `backend/src/bridge/events/append-event-batch.ts` — deterministic multi-stream sequence locking and atomic outbox append.
- `backend/src/bridge/events/economy-wallet-snapshot.ts` — wallet snapshot materializer and strict snapshot payload validator.
- `backend/tests/bridge/economy-contract.test.ts` — unit contract, canonicalization, event MAC fixture, and adapter convergence tests.
- `backend/tests/integration/bridge/economy-transfer.test.ts` — real MariaDB success, rejection, identity, ledger, event, and idempotency tests.
- `backend/tests/integration/bridge/economy-concurrency.test.ts` — double-spend, duplicate, cross-transfer, race, and conservation tests.
- `backend/tests/integration/bridge/economy-faults.test.ts` — injected rollback, Redis loss, response loss, replay, and snapshot recovery tests.
- `backend/tests/fixtures/economy-event-hmac-v1.json` — shared canonical debit/credit payload, digest, and MAC vectors.

### Existing files modified

- `backend/src/repositories/registration.ts` — create the wallet in the account-registration transaction.
- `backend/src/bridge/protocol/action-envelope.ts` — strict discriminated action-envelope union.
- `backend/src/bridge/protocol/action-result.ts` — accepted/rejected response union and canonical response validation.
- `backend/src/bridge/actions/action-registry.ts` — required capabilities, typed domain outcomes, audit and event projections.
- `backend/src/bridge/actions/execute-action.ts` — replay-before-mutation-limit, two-party authority revalidation, durable rejection finalization, and generic projections.
- `backend/src/bridge/audit/write-gameplay-audit.ts` — registration-driven allow-listed wallet aggregate support.
- `backend/src/bridge/events/event-contract.ts` — economy event union and canonical payload validation.
- `backend/src/bridge/events/event-mac.ts` — economy event signing and verification through the existing HMAC domain.
- `backend/src/bridge/events/append-event.ts` — deterministic two-stream batch append using one connection.
- `backend/src/bridge/events/snapshot-provider.ts` — materialize and serve wallet snapshots through the existing recovery envelope.
- `backend/src/reference-skymp-adapter/action-client.ts` — create the trusted transfer envelope.
- `backend/src/reference-skymp-adapter/event-applier.ts` — validate and apply absolute wallet state monotonically.
- `backend/src/app.ts` — register the economy action and snapshot materializer in authoritative composition.
- `backend/src/routes/internal/skymp-actions.ts` — stable durable rejection status mapping and `Cache-Control: no-store`.
- `backend/src/bridge/observability/metrics.ts` and `backend/src/bridge/observability/safe-log.ts` — bounded economy action/outcome labels without identities.
- `backend/tests/integration/schema.test.ts` and `backend/tests/integration/bridge/schema.test.ts` — migration ledger and exact economy schema assertions.
- `backend/tests/registration.test.ts` and `backend/tests/integration/repositories.test.ts` — transactional wallet lifecycle coverage.
- Existing bridge unit/integration suites touched by generalized action, event, snapshot, and adapter unions.

---

### Task 1: Economy schema and wallet lifecycle

**Files:**
- Create: `backend/src/db/migrations/021_authoritative_economy.sql`
- Create: `backend/src/bridge/repositories/economy.ts`
- Modify: `backend/src/repositories/registration.ts`
- Modify: `backend/tests/integration/schema.test.ts`
- Modify: `backend/tests/integration/bridge/schema.test.ts`
- Modify: `backend/tests/registration.test.ts`
- Modify: `backend/tests/integration/repositories.test.ts`

**Interfaces:**
- Consumes: `accounts(id BINARY(16))`, `action_requests(id BINARY(16))`, `uuidBytes()`, and the existing registration transaction.
- Produces: `character_wallets`, `economy_transactions`, and `economy_ledger_entries` with the exact names and constraints used by later tasks, plus `createMissingWallets()` and `countMissingWallets()` deployment reconciliation functions.

- [ ] **Step 1: Write failing migration-ledger and exact-schema tests**

Extend the migration expectation with:

```ts
{ version: 21, name: "021_authoritative_economy.sql", checksum_length: 32 }
```

Assert `character_wallets.balance_minor` is signed `bigint(20)`, wallet/account IDs and transaction IDs are `binary(16)`, all foreign keys use `RESTRICT`, both ledger uniqueness constraints exist, and checks reject negative balances, zero transfer amounts, self-transfers, invalid entry numbers, and negative `balance_after_minor`.

- [ ] **Step 2: Write failing lifecycle tests**

Add tests proving migration 021 backfills exactly one zero-balance wallet for every existing account and `MySqlRegistrationRepository.createPending()` creates the account, wallet, verification, and email outbox atomically. Inject a wallet insert failure and assert no account or mail row remains.

- [ ] **Step 3: Run the focused RED tests**

Run:

```powershell
pnpm.cmd --dir backend exec vitest run tests/integration/schema.test.ts tests/integration/bridge/schema.test.ts tests/registration.test.ts tests/integration/repositories.test.ts
```

Expected: FAIL because migration 021 and transactional wallet creation do not exist.

- [ ] **Step 4: Add migration 021**

Create the three tables from the approved specification and end with an existing-account backfill:

```sql
INSERT INTO character_wallets (character_id, balance_minor, version, created_at, updated_at)
SELECT id, 0, 1, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
FROM accounts;
```

Use explicit constraint and index names. Do not add mint/burn columns or a currency enum.

- [ ] **Step 5: Add wallet creation to registration**

Immediately after account creation on the supplied transaction:

```ts
await transaction.execute(
  `INSERT INTO character_wallets
     (character_id, balance_minor, version, created_at, updated_at)
   VALUES (?, 0, 1, ?, ?)`,
  [uuidBytes(input.accountId), input.createdAt, input.createdAt],
);
```

Add idempotent deployment reconciliation on `backend/src/bridge/repositories/economy.ts`:

```ts
export async function createMissingWallets(connection: PoolConnection, at: Date): Promise<number>;
export async function countMissingWallets(connection: PoolConnection): Promise<number>;
```

`createMissingWallets()` uses `INSERT INTO ... SELECT` with `LEFT JOIN character_wallets` and `WHERE wallet.character_id IS NULL`; it returns `affectedRows`. `countMissingWallets()` returns the exact count of accounts without wallets. Neither function changes an existing balance or version.

- [ ] **Step 6: Run GREEN tests and build**

Run the focused command from Step 3, then:

```powershell
pnpm.cmd --dir backend run build
```

Expected: all focused tests and TypeScript build PASS.

- [ ] **Step 7: Commit Task 1**

```powershell
git add backend/src/db/migrations/021_authoritative_economy.sql backend/src/bridge/repositories/economy.ts backend/src/repositories/registration.ts backend/tests/integration/schema.test.ts backend/tests/integration/bridge/schema.test.ts backend/tests/registration.test.ts backend/tests/integration/repositories.test.ts
git commit -m "feat: add authoritative economy schema"
```

---

### Task 2: Versioned economy action and result contracts

**Files:**
- Create: `backend/src/bridge/actions/economy-contract.ts`
- Modify: `backend/src/bridge/protocol/action-envelope.ts`
- Modify: `backend/src/bridge/protocol/action-result.ts`
- Modify: `backend/src/bridge/actions/action-registry.ts`
- Modify: `backend/src/bridge/actions/noop-observation.ts`
- Create: `backend/tests/bridge/economy-contract.test.ts`
- Modify: `backend/tests/bridge/action-contract.test.ts`

**Interfaces:**
- Consumes: `ActionEnvelopeV1`, `RegisteredAction`, TypeBox `Value.Check`, and `stableJsonBytes()`.
- Produces: `EconomyTransferIntentV1`, `EconomyTransferAcceptedResultV1`, `EconomyTransferRejectedResultV1`, strict envelope variants, and typed `ActionDomainOutcome<TResult, TRejection>`.

- [ ] **Step 1: Write strict RED contract tests**

Test one valid envelope and reject extra properties, zero/negative/leading-zero/overflow amounts, zero or multiple targets, non-actor targets, client source/target IDs, nested idempotency, and a non-UUIDv7 envelope idempotency key. Add canonical accepted and rejected response byte fixtures.

- [ ] **Step 2: Run the focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/economy-contract.test.ts tests/bridge/action-contract.test.ts
```

Expected: FAIL because the economy schemas and action union are absent.

- [ ] **Step 3: Define strict schemas and bigint guards**

Define `amountMinor` as string wire data and validate its runtime range without `Number`:

```ts
export function parsePositiveSignedBigInt(value: string): bigint {
  if (!/^[1-9][0-9]{0,18}$/u.test(value)) throw new EconomyContractError("request_invalid");
  const amount = BigInt(value);
  if (amount > 9_223_372_036_854_775_807n) throw new EconomyContractError("request_invalid");
  return amount;
}
```

Create a strict discriminated union for `bridge.observation.v1` and `economy.transfer.v1` instead of weakening `actionType` to arbitrary text.

- [ ] **Step 4: Generalize action outcomes and capabilities**

Add these registry fields:

```ts
requiredCapabilities: readonly string[];
resultSchema: TSchema;
rejectionSchema?: TSchema;
auditProjection: ActionAuditProjection<TIntent, TResult>;
prepare: (context: ActionPreparationContext, intent: TIntent) => Promise<TPrepared>;
lockAuthority: (connection: PoolConnection, context: ActionContext, prepared: TPrepared) => Promise<TLocked>;
```

`prepare` performs read-only participant discovery before the transaction. `lockAuthority` runs inside the executor transaction and must acquire every action-specific authority lock before nonce/idempotency reservation. The handler signature becomes:

```ts
execute(
  connection: PoolConnection,
  context: ActionContext,
  intent: TIntent,
  authority: TLocked,
): Promise<ActionDomainOutcome<TAccepted, TRejected>>;
```

Represent a handler result as:

```ts
type ActionDomainOutcome<TAccepted, TRejected> =
  | { kind: "accepted"; result: TAccepted }
  | { kind: "rejected"; code: "insufficient_funds" | "balance_limit_exceeded"; result: TRejected };
```

Keep the existing observation action behavior source-compatible by returning an accepted outcome through its registration adapter.

- [ ] **Step 5: Run GREEN tests and build**

Run the Step 2 command and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 6: Commit Task 2**

```powershell
git add backend/src/bridge/actions/economy-contract.ts backend/src/bridge/protocol/action-envelope.ts backend/src/bridge/protocol/action-result.ts backend/src/bridge/actions/action-registry.ts backend/src/bridge/actions/noop-observation.ts backend/tests/bridge/economy-contract.test.ts backend/tests/bridge/action-contract.test.ts
git commit -m "feat: define economy transfer contracts"
```

---

### Task 3: Economy event cryptography and ordered two-stream append

**Files:**
- Modify: `backend/src/bridge/actions/economy-contract.ts`
- Modify: `backend/src/bridge/events/event-contract.ts`
- Modify: `backend/src/bridge/events/event-mac.ts`
- Modify: `backend/src/bridge/events/append-event.ts`
- Create: `backend/src/bridge/events/append-event-batch.ts`
- Create: `backend/tests/fixtures/economy-event-hmac-v1.json`
- Modify: `backend/tests/bridge/economy-contract.test.ts`
- Modify: `backend/tests/bridge/event-append.test.ts`
- Modify: `backend/tests/bridge/event-mac.test.ts`

**Interfaces:**
- Consumes: `character_event_streams`, `bridge_stream_recovery`, `appendOutboxEvent()`, `ChannelKeyProvider`, and existing authoritative-event HMAC domain.
- Produces: `EconomyTransferCommittedPayloadV1`, `economy.transfer.committed.v1`, `appendEventsInOrder(connection, drafts, dependencies)`, and shared golden MAC vectors.

- [ ] **Step 1: Write RED event and lock-order tests**

Assert exact payload keys, `schemaVersion: 1`, `payload.version === schemaVersion`, aggregate version equals stream sequence, unknown keys fail, debit/credit golden digests and MACs match, and two streams are locked by binary stream ID regardless of transfer direction. Assert either quarantined stream rolls back both sequence reservations.

- [ ] **Step 2: Run focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/economy-contract.test.ts tests/bridge/event-append.test.ts tests/bridge/event-mac.test.ts
```

Expected: FAIL because only observation events and one-stream append are supported.

- [ ] **Step 3: Add the economy event union and canonical bytes**

Canonicalize the payload in this order through `stableJsonBytes()`:

```ts
{
  actionType,
  aggregateVersion,
  amountMinor,
  balanceMinor,
  characterId,
  direction,
  transactionId,
  version,
  walletVersion,
}
```

Extend the existing signing and verification dispatch by event type; do not create a separate HMAC key file or domain.

- [ ] **Step 4: Implement deterministic batch append**

Add a helper that snapshots and validates all drafts, sorts unique stream IDs by their 16-byte values, locks all stream rows and recovery rows in that order, assigns each stream's sequence, signs all events, then updates sequences and inserts every outbox row on the supplied connection.

- [ ] **Step 5: Run GREEN tests and build**

Run Step 2 and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 6: Commit Task 3**

```powershell
git add backend/src/bridge/actions/economy-contract.ts backend/src/bridge/events/event-contract.ts backend/src/bridge/events/event-mac.ts backend/src/bridge/events/append-event.ts backend/src/bridge/events/append-event-batch.ts backend/tests/fixtures/economy-event-hmac-v1.json backend/tests/bridge/economy-contract.test.ts backend/tests/bridge/event-append.test.ts backend/tests/bridge/event-mac.test.ts
git commit -m "feat: sign economy transfer events"
```

---

### Task 4: Atomic transfer repository and registered action

**Files:**
- Modify: `backend/src/bridge/repositories/economy.ts`
- Create: `backend/src/bridge/actions/economy-transfer.ts`
- Modify: `backend/src/bridge/audit/write-gameplay-audit.ts`
- Create: `backend/tests/integration/bridge/economy-transfer.test.ts`
- Modify: `backend/tests/bridge/audit-redaction.test.ts`
- Modify: `backend/tests/bridge/repository-boundary.test.ts`

**Interfaces:**
- Consumes: a supplied `PoolConnection`, `ActionContext`, UUID boundary helpers, `appendEventsInOrder()`, and registered outcome/audit interfaces.
- Produces: `createEconomyTransferRegistration(dependencies)` and a handler that returns an accepted or durable rejected domain outcome without starting its own transaction.

- [ ] **Step 1: Write RED success and domain-rejection integration tests**

Seed two eligible accounts, active same-server bindings, wallets, and streams. For success, assert both balance/version changes, one transfer header, exactly two opposite ledger entries summing to zero, two allow-listed audits, two signed events, and no target balance in the source response. For insufficient funds and target overflow, assert a typed rejection projection and no wallet, ledger, audit-acceptance, stream, or outbox mutation.

- [ ] **Step 2: Write RED identity and overflow tests**

Reject self-transfer, missing wallet, inactive target, expired target binding, wrong-server actor reference, ambiguous mapping, amount overflow, target balance overflow, wallet-version exhaustion, stream quarantine, and stream-sequence exhaustion with the exact durable/non-durable classifications from the spec.

- [ ] **Step 3: Run focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/integration/bridge/economy-transfer.test.ts tests/bridge/audit-redaction.test.ts tests/bridge/repository-boundary.test.ts
```

Expected: FAIL because the economy repository and registration are absent.

- [ ] **Step 4: Implement discovery and transactional revalidation**

Implement the registration's `prepare` hook to discover the target before the transaction as a hint only. Implement its `lockAuthority` hook so the executor locks source/target accounts by binary ID, then the server, then source/target bindings by binary binding ID before the executor inserts the nonce and `action_requests`. The handler then locks wallets by binary character ID and event streams through the Task 3 helper. Revalidate actor references, server ownership, eligibility, state, and expiry under lock.

- [ ] **Step 5: Implement wallet and balanced ledger persistence**

Use `bigint` calculations, check source funds and signed target bounds, increment each wallet version once, insert one transaction header, and insert:

```ts
[
  { entryNumber: 1, characterId: sourceId, deltaMinor: -amount, balanceAfterMinor: sourceAfter },
  { entryNumber: 2, characterId: targetId, deltaMinor: amount, balanceAfterMinor: targetAfter },
]
```

Assert the two deltas sum to zero before SQL execution.

- [ ] **Step 6: Add allow-listed wallet audit projection and both event drafts**

Write only scalar IDs, versions, outcome, and correlation through the existing audit repository. Generate debit and credit drafts with absolute resulting balance and wallet version; never emit the idempotency key.

- [ ] **Step 7: Run GREEN tests and build**

Run Step 3 and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 8: Commit Task 4**

```powershell
git add backend/src/bridge/repositories/economy.ts backend/src/bridge/actions/economy-transfer.ts backend/src/bridge/audit/write-gameplay-audit.ts backend/tests/integration/bridge/economy-transfer.test.ts backend/tests/bridge/audit-redaction.test.ts backend/tests/bridge/repository-boundary.test.ts
git commit -m "feat: transfer gold atomically"
```

---

### Task 5: Durable replay, rejection finalization, and mutation limiting

**Files:**
- Modify: `backend/src/bridge/actions/execute-action.ts`
- Modify: `backend/src/bridge/repositories/actions.ts`
- Modify: `backend/src/bridge/security/action-rate-limit.ts`
- Modify: `backend/src/bridge/protocol/action-result.ts`
- Modify: `backend/src/routes/internal/skymp-actions.ts`
- Modify: `backend/tests/bridge/idempotency.test.ts`
- Modify: `backend/tests/bridge/action-rate-limit.test.ts`
- Modify: `backend/tests/integration/bridge/idempotency-concurrency.test.ts`
- Modify: `backend/tests/integration/bridge/economy-transfer.test.ts`

**Interfaces:**
- Consumes: registered typed domain outcomes, `action_requests`, exact authenticated raw-body digest, and existing nonce creation.
- Produces: schema-validated accepted/rejected replay, frozen code-to-status mapping, a bounded replay-query limiter, and new-mutation-only high-risk limiter behavior.

- [ ] **Step 1: Write RED durable outcome tests**

Test byte-identical accepted replay, byte-identical rejected replay after balances later change, same key/different raw bytes conflict, corrupt stored response fails closed, and response loss followed by exact-body retry performs one logical mutation.

- [ ] **Step 2: Write RED rate-limit and Redis-loss tests**

Prove a completed or rejected durable outcome replays when Redis is unavailable and does not consume the high-risk mutation limit. Prove the separate replay-query budget limits authenticated database probes using Redis normally and a bounded in-process emergency counter when Redis is unavailable. Prove a genuinely new economy request fails closed when the high-risk limiter is unavailable. Keep the transport nonce fresh while reusing the exact body bytes.

- [ ] **Step 3: Run focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/idempotency.test.ts tests/bridge/action-rate-limit.test.ts tests/integration/bridge/idempotency-concurrency.test.ts tests/integration/bridge/economy-transfer.test.ts
```

Expected: FAIL because replay currently occurs after rate limiting and only accepted outcomes can be finalized.

- [ ] **Step 4: Move durable replay probe before mutation limiting**

After authenticated identity preflight, consume a separate bounded replay-query budget, then query `action_requests` by server/key. If present, validate digest, action type/version, character, correlation, state, and canonical accepted/rejected response. Replay or conflict without entering the mutation limiter. If absent, consume the registered high-risk limit and enter fresh execution. The replay budget uses Redis when available and a capacity-bounded, TTL-bounded in-process emergency counter per authenticated server when Redis is unavailable; exhaustion returns `429` without converting ordinary Redis loss into `503`.

- [ ] **Step 5: Finalize durable rejections in the same transaction**

When the handler returns `kind: "rejected"`, write the rejection audit projection, complete `action_requests` as `rejected`, store the canonical response, and commit with no domain/event mutation. Map stored codes deterministically:

```ts
const durableStatus = {
  insufficient_funds: 409,
  balance_limit_exceeded: 409,
} as const;
```

Replace the existing digest-conflict audit's hard-coded `bridge-observation` aggregate with the resolved registration's sanitized conflict audit projection. Economy conflicts record only the source wallet aggregate ID, null versions, `outcome = 'rejected'`, and the correlation ID.

Set `Cache-Control: no-store` for every action outcome.

- [ ] **Step 6: Run GREEN tests and build**

Run Step 3 and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 7: Commit Task 5**

```powershell
git add backend/src/bridge/actions/execute-action.ts backend/src/bridge/repositories/actions.ts backend/src/bridge/security/action-rate-limit.ts backend/src/bridge/protocol/action-result.ts backend/src/routes/internal/skymp-actions.ts backend/tests/bridge/idempotency.test.ts backend/tests/bridge/action-rate-limit.test.ts backend/tests/integration/bridge/idempotency-concurrency.test.ts backend/tests/integration/bridge/economy-transfer.test.ts
git commit -m "feat: replay durable economy outcomes"
```

---

### Task 6: Production composition, capability enforcement, and adapter command

**Files:**
- Modify: `backend/src/app.ts`
- Modify: `backend/src/bridge/observability/metrics.ts`
- Modify: `backend/src/bridge/observability/safe-log.ts`
- Modify: `backend/src/reference-skymp-adapter/action-client.ts`
- Modify: `backend/tests/bridge/reference-adapter.test.ts`
- Modify: `backend/tests/bridge/metrics.test.ts`
- Modify: `backend/tests/bridge/log-redaction.test.ts`
- Modify: `backend/tests/server-bootstrap.test.ts`
- Modify: `backend/tests/integration/bridge/reference-adapter-e2e.test.ts`

**Interfaces:**
- Consumes: `createEconomyTransferRegistration()`, HMAC action client, authenticated server capabilities, and app production dependencies.
- Produces: production registration of `economy.transfer.v1` and `createEconomyTransferEnvelope()` in the reference adapter.

- [ ] **Step 1: Write RED composition and trust-boundary tests**

Assert production composition registers the economy action with current channel keys, requires `actions` and `economy.transfer`, rejects unsigned/public requests, has no `/api/v1/economy/transfer`, rejects client-supplied identities, and records only bounded action/outcome metric labels.

- [ ] **Step 2: Write RED adapter command tests**

Assert the adapter session retains the admitted `bindingId` and source actor reference, generates UUIDv7 idempotency, preserves exact retry body bytes, emits only amount and target actor reference from the action caller, and never accepts a source/target character ID, source actor reference, or calculated balance from that caller.

- [ ] **Step 3: Run focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/reference-adapter.test.ts tests/bridge/metrics.test.ts tests/bridge/log-redaction.test.ts tests/server-bootstrap.test.ts tests/integration/bridge/reference-adapter-e2e.test.ts
```

Expected: FAIL because economy composition and adapter command support are absent.

- [ ] **Step 4: Wire registration and capability checks**

Create one `ActionRegistry` containing observation and economy registrations. Validate every registration's `requiredCapabilities` against the authenticated and transactionally reloaded server capabilities before handling.

- [ ] **Step 5: Implement trusted adapter envelope creation**

Construct the adapter action client with its admitted binding and source actor reference. Expose a method that accepts only `{ targetActorReference, worldInstance, amountMinor }`, reads source authority from the retained binding, generates UUIDv7 idempotency/correlation IDs, canonicalizes once, signs that exact byte buffer, and retains it for safe retransmission.

- [ ] **Step 6: Run GREEN tests and build**

Run Step 3 and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 7: Commit Task 6**

```powershell
git add backend/src/app.ts backend/src/bridge/observability/metrics.ts backend/src/bridge/observability/safe-log.ts backend/src/reference-skymp-adapter/action-client.ts backend/tests/bridge/reference-adapter.test.ts backend/tests/bridge/metrics.test.ts backend/tests/bridge/log-redaction.test.ts backend/tests/server-bootstrap.test.ts backend/tests/integration/bridge/reference-adapter-e2e.test.ts
git commit -m "feat: wire economy transfer authority"
```

---

### Task 7: Wallet snapshot and monotonic adapter application

**Files:**
- Create: `backend/src/bridge/events/economy-wallet-snapshot.ts`
- Modify: `backend/src/bridge/events/snapshot-provider.ts`
- Modify: `backend/src/reference-skymp-adapter/event-applier.ts`
- Modify: `backend/src/reference-skymp-adapter/event-client.ts`
- Modify: `backend/src/reference-skymp-adapter/index.ts`
- Modify: `backend/tests/bridge/snapshot-recovery.test.ts`
- Modify: `backend/tests/bridge/reference-adapter.test.ts`
- Modify: `backend/tests/integration/bridge/reconnect-replay.test.ts`
- Modify: `backend/tests/integration/bridge/reference-adapter-e2e.test.ts`

**Interfaces:**
- Consumes: `character_wallets`, `character_event_streams`, `bridge_snapshots`, `SnapshotEnvelopeV1`, and economy transfer events.
- Produces: `EconomyWalletSnapshotV1`, an authoritative snapshot materializer, and absolute set-if-newer adapter wallet state.

- [ ] **Step 1: Write RED snapshot and convergence tests**

Test consistent wallet/stream snapshot creation, exact payload keys, `streamSequence === throughSequence === aggregateVersion`, digest/MAC tampering, stale snapshot rejection, gap recovery, replay after boundary, and prohibition on pruning without a covering snapshot. Prove the provider serves a snapshot only to the authenticated server that owns the active binding and rejects another server or an expired binding.

Test response-first, event-first, duplicate, reordered event, equal-version/equal-balance duplicate, equal-version/different-balance conflict, and older wallet-version ignore behavior. Prove both event and snapshot application reject a `characterId` different from the adapter session's retained character.

- [ ] **Step 2: Run focused RED tests**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/snapshot-recovery.test.ts tests/bridge/reference-adapter.test.ts tests/integration/bridge/reconnect-replay.test.ts tests/integration/bridge/reference-adapter-e2e.test.ts
```

Expected: FAIL because wallet snapshots and wallet-version application are absent.

- [ ] **Step 3: Implement snapshot materialization**

In one consistent transaction, lock/read the wallet and stream, build:

```ts
{
  version: 1,
  snapshotType: "economy.wallet.snapshot.v1",
  characterId,
  balanceMinor,
  walletVersion,
  streamSequence,
  generatedAt,
}
```

Store it through the existing signed snapshot repository with `throughSequence` and `aggregateVersion` both equal to `streamSequence`.

- [ ] **Step 4: Implement absolute monotonic application**

The adapter stores its intended retained `characterId` with `{ balanceMinor, walletVersion }`. Reject any event or snapshot for another character. Apply newer versions by replacement, treat equal-version/equal-balance as duplicate, fail closed on equal-version/different-balance, and never add or subtract the event amount from local state.

- [ ] **Step 5: Run GREEN tests and build**

Run Step 2 and `pnpm.cmd --dir backend run build`. Expected: PASS.

- [ ] **Step 6: Commit Task 7**

```powershell
git add backend/src/bridge/events/economy-wallet-snapshot.ts backend/src/bridge/events/snapshot-provider.ts backend/src/reference-skymp-adapter/event-applier.ts backend/src/reference-skymp-adapter/event-client.ts backend/src/reference-skymp-adapter/index.ts backend/tests/bridge/snapshot-recovery.test.ts backend/tests/bridge/reference-adapter.test.ts backend/tests/integration/bridge/reconnect-replay.test.ts backend/tests/integration/bridge/reference-adapter-e2e.test.ts
git commit -m "feat: recover authoritative wallet state"
```

---

### Task 8: Concurrency, fault injection, rollout gate, and full verification

**Files:**
- Create: `backend/tests/integration/bridge/economy-concurrency.test.ts`
- Create: `backend/tests/integration/bridge/economy-faults.test.ts`
- Modify: economy and bridge source files only when a RED acceptance case exposes a defect.
- Modify: `docs/superpowers/specs/2026-08-05-authoritative-economy-transfer-design.md` only to mark implementation verification evidence, without changing approved behavior.

**Interfaces:**
- Consumes: the complete Task 1-7 economy action, event, snapshot, adapter, and schema interfaces.
- Produces: the final Task 11 acceptance evidence and a deploy-disabled closed-alpha feature ready for review.

- [ ] **Step 1: Write RED concurrency tests**

Using disposable MariaDB 11.4, verify:

- ten independent transfers cannot overdraw one wallet;
- fifty concurrent exact duplicates create one transfer and two ledger rows;
- concurrent opposite-direction transfers complete without deadlock and conserve total balance;
- target mapping changed between preflight and lock fails closed;
- generated bounded transfer sequences preserve total currency and nonnegative balances after every commit and replay.

- [ ] **Step 2: Write RED fault-injection tests**

Inject failures at each wallet update, transaction insert, both ledger inserts, audit insertion, signing, both event inserts, both sequence updates, and action completion. After each, assert balances, wallet versions, transaction/ledger/audit rows, action outcome, outbox rows, and stream sequences equal their pre-request values.

Add Redis flush/unavailable, lost response, acknowledgement loss, duplicate delivery, disconnect/replay, poisoned event, and snapshot fallback cases.

- [ ] **Step 3: Run the Task 11 RED acceptance gate**

```powershell
pnpm.cmd --dir backend exec vitest run tests/integration/bridge/economy-concurrency.test.ts tests/integration/bridge/economy-faults.test.ts
```

Expected: initial failures must identify a concrete missing invariant; never weaken an assertion merely to turn the suite green.

- [ ] **Step 4: Fix each invariant with the smallest production change**

For each RED case, change only the responsible Task 1-7 unit, rerun the single failing test, then rerun both Task 8 files. Preserve the approved authority and transport boundaries.

- [ ] **Step 5: Run focused economy verification**

```powershell
pnpm.cmd --dir backend exec vitest run tests/bridge/economy-contract.test.ts tests/integration/bridge/economy-transfer.test.ts tests/integration/bridge/economy-concurrency.test.ts tests/integration/bridge/economy-faults.test.ts
pnpm.cmd --dir backend run build
pnpm.cmd --dir backend run lint
```

Expected: PASS with no skipped economy tests.

- [ ] **Step 6: Run the complete repository gate**

Use the repository-pinned Node 22 environment and disposable local services:

```powershell
pnpm.cmd --dir backend test
pnpm.cmd --dir backend run build
pnpm.cmd --dir backend audit --audit-level high
pnpm.cmd --dir launcher test
pnpm.cmd --dir launcher run build
pnpm.cmd --dir launcher audit --audit-level high
python -m pytest
cargo test --manifest-path launcher/src-tauri/Cargo.toml --locked
cargo build --manifest-path launcher/src-tauri/Cargo.toml --locked
git diff --check
```

Expected: all existing and new tests pass; audits report no actionable npm vulnerabilities; the previously documented upstream Linux-only GLib advisory remains disclosed rather than hidden.

- [ ] **Step 7: Verify rollout remains disabled**

Query the seeded/test SkyMP server capabilities and prove `economy.transfer` is absent unless explicitly enabled for the closed-alpha fixture. Execute `createMissingWallets()` once after old account writers are drained, then require `countMissingWallets() === 0` before enabling the test fixture.

- [ ] **Step 8: Commit Task 8**

```powershell
git add backend/tests/integration/bridge/economy-concurrency.test.ts backend/tests/integration/bridge/economy-faults.test.ts docs/superpowers/specs/2026-08-05-authoritative-economy-transfer-design.md
git commit -m "test: harden authoritative economy transfers"
```

- [ ] **Step 9: Request independent code and security review**

Provide reviewers with the approved spec, this plan, all Task 11 commits, exact test totals, MariaDB version, injected-failure matrix, and disclosure that production was not contacted. Resolve every confirmed Critical or Important finding through a new RED test and focused fix before publishing.
