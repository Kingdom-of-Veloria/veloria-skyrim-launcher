# Closed-Alpha Readiness Gate Design

**Status:** Approved for Task 15 implementation

## Purpose

Task 15 turns the completed authority bridge into a deploy-disabled, evidence-producing closed-alpha candidate. It does not add gameplay. It proves that the existing account admission, authoritative actions, economy, inventory/world drops, world-cell commands, snapshots, transactional outbox, and authenticated WebSocket delivery compose safely in one disposable vertical slice.

The gate is advisory and fail-closed. It never provisions players, changes balances, enables a cohort, deploys infrastructure, contacts production, or promotes a release. A human operator must review its redacted report and explicitly approve every rollout step.

## Non-goals

Task 15 does not:

- add migration 025 or modify migrations 001-024;
- add gameplay domains, movement, combat, spatial validation, AI, Redis Streams, or a broker;
- turn Redis into durable authority;
- create production accounts, wallets, inventory, world cells, tickets, secrets, or signing keys;
- run against production, alter DNS, deploy containers, or enable a live cohort;
- claim that the reference adapter is a complete SkyMP SDK plugin;
- automatically repair failed preflight checks.

## Deliverables

### 1. Disposable vertical-slice proof

A MariaDB-backed integration test composes the existing services and real authenticated WebSocket channel in this order:

1. launcher/game ticket creation and atomic SkyMP admission;
2. retained authoritative binding and reference adapter session;
3. accepted `economy.transfer.v1` mutation;
4. accepted inventory drop and world-drop claim;
5. world-cell lease acquisition and object-state mutation;
6. signed, monotonic outbox delivery over the real WebSocket route;
7. acknowledgement, reconnect/replay, and authoritative snapshot recovery.

The test uses disposable fixtures only. Clients make no speculative economic or inventory mutation.

### 2. Read-only closed-alpha preflight

`run-closed-alpha-preflight.mjs` invokes a typed evaluator and prints one canonical, redacted JSON report. It exits `0` only when every mandatory check passes, otherwise non-zero. It accepts configuration through existing validated environment loading and never prints credentials, tokens, nonces, HMAC material, raw account identifiers, or connection strings.

The evaluator checks:

- the immutable migration ledger is exactly contiguous through `024`;
- production-like configuration requires TLS origins and `rediss:` when Redis is configured;
- the named canary server is disabled until manual approval, exists, and has only the closed capability allow-list;
- the configured cohort bound is positive and at or below the closed-alpha maximum;
- canary accounts are externally provisioned and have no missing wallet or inventory aggregates;
- the canary server has its required world-zone membership;
- no conflicting live character bindings exist;
- snapshots fit the approved byte cap;
- there are zero quarantined outbox events, unfinished durable actions/commands, or corrupt durable outcomes;
- outbox depth and age remain within configured closed-alpha limits;
- economy ledger and inventory/world-drop conservation checks reconcile.

Checks return stable codes, `pass|fail`, and sanitized detail. The evaluator performs only consistent reads and holds no long transaction across the report.

### 3. Dependency-aware readiness

`GET /readyz` is separate from liveness. It returns a generic `200 {"status":"ready"}` only when:

- shutdown has not begun;
- MariaDB answers a fresh bounded probe;
- Redis answers a fresh bounded probe when configured;
- the bridge health sample is fresh and workers are not failed.

It otherwise returns generic `503 {"status":"unavailable"}`. It does not expose dependency names, topology, identities, backlog values, or error strings. `GET /healthz` remains process liveness.

### 4. Closed-alpha runbook

The runbook defines manual, reversible stages:

1. restore rehearsal in an isolated database;
2. migration and preflight evidence capture;
3. one disabled canary SkyMP server;
4. operator-enabled staff-only cohort;
5. bounded observation window;
6. explicit rollback triggers and rollback procedure;
7. post-rollback reconciliation and incident evidence.

Automated tests verify that the runbook contains all approval gates, rollback triggers, commands, and evidence requirements. No step is executed automatically.

### 5. Launcher origin alignment

The launcher and release contract must use the approved API origin `https://api.kingdomsofveloria.com` for authentication. Tests and unsigned sample configuration may be updated. Signed manifests or signatures are not rewritten by Task 15; release signing stays an external controlled process.

## Capability and cohort contract

The exact closed-alpha capability set is:

```
admission
actions
economy.transfer
events
inventory.mutate
world-drop.claim
world-cells.lease
world-cells.mutate
```

Unknown, duplicated, wildcard, movement, combat, administrative, or capability-mutation entries fail closed. Canary identity and cohort membership are provisioned outside the preflight process.

## Safety invariants

- MariaDB remains the durable source of truth.
- All preflight queries are read-only and parameterized.
- Reports are deterministic, bounded, redacted, and schema-validated.
- Readiness failure never degrades into liveness failure or leaks internals.
- No automatic rollout, repair, provisioning, seeding, or rollback is permitted.
- The test vertical slice cannot contact production.
- Existing HMAC, ticket, idempotency, outbox, snapshot, and authority boundaries remain unchanged.

## Acceptance criteria

- The disposable end-to-end vertical slice passes against MariaDB and the real WebSocket route.
- Preflight contract, redaction, pass/fail, and failure-injection tests pass.
- `/readyz` dependency, timeout, shutdown, and non-disclosure tests pass.
- The runbook contract test passes.
- Launcher API-origin contract tests pass without changing signed release artifacts.
- Task-specific, shared regression, full backend, and build gates pass under Node 22.23.2 and pnpm 11.9.0.
- One independent final review returns SHIP after at most one consolidated fix wave.
