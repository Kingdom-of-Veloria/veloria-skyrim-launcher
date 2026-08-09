# Outbox Delivery Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the existing MariaDB outbox/WebSocket path with durable jittered retries, atomic replay acknowledgement settlement, graceful claim release, and readiness-aware backlog gauges.

**Architecture:** Keep the MySQL transactional outbox and authenticated WebSocket as the only durable delivery path. Session-local delivery proofs authorize one bounded ACK transaction; fenced release distinguishes genuine failure from graceful shutdown; the health worker samples bounded backlog scopes outside dispatch.

**Tech Stack:** Node 22.23.2, pnpm 11.9.0, TypeScript, Fastify 5, direct `mysql2/promise`, MariaDB/InnoDB, Vitest, existing HMAC/WebSocket bridge.

## Global Constraints

- Do not add migration 025 or modify migrations 001–024.
- Do not add Redis Streams, a broker, a second event pipeline, an HTTP delivery route, or exactly-once claims.
- Keep event payloads, domain transactions, character actions, snapshots, economy, inventory, world drops, and world cells unchanged.
- Redis and metrics remain non-authoritative; MySQL outbox state, leases, and cursors remain authoritative.
- Attempt 5 quarantines only after a genuine failed delivery. Graceful shutdown reverses the reserved claim attempt and never quarantines.
- ACK settlement and cursor advancement use one transaction and the exact authenticated socket's server-internal delivery proofs.
- Preserve close code 1013 and existing stable protocol errors.
- Do not expose identities as metrics labels or logs.
- Use strict RED→GREEN TDD and one final Task 14 review only after all gates pass.
- Do not access secrets, production systems, or live data.

## Runtime Commands

Run project commands from `F:\Kingdoms-of-Veloria-Portable\backend` with the exact approved toolchain:

```powershell
$env:PATH = 'F:\Tools\node-v22.23.2-win-x64;' + $env:PATH
$node22 = 'F:\Tools\node-v22.23.2-win-x64\node.exe'
$pnpm119 = 'C:\Users\Sarah\AppData\Local\node\corepack\v1\pnpm\11.9.0\bin\pnpm.cjs'
& $node22 $pnpm119 --version  # must print 11.9.0
```

---

### Task 1: Equal-jitter retry schedule and fenced release primitives

**Files:**

- Create: `backend/src/bridge/events/retry-schedule.ts`
- Create: `backend/tests/bridge/retry-schedule.test.ts`
- Modify: `backend/src/bridge/events/claim-events.ts`
- Modify: `backend/tests/integration/bridge/outbox-atomicity.test.ts`

**Interfaces:**

```typescript
export interface EventRetrySchedule {
  delayMilliseconds(failedAttempt: number): number;
}

export type ReleaseEventLeaseInput = EventLeaseFence & (
  | { disposition: "retry"; retryDelayMilliseconds: number }
  | { disposition: "shutdown" }
);
```

`releaseEventLease()` returns `boolean`, retains exact owner/token/attempt/live-lease fencing, uses MariaDB time, and either preserves attempt count plus future `available_at` for retry or decrements exactly one reserved attempt plus immediate availability for shutdown.

- [ ] **Step 1: Write failing retry-schedule tests**

Inject a deterministic `randomIntegerInclusive(min, max)` source. Verify attempts 1–4 use the approved equal-jitter ranges, every result is positive, ceiling is exponential and capped, invalid attempts/random results fail closed, and no identity/payload is required.

- [ ] **Step 2: Run RED unit test**

```powershell
& $node22 $pnpm119 exec vitest run tests/bridge/retry-schedule.test.ts
```

Expected: missing module/API failures only.

- [ ] **Step 3: Implement the pure scheduler**

Use integer-only arithmetic:

```typescript
const ceiling = Math.min(300_000, 1_000 * 2 ** (failedAttempt - 1));
const lower = Math.floor(ceiling / 2) + 1;
return randomIntegerInclusive(lower, ceiling);
```

Production uses `node:crypto` `randomInt(lower, ceiling + 1)`; tests inject a deterministic source.

- [ ] **Step 4: Write failing MariaDB release tests**

Cover retry delay persisted with database time, no reclaim before due, reclaim when due, stale/wrong/expired fence no-op, shutdown immediate release, exact attempt decrement, attempt-zero floor, and no state change outside the target row.

- [ ] **Step 5: Implement fenced release union**

Use affected-row-checked SQL with `TIMESTAMPADD(MICROSECOND, ?, UTC_TIMESTAMP(6))` for retry and `UTC_TIMESTAMP(6)` for shutdown. Do not read/update using application time.

- [ ] **Step 6: Run GREEN primitive tests**

```powershell
& $node22 $pnpm119 exec vitest run tests/bridge/retry-schedule.test.ts tests/integration/bridge/outbox-atomicity.test.ts --testTimeout=15000 --no-file-parallelism --maxWorkers=1
```

Expected: both files pass.

