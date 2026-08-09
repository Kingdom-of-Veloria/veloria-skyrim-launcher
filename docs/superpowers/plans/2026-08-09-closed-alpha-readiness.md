# Closed-Alpha Readiness Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Apply strict test-driven development and verification-before-completion.

**Goal:** Produce a deploy-disabled, read-only closed-alpha readiness gate and disposable end-to-end proof for the completed authority bridge.

**Architecture:** Reuse the existing MariaDB repositories, account/ticket admission, action services, reference adapter, snapshots, and authenticated WebSocket path. Add a bounded read-only evaluator, generic dependency-aware readiness, contract-tested manual runbook, and API-origin alignment. Do not add a migration or gameplay domain.

**Toolchain:** Node 22.23.2, pnpm 11.9.0, TypeScript, Fastify 5, direct `mysql2/promise`, MariaDB/InnoDB, ioredis, Vitest.

## Global constraints

- Do not add migration 025 or modify migrations 001-024.
- Do not access production, secrets, DNS, hosting, or release signing.
- Do not provision or mutate canary accounts, wallets, inventories, memberships, capabilities, or server status.
- Do not add movement/combat authority, a broker, Redis Streams, or a new gameplay API.
- Preserve all existing action, HMAC, idempotency, outbox, snapshot, and WebSocket contracts.
- Use stable closed result codes and redact all reports/logs.
- Commit once after all gates and the single final review.

## Task 1: Freeze the gate and report contracts

**Create:**
- `backend/src/bridge/rollout/closed-alpha-gate.ts`
- `backend/tests/bridge/closed-alpha-gate.test.ts`

- [ ] Write RED tests for exact capability allow-list, bounded cohort values, deterministic result ordering, stable result codes, canonical redacted report, and aggregate pass/fail.
- [ ] Implement strict TypeBox schemas/types and pure result aggregation.
- [ ] Reject unknown/duplicate capabilities, unsafe detail fields, unbounded strings, and invalid decimal values.
- [ ] Run the focused contract test GREEN.

## Task 2: Implement the read-only MariaDB preflight evaluator

**Create:**
- `backend/src/bridge/rollout/mysql-closed-alpha-preflight.ts`
- `backend/tests/integration/bridge/closed-alpha-preflight.test.ts`

- [ ] Write RED fixture tests for migrations through 024, disabled canary identity, exact capabilities, cohort bounds, aggregate presence, zone membership, binding conflicts, snapshot caps, quarantine/unfinished work, outbox limits, and conservation.
- [ ] Add explicit failure tests for every check and prove the evaluator performs no writes.
- [ ] Implement bounded parameterized reads using existing UUID/BIGINT decoders and MariaDB time.
- [ ] Keep monetary/quantity values as canonical decimal strings; never convert them to JavaScript `Number`.
- [ ] Run the focused MariaDB suite GREEN.

## Task 3: Add the operator CLI

**Create:**
- `backend/scripts/run-closed-alpha-preflight.mjs`
- `backend/tests/bridge/closed-alpha-preflight-cli.test.ts`

**Modify:**
- `backend/package.json`

- [ ] Write RED tests for success/failure exit codes, canonical JSON output, configuration rejection, and secret/identity redaction.
- [ ] Implement a thin CLI over compiled evaluator/factory code; no duplicated SQL or decision logic.
- [ ] Add a package script that does not embed credentials.
- [ ] Prove database/Redis connection errors yield one sanitized failure report.

## Task 4: Add dependency-aware readiness

**Create:**
- `backend/src/bridge/operations/bridge-readiness.ts`
- `backend/tests/bridge/bridge-readiness.test.ts`

**Modify:**
- `backend/src/routes/health.ts`
- `backend/src/app.ts`
- `backend/tests/server-bootstrap.test.ts`

- [ ] Write RED tests for healthy dependencies, MySQL failure, Redis failure when configured, bounded timeout, stale worker sample, failed worker, shutdown, concurrent probes, and generic non-disclosing responses.
- [ ] Implement fresh bounded probes and a coalesced short-lived readiness sample without making metrics authoritative.
- [ ] Keep `/healthz` unchanged as liveness and add `/readyz` as readiness.
- [ ] Run route/bootstrap/build tests GREEN.

## Task 5: Prove the disposable vertical slice

**Create:**
- `backend/tests/integration/bridge/closed-alpha-vertical-slice.test.ts`

- [ ] Compose existing ticket issuance/consumption, admission, binding, reference adapter, economy transfer, inventory drop/claim, world-cell lease/mutation, WebSocket delivery/ACK, reconnect replay, and snapshot recovery.
- [ ] Use real MariaDB transactions and the real authenticated WebSocket route; Redis may be unavailable where the approved fallback permits it.
- [ ] Prove all durable mutations, events, cursors, snapshots, balances, quantities, and world object versions reconcile exactly.
- [ ] Prove duplicate/replayed intents and reconnects do not duplicate state.
- [ ] Prove no speculative client mutation callback occurs before authoritative acceptance/event delivery.

## Task 6: Align the launcher API origin

**Inspect and modify only as needed:**
- launcher authentication source
- launcher contract tests/fixtures
- unsigned sample release definition and related documentation

- [ ] Write RED contract tests proving auth requests use `https://api.kingdomsofveloria.com`.
- [ ] Update code and unsigned fixtures only; do not rewrite signed manifests or signatures.
- [ ] Run Rust/launcher framing and contract checks GREEN.

## Task 7: Add the closed-alpha rollout and rollback runbook

**Create:**
- `backend/docs/closed-alpha-rollout.md`
- `backend/tests/bridge/closed-alpha-runbook.test.ts`

- [ ] Write RED contract tests requiring restore rehearsal, disabled canary, manual enable approval, cohort bound, observation window, stop conditions, rollback commands, reconciliation, evidence capture, and secret-handling rules.
- [ ] Write the human-operated runbook with copy/paste-safe placeholders and no real secrets or production values.
- [ ] Explicitly state that passing preflight is not deployment approval and the reference adapter is not a complete SkyMP plugin.

## Task 8: Verification and single final review

- [ ] Run all Task 15 focused tests under exact Node 22.23.2/pnpm 11.9.0.
- [ ] Run shared account/admission/action/economy/inventory/world-cell/outbox/snapshot/WebSocket regression tests.
- [ ] Run the strict full backend suite and TypeScript build.
- [ ] Run launcher/Rust checks affected by origin alignment.
- [ ] Run `git diff --check`, inspect scope and secret scan, and update the ignored SDD report.
- [ ] Create one commit: `feat: add closed-alpha readiness gate`.
- [ ] Request one independent final review. If blockers exist, apply one consolidated RED-GREEN fix wave and one scoped re-check only.
- [ ] Push the branch and open a stacked draft pull request against Task 14.

## Required final evidence

- exact commit SHA and clean status;
- focused/shared/full/build/launcher test counts;
- independent SHIP verdict;
- proof that no migration 025, production access, secret change, deployment, or cohort activation occurred;
- concise list of remaining real-world prerequisites before closed alpha.
