# Outbox Delivery Reliability Design

**Status:** Approved for Task 14 implementation

## Purpose

Task 14 hardens the existing MariaDB transactional outbox and authenticated WebSocket delivery path. It adds durable retry scheduling, distinguishes graceful shutdown from failed delivery, atomically reconciles replay acknowledgements with outbox state, and exposes bounded backlog metrics that distinguish total work from work currently ready for an active binding.

The delivery model remains at least once. Domain mutations remain authoritative only after their MariaDB transaction commits. The reference adapter remains responsible for idempotent application of signed, ordered absolute events.

## Non-goals

Task 14 does not:

- add a migration, message broker, Redis Streams, NATS, RabbitMQ, Kafka, or another delivery database;
- change event payloads, domain transactions, economy, inventory, world drops, world cells, snapshots, or character admission;
- add movement, position, combat, physics, or client anti-cheat state;
- turn Redis health, metrics, or process memory into delivery authority;
- guarantee exactly-once transport or speculative client mutation;
- add HTTP event-delivery or acknowledgement endpoints;
- prune outbox history or change the existing poison-recovery policy.

## Existing schema and migration decision

No migration 025 is required. Migration 024 remains the latest migration.

The current outbox already has:

- `available_at` for durable scheduling;
- `delivery_attempts`;
- pending, leased, delivered, and quarantined states;
- lease owner, token, and expiry fencing;
- indexes for due delivery and claim scans;
- per-server consumer cursors;
- active connection and recovery state.

Task 14 must not add a speculative index migration. If a later production `EXPLAIN` proves a readiness metric query needs a covering index, that is a separate operational change with its own evidence.

## Retry scheduling and attempt accounting

Claiming an outbox row reserves one delivery attempt by incrementing `delivery_attempts`. A reserved attempt becomes a genuine failed delivery only when the channel send, peer session, slow-consumer path, or other delivery operation fails after the claim.

Failures 1 through 4 are released to `pending` with an equal-jitter exponential delay persisted in `available_at`:

```text
ceiling_ms = min(300000, 1000 * 2^(attempt - 1))
delay_ms = floor(ceiling_ms / 2) + random_integer(1, ceiling_ms - floor(ceiling_ms / 2))
```

Every retry delay is positive. The fifth genuine failed delivery is quarantined through the existing poison-event path; it is not scheduled a sixth time. The scheduling helper accepts only positive integral attempt numbers and uses an injectable bounded random source for deterministic tests.

MariaDB computes retry availability:

```sql
available_at = TIMESTAMPADD(MICROSECOND, retry_delay_ms * 1000, UTC_TIMESTAMP(6))
```

Application time is not authoritative for scheduling.

Graceful shutdown, worker-abort-before-send, and disappearance of a live channel before send are not failed deliveries. Their fenced release:

- returns the row to `pending` immediately at `UTC_TIMESTAMP(6)`;
- clears the lease;
- decrements the claim-reserved `delivery_attempts` by exactly one, never below zero;
- never quarantines an attempt-five claim.

Both retry and shutdown release require the exact event ID, lease owner, lease token, delivery-attempt count, and an unexpired lease. A stale, expired, or mismatched fence changes nothing and returns `false`; lease expiry remains crash recovery.

## Delivery proof model

`EventChannelSession` records a bounded server-internal proof only after an event frame is successfully handed to the WebSocket queue. Proofs are keyed by stream and sequence and are never accepted from the client.

```typescript
type DeliveredEventProof =
  | {
      mode: "replay";
      eventId: string;
      streamId: string;
      sequence: string;
    }
  | {
      mode: "claimed";
      eventId: string;
      streamId: string;
      sequence: string;
      leaseOwner: string;
      leaseToken: string;
      deliveryAttempts: number;
    };
```

A duplicate send cannot downgrade a claimed proof to a replay proof. The session retains at most the bounded delivery page/window of 100 proofs per stream and prunes acknowledged proofs immediately.

The client acknowledgement frame remains unchanged: stream ID plus acknowledged sequence. The session rejects acknowledgement beyond its delivered frontier, then passes the exact internal contiguous proof set to the repository.

## Atomic acknowledgement reconciliation

The old cursor read outside the transaction is removed from the acknowledgement decision. One repository transaction performs both cursor advancement and outbox settlement.

Lock order is:

1. authenticated `skymp_servers` row; require active status and event capability;
2. all active, unexpired bindings for the stream character and authenticated server, ordered by binary binding ID; require at least one;
3. character event stream;
4. stream recovery row; reject quarantined or closed recovery;
5. delete expired snapshot recovery using MariaDB time, then lock remaining snapshot recovery; require none active;
6. create a zero cursor row if absent, then lock the server/stream cursor;
7. lock outbox rows from `current + 1` through the requested acknowledgement in ascending sequence order.

The transaction requires an exact contiguous range with no missing, duplicated, wrong-stream, or wrong-event proof.

Settlement rules are:

- `delivered`: no outbox state change; it may be replayed independently to another authorized server cursor;
- `pending`: may transition to `delivered` only from a `replay` proof generated by this authenticated socket and only while still pending;
- `leased`: may transition to `delivered` only from a `claimed` proof with the exact current owner/token/attempt and live lease;
- `quarantined`, missing, expired/stale lease, mismatched event, noncontiguous sequence, or wrong proof mode: roll back.