### Task 2: Atomic replay acknowledgement reconciliation

**Files:**

- Modify: `backend/src/bridge/events/acknowledge.ts`
- Modify: `backend/src/bridge/events/channel-session.ts`
- Modify: `backend/tests/bridge/event-delivery.test.ts`
- Modify: `backend/tests/integration/bridge/reconnect-replay.test.ts`

**Interfaces:**

```typescript
export type DeliveredEventProof =
  | { mode: "replay"; eventId: string; streamId: string; sequence: string }
  | {
      mode: "claimed"; eventId: string; streamId: string; sequence: string;
      leaseOwner: string; leaseToken: string; deliveryAttempts: number;
    };

export interface AcknowledgementRepository {
  getCursor(input: { serverId: string; streamId: string }): Promise<bigint>;
  reconcileAcknowledgement(input: {
    serverId: string; streamId: string;
    acknowledgedSequence: bigint;
    deliveredFrom: bigint; deliveredThrough: bigint;
    deliveredEvents: readonly DeliveredEventProof[];
    updatedAt: Date;
  }): Promise<bigint>;
  releaseClaims(input: {
    claims: readonly ClaimedAuthoritativeEvent[];
    disposition: "retry" | "shutdown";
  }): Promise<void>;
}
```

- [ ] **Step 1: Write failing session-proof tests**

Verify replay and claimed proofs are recorded only after successful send; duplicate replay cannot downgrade a claimed proof; ACK supplies an exact contiguous proof range; delivered frontier bounds remain enforced; forward/gap/wrong-stream/mismatched event proofs reject; duplicate ACK prunes proofs; proof state remains bounded to 100 per stream.

- [ ] **Step 2: Write failing MariaDB ACK tests**

Cover pending replay settlement plus cursor commit, leased exact-fence settlement, delivered global row no-op plus independent server cursor, row claimed between replay send/ACK rejection, stale/expired fence rejection, injected failure after row settlement and after cursor write rolling back both, concurrent ACK monotonicity, snapshot/quarantine blockers, inactive binding, and exact contiguous range validation.

- [ ] **Step 3: Run RED ACK tests**

```powershell
& $node22 $pnpm119 exec vitest run tests/bridge/event-delivery.test.ts tests/integration/bridge/reconnect-replay.test.ts --testTimeout=15000 --no-file-parallelism --maxWorkers=1
```

Expected: missing proof/reconcile API and replay-pending settlement assertions fail; prior protocol tests remain green.

- [ ] **Step 4: Implement session proofs and one ACK transaction**

Remove the out-of-transaction cursor decision. In one transaction lock server, ordered active bindings, stream, recovery, snapshot recovery, cursor, and exact outbox sequence range. Enforce the design's state/proof matrix and advance cursor last. Continue exposing `getCursor()` only for initial session frontier discovery; never use it to authorize ACK.

- [ ] **Step 5: Run GREEN ACK tests**

Run the Step 3 command. Expected: both files pass, including fault and concurrent cases.

### Task 3: Failure-versus-shutdown session and dispatcher lifecycle

**Files:**

- Modify: `backend/src/bridge/events/channel-session.ts`
- Modify: `backend/src/workers/outbox-dispatcher.ts`
- Modify: `backend/src/routes/bridge-websocket.ts`
- Modify: `backend/src/workers/worker-supervisor.ts` only if the tracked shutdown interface must become async
- Modify: `backend/tests/integration/bridge/poison-event.test.ts`
- Modify: `backend/tests/bridge/graceful-shutdown.test.ts`
- Modify: `backend/tests/bridge/websocket-route.test.ts`

**Interfaces:**

```typescript
close(disposition?: "retry" | "shutdown"): Promise<void>;
```

Default is `retry`. A supervisor-tracked wrapper exposes an awaited async close path; raw peer close still schedules retry.

- [ ] **Step 1: Write failing lifecycle tests**

Prove fourth failure schedules, fifth genuine failure quarantines, graceful attempt-five shutdown does not quarantine, worker abort/no-live-channel-before-send uses immediate shutdown release, transport/peer/slow-consumer failure uses retry, cleanup is idempotent, and supervisor awaits claim release before `pool.end()`.

- [ ] **Step 2: Run RED lifecycle tests**

```powershell
& $node22 $pnpm119 exec vitest run tests/integration/bridge/poison-event.test.ts tests/bridge/graceful-shutdown.test.ts tests/bridge/websocket-route.test.ts --testTimeout=15000 --no-file-parallelism --maxWorkers=1
```

Expected: disposition/await-order assertions fail against the old unconditional close/release behavior.

- [ ] **Step 3: Implement disposition-aware cleanup**

Track the asynchronous channel cleanup wrapper in `ActiveSocketRegistry`. During supervisor shutdown, serialize behind current operations, await `session.close("shutdown")`, unregister live/admission leases, then close socket 1013. Peer close/error invokes `session.close("retry")`. In dispatch, an abort before send or no accepting channel uses shutdown release; caught delivery failure uses retry/quarantine.