The cursor advances last. Cursor advancement and every row settlement commit or roll back together. Cursor values are monotonic and never decrease.

Duplicate acknowledgement at or below the current cursor is idempotent. If the prior response was lost, the repository returns the current cursor; the session prunes its already-settled proofs. A replay row claimed by a dispatcher after it was sent but before acknowledgement is rejected because the replay proof lacks the current claim fence.

The repository processes at most 100 events per acknowledgement transaction, matching the existing WebSocket/replay page cap.

## Session and shutdown lifecycle

`EventChannelSession.close(disposition)` accepts:

- `retry` for peer disconnect, send failure, slow consumer, and operator disconnect;
- `shutdown` for supervisor shutdown, worker leadership abort before send, and application drain.

Close is serialized and idempotent. Replay proofs require no lease release. Claimed proofs are released or quarantined according to the disposition and attempt number.

The WebSocket route registers an asynchronous shutdown wrapper with `ActiveSocketRegistry`, not the raw socket. Supervisor shutdown performs:

1. stop accepting new channel work;
2. serialize behind the current channel operation;
3. await `session.close("shutdown")` and immediate fenced claim release;
4. unregister the live channel and admission channel lease;
5. close the socket with code 1013;
6. only then permit MySQL pool shutdown.

Ordinary peer close uses `retry`. If MariaDB is unavailable during cleanup, the code does not claim immediate release succeeded; durable lease expiry remains the fallback.

The outbox dispatch cycle similarly uses `shutdown` when an abort occurs before send or no live channel accepts the event. It uses `retry` after an actual delivery failure and quarantines exactly the fifth genuine failure.

## Backlog metrics

Metric names remain `outbox_depth` and `outbox_age_seconds`. Add one closed, low-cardinality label:

```text
outboxScope = total | active_binding_ready | retry_scheduled
```

No event, stream, binding, character, or server identity can become a metric label.

Definitions:

- `total`: all pending or leased outbox rows; age from oldest `created_at`;
- `active_binding_ready`: signed, due, non-quarantined, non-snapshot-blocked, below-five-attempt front-of-stream work for an active server with an active unexpired binding and currently claimable delivery state;
- `retry_scheduled`: pending rows with attempts 1 through 4 and `available_at > UTC_TIMESTAMP(6)`.

`outbox_depth` and `outbox_age_seconds` are gauges; observing a new sample replaces the prior value for the same bounded labels. The health-probe worker samples best effort outside dispatch. Sampling failure never blocks delivery and `/healthz` remains liveness-only in Task 14.

Readiness queries are non-locking, index-guided, and bounded to aggregate counts/ages. They are not executed inside the dispatch cycle.

## Stable errors and protocol compatibility

The wire protocol and stable codes remain:

- `acknowledgement_invalid`;
- `replay_denied`;
- `replay_gap`;
- `temporarily_unavailable`;
- `frame_invalid`.

Retryable channel shutdown/failure continues to use WebSocket close code 1013. No new client-visible event fields or acknowledgement fields are added.

## Verification

### Retry and quarantine

- deterministic equal-jitter bounds and positive delays for attempts 1 through 4;
- future `available_at` persists and prevents early reclaim;
- stale/expired/wrong fence cannot reschedule or release;
- shutdown release is immediately eligible and reverses only the reserved attempt;
- fourth genuine failure schedules; fifth quarantines;
- graceful attempt-five shutdown does not quarantine;
- crash/lease expiry recovery preserves the existing poison policy.

### Replay acknowledgement

- replayed pending rows and cursor settle in one transaction;
- injected failure after settlement or cursor write rolls back both;
- event proofs are contiguous, socket-local, and cannot be forged by the client;
- a replay row leased between send and ACK rejects without exact fence;
- claimed delivery requires exact owner/token/attempt/live lease;
- concurrent ACKs cannot leap or regress;
- globally delivered rows remain replayable to another authorized server cursor.

### Lifecycle

- supervisor awaits session release before pool closure;
- dispatcher abort-before-send releases immediately without counting a failure;
- peer disconnect schedules retry;
- cleanup is idempotent and remains serialized with session operations;
- bounded queue, slow consumer, snapshot recovery, poison quarantine, and one-cycle-at-a-time behavior remain green.

### Metrics

- only the three `outboxScope` values are accepted;
- depth and age are gauges;
- future retries, inactive/expired bindings, quarantine, and snapshot blockers are classified correctly;
- statistics failure is non-gating;
- dispatch performs no statistics query.

### Regression gates

Task 14 must keep event lease, delivery, replay, reconnect, backpressure, snapshot recovery, poison recovery, graceful shutdown, WebSocket route, outbox atomicity, telemetry wiring, economy, inventory, world-cell, and full backend gates green under Node 22.23.2 and pnpm 11.9.0.

## Rollout boundary

Task 14 ships internal delivery reliability changes, tests, and documentation only. It does not deploy, enable production traffic, expose new public routes, change client protocol versions, or contact secrets/production systems.