- [ ] **Step 4: Run GREEN lifecycle tests**

Run the Step 2 command. Expected: all named files pass without weakening poison recovery or backpressure assertions.

### Task 4: Readiness-aware outbox gauges

**Files:**

- Modify: `backend/src/bridge/observability/metrics.ts`
- Modify: `backend/src/workers/bridge-health-probe.ts`
- Modify: `backend/tests/bridge/metrics.test.ts`
- Modify: `backend/tests/bridge/health-probe.test.ts`
- Modify: `backend/tests/bridge/telemetry-wiring.test.ts`

**Interfaces:**

```typescript
type OutboxScope = "total" | "active_binding_ready" | "retry_scheduled";
```

`BridgeMetricLabels` permits only that closed value set for `outboxScope`. Both outbox metrics are gauges.

- [ ] **Step 1: Write failing metric-label/kind tests**

Assert only three scopes are accepted, arbitrary/identity-like labels reject, new observations replace prior gauge values, and `outbox_age_seconds` is no longer accumulated as a histogram.

- [ ] **Step 2: Write failing health classification tests**

Seed total backlog, due front-of-stream ready work with active binding/server, future retries, expired/inactive bindings, quarantine, and snapshot blockers. Verify exact depth/age scope samples, zero empty scope values, query failure non-gating, and no identity labels.

- [ ] **Step 3: Run RED metrics tests**

```powershell
& $node22 $pnpm119 exec vitest run tests/bridge/metrics.test.ts tests/bridge/health-probe.test.ts tests/bridge/telemetry-wiring.test.ts
```

Expected: missing label/kind/classification assertions fail; dispatch-no-statistics assertion remains green.

- [ ] **Step 4: Implement bounded gauges and non-locking aggregate queries**

Keep sampling in `BridgeHealthProbeWorker`. Use MariaDB time, existing indexes, no `FOR UPDATE`, no dispatch-cycle query, and best-effort exception isolation. Emit zero samples when a scope is empty.

- [ ] **Step 5: Run GREEN metric tests**

Run the Step 3 command. Expected: all named files pass.

### Task 5: App wiring and Task 14 acceptance gates

**Files:**

- Modify: `backend/src/app.ts`
- Modify: `backend/tests/server-bootstrap.test.ts` only if constructor/wiring assertions require it
- Modify: `docs/superpowers/specs/2026-08-09-outbox-delivery-reliability-design.md` only for factual implementation corrections, never scope expansion

**Interfaces:**

- Production constructs one retry schedule and injects it into acknowledgement/session release flow.
- Existing route paths, event contracts, schemas, and WebSocket client frames remain unchanged.

- [ ] **Step 1: Add wiring tests before production wiring**

Prove the production app uses the retry scheduler, async shutdown wrapper, atomic acknowledgement repository, and scoped health samples while retaining existing injection seams for tests.

- [ ] **Step 2: Run Task 14 focused gate**

```powershell
$focused = @(
  'tests/bridge/retry-schedule.test.ts',
  'tests/integration/bridge/outbox-atomicity.test.ts',
  'tests/bridge/event-delivery.test.ts',
  'tests/integration/bridge/reconnect-replay.test.ts',
  'tests/integration/bridge/poison-event.test.ts',
  'tests/bridge/graceful-shutdown.test.ts',
  'tests/bridge/websocket-route.test.ts',
  'tests/bridge/metrics.test.ts',
  'tests/bridge/health-probe.test.ts',
  'tests/bridge/telemetry-wiring.test.ts',
  'tests/server-bootstrap.test.ts'
)
& $node22 $pnpm119 exec vitest run @focused --testTimeout=15000 --no-file-parallelism --maxWorkers=1
```

Expected: every focused Task 14 test passes.

- [ ] **Step 3: Run shared regression gate**

Run event lease, backpressure, snapshot recovery, quarantine recovery, channel credentials, admission, HMAC, action replay, economy, inventory, world-cell, and reference-adapter suites affected by lifecycle/app changes. Expected: no regression.

- [ ] **Step 4: Run definitive full/build/diff gates**

```powershell
& $node22 $pnpm119 exec vitest run --testTimeout=15000 --no-file-parallelism --maxWorkers=1
& $node22 $pnpm119 run build
$git = 'C:\Users\Sarah\.cache\codex-runtimes\codex-primary-runtime\dependencies\native\git\cmd\git.exe'
& $git diff --check
& $git status --short
```

Expected: full backend passes with only documented skips; build and diff check exit zero; no migration 025, root `node_modules`, secret, production artifact, or ignored SDD file is staged.

- [ ] **Step 5: Report and commit**

Update the ignored Task 14 SDD report with RED/GREEN evidence, exact counts, tool versions, scope audit, and concerns. Stage only Task 14 files and commit:

```powershell
& $git commit -m "fix: harden outbox delivery reliability"
```

Do not push until the single final Task 14 review is clean.
