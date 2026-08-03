# SkyMP Backend Authority Bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a production-gated bridge that atomically admits authenticated characters to SkyMP, accepts authenticated and idempotent action intents, and delivers ordered authoritative events without duplication or state loss.

**Architecture:** SkyMP remains authoritative for live connections, movement, combat, proximity, and world entities. The existing Fastify service remains authoritative for identity and durable state, using direct `mysql2` transactions, Redis only as an acceleration layer, and a MySQL transactional outbox for ordered WebSocket delivery and recovery.

**Tech Stack:** Node.js 22, TypeScript, Fastify 5, TypeBox, direct `mysql2`, MariaDB 11.4 integration tests, Redis 7 integration tests, `@fastify/websocket`, `ioredis`, Vitest, Testcontainers/Docker, `tsc`, and pnpm 11.9.

## Global Constraints

- Preserve Node 22, Fastify 5, pnpm 11.9, TypeBox, direct `mysql2`, `tsc`, and the existing flat `backend/` structure.
- Do not add `@fastify/mysql`, JWT admission tickets, floating-point currency, unmanaged overlapping timers, or a message broker.
- SkyMP owns movement, combat, proximity, live entities, and connection state; Fastify owns identity bindings and every durable outcome.
- Treat the game client as untrusted. Derive account and character identity from the authenticated connection binding, never from action payload fields.
- Use opaque random game tickets with at least 256 bits of entropy, store only their hashes, expire them within 60 seconds, and consume them exactly once.
- Generate idempotency keys and correlation IDs only in the trusted SkyMP adapter.
- Redis may accelerate replay filtering, rate limiting, and leases, but MySQL remains authoritative for tickets, idempotency outcomes, mutations, audits, acknowledgement cursors, and outbox events.
- Commit the mutation, durable idempotency outcome, sanitized audit row, and outbox event in one ACID transaction.
- Deliver events at least once with monotonic stream sequences; SkyMP applies them idempotently and never guesses missing durable state.
- Require TLS certificate and hostname verification for every production service connection. Never use `ws://` or plaintext internal HTTP outside disposable tests.
- Never log or commit tickets, ticket hashes, HMAC secrets, channel credentials, full signed headers, database URLs, Redis URLs, personal data, or raw state payloads.
- Local and CI execution may use only disposable synthetic accounts, MariaDB, Redis, Fastify, and reference-adapter services. Do not contact IONOS or production.
- The unified account API Tasks 1-8, including its one-time game-ticket service and migrations, must be complete before Task 4 begins.
- Every task ends with its focused tests, `pnpm.cmd build`, `git diff --check`, a fresh review gate, and an intentional commit.

## File and Module Map

- `backend/src/db/`: direct `mysql2` pool, transaction helper, migrations, and bridge repositories.
- `backend/src/redis/`: narrow Redis interfaces and `ioredis` implementation; business services depend on interfaces, not a global client.
- `backend/src/bridge/protocol/`: canonical request, HMAC, action, response, and event contracts.
- `backend/src/bridge/security/`: SkyMP server lookup, request authentication, nonce protection, and channel credentials.
- `backend/src/bridge/admission/`: atomic game-ticket consumption and live connection bindings.
- `backend/src/bridge/actions/`: TypeBox action gateway and durable idempotency orchestration.
- `backend/src/bridge/events/`: transactional outbox, event MACs, leases, WebSocket channels, acknowledgement, replay, snapshots, and quarantine.
- `backend/src/bridge/audit/`: allow-listed gameplay and bridge security audit records.
- `backend/src/routes/internal/`: private SkyMP HTTPS command endpoints.
- `backend/src/routes/bridge-websocket.ts`: server-authenticated event channel.
- `backend/src/workers/`: non-overlapping outbox dispatcher and pruning workers with explicit lifecycle control.
- `backend/src/reference-skymp-adapter/`: transport-neutral reference adapter used by tests and later wrapped by the actual SkyMP SDK integration.
- `backend/tests/bridge/`: focused unit and Fastify injection tests.
- `backend/tests/integration/bridge/`: disposable MariaDB/Redis concurrency, replay, recovery, and fault tests.

---

### Task 1: Establish Bridge Dependencies, Configuration, and Runtime Boundaries

**Files:**
- Modify: `backend/package.json`
- Modify: `backend/pnpm-lock.yaml`
- Modify: `backend/pnpm-workspace.yaml`
- Modify: `backend/src/config.ts`
- Modify: `backend/src/app.ts`
- Create: `backend/src/bridge/types.ts`
- Create: `backend/src/redis/redis-store.ts`
- Create: `backend/src/redis/ioredis-store.ts`
- Create: `backend/tests/bridge/config.test.ts`
- Create: `backend/tests/bridge/runtime-boundary.test.ts`

**Interfaces:**
- Produces: `BridgeConfig`, `RedisStore`, `buildApp({ mode, dependencies })`, and fail-closed production bridge configuration.
- Consumes: existing `AppConfig`, loopback Fastify binding, and the direct-`mysql2` backend boundary from account API Task 1.

- [ ] **Step 1: Write failing production-configuration tests**

  Test that production requires `REDIS_URL`, `SKYMP_CHANNEL_KEYS_FILE`, `SKYMP_SERVER_KEYS_FILE`, `SKYMP_HMAC_CLOCK_SKEW_SECONDS`, and `SKYMP_NONCE_TTL_SECONDS`; rejects unknown `NODE_ENV`; requires integer windows of 30 and 120 seconds respectively; and never includes secret values or file contents in thrown errors.

  ```ts
  expect(() => loadConfig(productionEnv({ REDIS_URL: "" }))).toThrow("configuration_invalid");
  expect(() => loadConfig(productionEnv({ SKYMP_HMAC_CLOCK_SKEW_SECONDS: "31" }))).toThrow(
    "configuration_invalid",
  );
  expect(() => loadConfig(productionEnv({ SKYMP_NONCE_TTL_SECONDS: "120" }))).not.toThrow();
  ```

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/config.test.ts tests/bridge/runtime-boundary.test.ts`

  Expected: FAIL because bridge configuration and interfaces do not exist.

- [ ] **Step 3: Add exact dependencies and preserve lifecycle policy**

  Run:

  ```powershell
  cd backend
  pnpm.cmd add --save-exact @fastify/websocket ioredis uuid
  pnpm.cmd install --frozen-lockfile
  ```

  Review `pnpm install` output and `pnpm-workspace.yaml`. Do not approve any new lifecycle script unless its package, purpose, and artifact are documented in the task report.

- [ ] **Step 4: Implement narrow runtime interfaces**

  ```ts
  export interface RedisStore {
    setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
    ping(): Promise<boolean>;
    close(): Promise<void>;
  }

  export interface BridgeClock {
    now(): Date;
  }

  export interface BridgeRandom {
    bytes(length: number): Uint8Array;
    uuidV7(): string;
  }
  ```

  `ioredis-store.ts` implements only this interface and redacts connection errors. Test mode receives an in-memory fake through `buildApp`; modules must not import a singleton Redis client.

- [ ] **Step 5: Implement fail-closed configuration**

  Extend `AppConfig` with a `bridge` object. Production accepts exactly 30 seconds of HMAC clock skew, a 120-second nonce TTL, an exact `rediss://` Redis URL, and absolute `SKYMP_SERVER_KEYS_FILE` and `SKYMP_CHANNEL_KEYS_FILE` paths outside the repository. The server-key file maps each enabled `server_id` to current and optional next versioned base64url secrets of at least 32 random bytes. The channel-key file contains current and optional next versioned event-MAC secrets of at least 32 random bytes, supporting overlapping zero-downtime verification while only the current version signs new events. Non-production may use `redis://127.0.0.1` and synthetic fixture key providers only when explicitly configured.

- [ ] **Step 6: Verify boundaries**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/config.test.ts tests/bridge/runtime-boundary.test.ts`

  Run: `cd backend; pnpm.cmd build`

  Run: `git diff --check`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend
  git commit -m "feat: establish SkyMP bridge boundary"
  ```

---

### Task 2: Add the Bridge Schema and Direct-MySQL Repositories

**Files:**
- Create: `backend/src/db/migrations/002_skymp_authority_bridge.sql`
- Create: `backend/src/db/transaction.ts`
- Create: `backend/src/bridge/repositories/servers.ts`
- Create: `backend/src/bridge/repositories/connections.ts`
- Create: `backend/src/bridge/repositories/actions.ts`
- Create: `backend/src/bridge/repositories/events.ts`
- Create: `backend/src/bridge/repositories/nonces.ts`
- Create: `backend/src/bridge/repositories/audit.ts`
- Modify: `backend/tests/integration/bridge/schema.test.ts`
- Create: `backend/tests/bridge/repository-boundary.test.ts`

**Interfaces:**
- Produces: `withTransaction<T>(pool, operation): Promise<T>` and repositories that accept a `PoolConnection` for all mutations.
- Produces tables: `skymp_servers`, `game_connections`, `action_requests`, `character_event_streams`, `outbox_events`, `event_consumer_cursors`, `bridge_channel_credentials`, `bridge_worker_leases`, `bridge_snapshots`, `security_nonces`, and `gameplay_audit`.
- Consumes: account API tables `accounts` and `game_tickets` without redefining them. In v1, `accounts.id` is the one-to-one playable character identity; the empty legacy `characters` table is not used.

- [ ] **Step 1: Write failing schema invariants**

  Assert InnoDB, `utf8mb4`, UTC timestamps, `BINARY(16)` storage for every persistent UUID column, unique `(server_id, idempotency_key)`, unique `(stream_id, sequence_number)`, foreign keys, no secret column, and no `FLOAT` or `DOUBLE` column.

  ```ts
  expect(columnTypes).not.toContain("float");
  expect(columnTypes).not.toContain("double");
  expect(uniqueKeys).toContainEqual(["server_id", "idempotency_key"]);
  expect(uniqueKeys).toContainEqual(["stream_id", "sequence_number"]);
  ```

- [ ] **Step 2: Verify RED against disposable MariaDB 11.4**

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/schema.test.ts`

- [ ] **Step 3: Create the migration**

  Use `BIGINT UNSIGNED` sequences, `BIGINT` minor-unit values where money eventually appears, bounded `VARCHAR` enumerations plus checks rather than MySQL `ENUM`, JSON only for versioned response/event/snapshot payloads, and explicit indexes for expiry, delivery state, stream sequence, and audit correlation. Store only channel-credential hashes. Worker leases have unique worker names, owners, and expiries; snapshots have unique stream/version boundaries and payload digests.

  `skymp_servers` stores only public identity and key-version metadata. It must not contain HMAC key material.

- [ ] **Step 4: Implement transaction and repository boundaries**

  ```ts
  export async function withTransaction<T>(
    pool: Pool,
    operation: (connection: PoolConnection) => Promise<T>,
  ): Promise<T> {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await operation(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
  ```

  Repositories return domain records, not raw `RowDataPacket` objects, and never create their own transaction for a caller-owned mutation.

- [ ] **Step 5: Verify migration and repository rules**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/repository-boundary.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/schema.test.ts`

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 6: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add SkyMP bridge persistence"
  ```

---

### Task 3: Implement Canonical HMAC Authentication and Replay Protection

**Files:**
- Create: `backend/src/bridge/protocol/canonical-request.ts`
- Create: `backend/src/bridge/security/server-keys.ts`
- Create: `backend/src/bridge/security/hmac.ts`
- Create: `backend/src/bridge/security/nonce-guard.ts`
- Create: `backend/src/plugins/raw-body-digest.ts`
- Create: `backend/src/plugins/skymp-auth.ts`
- Create: `backend/tests/bridge/canonical-request.test.ts`
- Create: `backend/tests/bridge/hmac-auth.test.ts`
- Create: `backend/tests/bridge/nonce-guard.test.ts`
- Create: `backend/tests/fixtures/skymp-hmac-v1.json`

**Interfaces:**
- Produces: `canonicalizeRequestV1`, `signRequestV1`, `verifySkyMpRequest`, and `AuthenticatedSkyMpServer` request decoration.
- Consumes: exact raw body bytes, server key provider, clock, Redis fast nonce store, and durable nonce repository for admissions and mutations.

- [ ] **Step 1: Write fixed canonicalization vectors**

  The fixture must contain method, normalized path/query, body bytes, SHA-256 digest, timestamp, nonce, server ID, key version, canonical string, and expected base64url HMAC-SHA-256. Cover empty bodies, UTF-8 JSON, repeated query keys, percent encoding, and reordered JSON bytes producing a different digest.

- [ ] **Step 2: Write failing authentication tests**

  Cover valid current key, valid next key during overlap, wrong key, altered body, altered method/path/query, missing header, unknown server, disabled server, expired/future timestamp, reused nonce, malformed base64url, signature length mismatch, and safe error bodies.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/canonical-request.test.ts tests/bridge/hmac-auth.test.ts tests/bridge/nonce-guard.test.ts`

- [ ] **Step 4: Implement versioned canonicalization**

  ```ts
  export type CanonicalRequestV1 = {
    method: string;
    normalizedTarget: string;
    bodySha256: string;
    timestamp: string;
    nonce: string;
    serverId: string;
    keyVersion: string;
  };

  export function canonicalizeRequestV1(input: CanonicalRequestV1): string {
    return ["KOV-HMAC-V1", input.method, input.normalizedTarget, input.bodySha256,
      input.timestamp, input.nonce, input.serverId, input.keyVersion].join("\n");
  }
  ```

  Specify query normalization in the fixture and implementation: uppercase percent escapes, sort by encoded key then value, retain duplicate keys, exclude fragments, and reject malformed encodings.

- [ ] **Step 5: Implement verification and nonce protection**

  Hash with HMAC-SHA-256 and compare decoded fixed-length bytes using `timingSafeEqual`. Fetch secrets from `ServerKeyProvider`; never from MySQL. Reserve `nonce:<serverId>:<sha256(nonce)>` in Redis for 120 seconds. Admissions and mutations also insert the nonce digest through their MySQL transaction; duplicate insertion fails closed.

- [ ] **Step 6: Verify security contracts**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/canonical-request.test.ts tests/bridge/hmac-auth.test.ts tests/bridge/nonce-guard.test.ts`

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: authenticate SkyMP server requests"
  ```

---

### Task 4: Implement Atomic Ticket Admission and Connection Bindings

**Files:**
- Create: `backend/src/bridge/admission/consume-ticket.ts`
- Create: `backend/src/bridge/admission/connection-binding.ts`
- Create: `backend/src/routes/internal/skymp-admission.ts`
- Create: `backend/tests/bridge/skymp-admission.test.ts`
- Create: `backend/tests/integration/bridge/ticket-concurrency.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /internal/skymp/v1/admissions/consume` and `POST /internal/skymp/v1/connections/:bindingId/close`. The returned v1 `character.id` is the admitted account's `BINARY(16)` identity encoded only at the protocol boundary.
- Produces response: `{ bindingId, character: { id, displayName }, expiresAt, eventStreamId }`.
- Consumes: account API `game_tickets` repository, HMAC authentication, durable nonce, `skymp_servers`, and `game_connections`.

- [ ] **Step 1: Write failing route tests**

  Test exact TypeBox schema, 8 KiB body limit, unknown-field rejection, opaque ticket redaction, wrong audience/environment/server, disabled or unready character, expired/consumed ticket, server capability denial, idempotent close, and `Cache-Control: no-store`.

- [ ] **Step 2: Write concurrent consumption test**

  Create one synthetic ticket, issue 20 simultaneous authenticated consume requests from two enabled synthetic servers, and assert exactly one `200`, nineteen stable `admission_denied` responses, one `consumed_at`, and one active binding.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/skymp-admission.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/ticket-concurrency.test.ts`

- [ ] **Step 4: Implement one transaction for admission**

  Lock the ticket by digest with `SELECT ... FOR UPDATE`, require purpose `skymp_admission`, expiry within 60 seconds, unused state, matching environment, and eligible account/character. Insert the durable nonce, consume the ticket, allocate the character stream if missing, and create the connection binding before commit.

- [ ] **Step 5: Implement closure**

  Derive server ownership from HMAC authentication. Close only that server's binding, advance its version, preserve history, and return the same success outcome for a repeat close.

- [ ] **Step 6: Verify admission**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/skymp-admission.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/ticket-concurrency.test.ts`

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: admit SkyMP characters atomically"
  ```

---

### Task 5: Implement Versioned Action Intents and Durable Idempotency

**Files:**
- Create: `backend/src/bridge/protocol/action-envelope.ts`
- Create: `backend/src/bridge/protocol/action-result.ts`
- Create: `backend/src/bridge/actions/action-registry.ts`
- Create: `backend/src/bridge/actions/execute-action.ts`
- Create: `backend/src/bridge/actions/noop-observation.ts`
- Create: `backend/src/bridge/security/action-rate-limit.ts`
- Create: `backend/src/routes/internal/skymp-actions.ts`
- Create: `backend/tests/bridge/action-contract.test.ts`
- Create: `backend/tests/bridge/idempotency.test.ts`
- Create: `backend/tests/bridge/action-rate-limit.test.ts`
- Create: `backend/tests/integration/bridge/idempotency-concurrency.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /internal/skymp/v1/actions` and `ActionHandler<TIntent, TResult>`.
- Initial action: `bridge.observation.v1`, a non-economic synthetic mutation that advances a test aggregate version and emits an event.
- Consumes: authenticated server, active binding, request digest, Redis fast duplicate filter, MySQL transaction, audit writer, and outbox writer.

- [ ] **Step 1: Write failing contract tests**

  Require `contractVersion`, `actionVersion`, `bindingId`, server-generated UUID idempotency key, UUID correlation ID, action type, target references, trusted observation context, and intent. Reject `accountId`, `characterId`, `price`, `balance`, `reward`, `permissions`, and unknown fields anywhere in the envelope.

- [ ] **Step 2: Write failing idempotency tests**

  Cover first execution, same-key/same-digest retry returning the byte-equivalent stored result, same-key/different-digest rejection, Redis hit, Redis miss, Redis outage, interrupted response after commit, 50 concurrent duplicates, and failed transaction leaving no success result. Add a Redis-backed sliding-window test scoped by authenticated `server_id + character_id + action_type`, including exact limit, expiry, retry-after, server isolation, and fail-closed behavior for high-risk actions when Redis is unavailable.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/action-contract.test.ts tests/bridge/idempotency.test.ts tests/bridge/action-rate-limit.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/idempotency-concurrency.test.ts`

- [ ] **Step 4: Define handler boundary**

  ```ts
  export interface ActionContext {
    serverId: string;
    characterId: string;
    bindingId: string;
    idempotencyKey: string;
    correlationId: string;
    requestDigest: string;
  }

  export interface ActionHandler<TIntent, TResult> {
    readonly type: string;
    readonly version: number;
    execute(connection: PoolConnection, context: ActionContext, intent: TIntent): Promise<TResult>;
  }
  ```

- [ ] **Step 5: Implement two-layer idempotency**

  Redis may return a stored-complete hint, but the service always verifies the authoritative MySQL result before responding. In one transaction, insert or lock `action_requests`, validate the digest, execute the handler once, store the stable result, write audit/outbox records, and commit. Map duplicate-key races into stored-result replay.

  Apply the sliding-window limiter before opening a mutation transaction. Limits come from a server-owned action registry, never the request. Redis outage rejects high-risk mutation classes with `temporarily_unavailable`; the synthetic observation action may proceed under a bounded in-process emergency limit because durable MySQL idempotency still applies.

- [ ] **Step 6: Verify actions and concurrency**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/action-contract.test.ts tests/bridge/idempotency.test.ts tests/bridge/action-rate-limit.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/idempotency-concurrency.test.ts`

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: execute idempotent SkyMP actions"
  ```

---

### Task 6: Implement Sanitized Audit, Stream Sequencing, and Transactional Outbox

**Files:**
- Create: `backend/src/bridge/audit/write-gameplay-audit.ts`
- Create: `backend/src/bridge/events/event-contract.ts`
- Create: `backend/src/bridge/events/event-mac.ts`
- Create: `backend/src/bridge/events/append-event.ts`
- Create: `backend/src/bridge/events/claim-events.ts`
- Create: `backend/tests/bridge/audit-redaction.test.ts`
- Create: `backend/tests/bridge/event-mac.test.ts`
- Create: `backend/tests/integration/bridge/outbox-atomicity.test.ts`

**Interfaces:**
- Produces: `writeGameplayAudit`, `appendEvent`, `claimEvents`, `releaseEventLease`, and signed `AuthoritativeEventV1`.
- Consumes: caller-owned MySQL transaction, stream row lock, channel secret provider, clock, and random UUIDv7 provider.

- [ ] **Step 1: Write failing redaction tests**

  Attempt to pass ticket, password, cookie, authorization, HMAC, database URL, Redis URL, raw headers, personal email, and full inventory fields. Assert the audit API accepts only explicit scalar identifiers, versions, outcome code, and correlation ID.

- [ ] **Step 2: Write failing event and atomicity tests**

  Cover monotonic concurrent sequence allocation, unique stream/sequence, payload digest, event MAC verification, modified payload rejection, current/next channel key overlap, rollback removing mutation/audit/idempotency/outbox together, and commit preserving all four.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/audit-redaction.test.ts tests/bridge/event-mac.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/outbox-atomicity.test.ts`

- [ ] **Step 4: Implement allow-listed audit and event contracts**

  ```ts
  export type GameplayAuditInput = {
    serverId: string;
    characterId: string | null;
    actionType: string;
    aggregateType: string;
    aggregateId: string;
    beforeVersion: bigint | null;
    afterVersion: bigint | null;
    outcomeCode: string;
    correlationId: string;
  };
  ```

  The event MAC covers `KOV-EVENT-V1`, event ID, stream ID, decimal sequence, schema version, event type, ISO creation time, and payload SHA-256 digest.

- [ ] **Step 5: Implement locked sequence allocation and leases**

  Lock the stream row, increment `next_sequence`, insert the event, and return it without committing the caller's transaction. Claims use `FOR UPDATE SKIP LOCKED`, a unique lease owner, and bounded lease expiry. No `setInterval` is introduced.

- [ ] **Step 6: Verify outbox guarantees**

  Run all focused tests from Step 3, then: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add transactional authoritative events"
  ```

---

### Task 7: Implement Authenticated WebSocket Delivery, Acknowledgement, and Replay

**Files:**
- Create: `backend/src/bridge/security/channel-credentials.ts`
- Create: `backend/src/bridge/events/channel-session.ts`
- Create: `backend/src/bridge/events/acknowledge.ts`
- Create: `backend/src/bridge/events/replay.ts`
- Create: `backend/src/routes/internal/skymp-channel.ts`
- Create: `backend/src/routes/bridge-websocket.ts`
- Create: `backend/tests/bridge/channel-auth.test.ts`
- Create: `backend/tests/bridge/event-delivery.test.ts`
- Create: `backend/tests/integration/bridge/reconnect-replay.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: `POST /internal/skymp/v1/channels`, `GET /internal/skymp/v1/events`, and WebSocket `/internal/skymp/v1/events/socket`.
- Channel credential: random, hash-stored, one-use upgrade credential bound to `server_id`, environment, scopes, and 30-second expiry.
- Consumes: outbox claim/release, event MAC, server cursor, and active connection bindings.

- [ ] **Step 1: Write failing channel-auth tests**

  Cover exact server binding, 30-second expiry, hash-only storage, one upgrade, wrong server/environment, disabled server, connection limit, TLS/proxy marker enforcement in production, and no credential in query strings or logs.

- [ ] **Step 2: Write failing delivery and replay tests**

  Cover ordered send, explicit acknowledgement, acknowledgement loss, duplicate resend, older acknowledgement, forward acknowledgement rejection, gap request, disconnect/reconnect, replay from cursor, and two server consumers with independent cursors.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/channel-auth.test.ts tests/bridge/event-delivery.test.ts`

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/reconnect-replay.test.ts`

- [ ] **Step 4: Implement channel issuance and upgrade**

  Authenticate issuance by normal HMAC HTTPS. Return the opaque channel credential only in a `Cache-Control: no-store` JSON response. Upgrade passes it in a single-use `Authorization: BridgeChannel <credential>` header, never a URL. Atomically consume it before accepting the socket.

- [ ] **Step 5: Implement acknowledgements and replay**

  WebSocket frames use TypeBox-validated `event`, `ack`, `replay_request`, `heartbeat`, and `error` envelopes. Persist the greatest contiguous acknowledgement only. Replay queries `sequence_number >= expected` with bounded pages and never skips a missing retained event.

- [ ] **Step 6: Verify delivery**

  Run focused and integration commands from Step 3.

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 7: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: stream authoritative SkyMP events"
  ```

---

### Task 8: Add Snapshots, Poison-Event Quarantine, Backpressure, and Lifecycle Control

**Files:**
- Create: `backend/src/bridge/events/snapshot-provider.ts`
- Create: `backend/src/bridge/events/quarantine.ts`
- Create: `backend/src/workers/outbox-dispatcher.ts`
- Create: `backend/src/workers/worker-supervisor.ts`
- Create: `backend/src/plugins/bridge-lifecycle.ts`
- Create: `backend/tests/bridge/snapshot-recovery.test.ts`
- Create: `backend/tests/bridge/poison-event.test.ts`
- Create: `backend/tests/bridge/backpressure.test.ts`
- Create: `backend/tests/bridge/graceful-shutdown.test.ts`
- Modify: `backend/src/app.ts`
- Modify: `backend/src/server.ts`

**Interfaces:**
- Produces: `SnapshotProvider`, `OutboxDispatcher.start(signal)`, `OutboxDispatcher.drain(deadline)`, and Fastify lifecycle hooks.
- Consumes: replay service, outbox leases, cursor repository, bounded WebSocket queue, and `AbortSignal`.

- [ ] **Step 1: Write failing recovery tests**

  Cover pruned-gap snapshot, snapshot boundary followed by newer events, stale snapshot rejection, five failed deliveries causing quarantine, later aggregate events blocked, explicit operator release, queue byte/message limits, slow-consumer disconnect, and replay recovery.

- [ ] **Step 2: Write failing lifecycle tests**

  Prove only one dispatch cycle runs per worker, a slow cycle cannot overlap, SIGTERM stops admissions and actions, active transactions receive a bounded drain window, leases are released or expire, sockets close with a retryable code, and unsent events remain committed.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/snapshot-recovery.test.ts tests/bridge/poison-event.test.ts tests/bridge/backpressure.test.ts tests/bridge/graceful-shutdown.test.ts`

- [ ] **Step 4: Implement snapshot and quarantine contracts**

  ```ts
  export interface SnapshotEnvelopeV1<T> {
    schemaVersion: 1;
    streamId: string;
    throughSequence: string;
    aggregateVersion: string;
    payload: T;
    payloadSha256: string;
    mac: string;
  }
  ```

  A quarantined stream cannot advance until an audited operator action releases, replaces through a new schema version, or permanently closes it.

- [ ] **Step 5: Implement a serialized worker, not `setInterval`**

  Use an abortable async loop: await one bounded dispatch cycle, await a cancellable delay, and repeat. Acquire a MySQL-backed worker lease before claiming events. Redis may accelerate ownership visibility but cannot override the MySQL lease.

- [ ] **Step 6: Implement graceful shutdown**

  Fastify `onClose` aborts workers, stops new internal mutations with `temporarily_unavailable`, drains for at most 15 seconds, closes sockets, closes Redis, and ends the MySQL pool. A second signal exits without pretending a clean drain.

- [ ] **Step 7: Verify lifecycle behavior**

  Run tests from Step 3.

  Run: `cd backend; pnpm.cmd build`

- [ ] **Step 8: Commit**

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: recover SkyMP event streams safely"
  ```

---

### Task 9: Build the Reference SkyMP Adapter Contract

**Files:**
- Create: `backend/src/reference-skymp-adapter/http-signer.ts`
- Create: `backend/src/reference-skymp-adapter/admission-client.ts`
- Create: `backend/src/reference-skymp-adapter/action-client.ts`
- Create: `backend/src/reference-skymp-adapter/event-client.ts`
- Create: `backend/src/reference-skymp-adapter/event-applier.ts`
- Create: `backend/src/reference-skymp-adapter/index.ts`
- Create: `backend/tests/bridge/reference-adapter.test.ts`
- Create: `backend/tests/integration/bridge/reference-adapter-e2e.test.ts`

**Interfaces:**
- Produces: transport-neutral `SkyMpBridgeClient` for the future actual SkyMP SDK wrapper.
- Consumes: exact HMAC fixture, admission/action/channel endpoints, event MACs, sequences, acknowledgements, replay, and snapshot contracts.

- [ ] **Step 1: Write failing adapter tests**

  Cover random nonce, UUIDv7 idempotency/correlation IDs, signing exact serialized bytes, never accepting client-supplied trusted IDs, ticket consumption, action retry after response loss, event MAC validation, duplicate suppression, gap pause, replay, snapshot application, and connection close.

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/reference-adapter.test.ts`

- [ ] **Step 3: Define adapter API**

  ```ts
  export interface SkyMpBridgeClient {
    admit(ticket: string, actorRef: string): Promise<AdmissionBinding>;
    submit<TIntent, TResult>(bindingId: string, action: ActionIntent<TIntent>): Promise<ActionResult<TResult>>;
    connectEvents(binding: AdmissionBinding, handler: AuthoritativeEventHandler): Promise<EventChannel>;
    close(bindingId: string): Promise<void>;
  }
  ```

  `actorRef` is an opaque bounded SkyMP reference, not an account or character identifier. The reference adapter must not import Skyrim client APIs or mutate a local inventory.

- [ ] **Step 4: Implement exact protocol behavior**

  Reuse canonicalization fixtures from Task 3. Generate new idempotency keys only for new player intents; network retries reuse the original key and exact bytes. Persist the last applied sequence in the adapter's injected durable store before acknowledging.

- [ ] **Step 5: Run end-to-end adapter test**

  Start disposable Fastify, MariaDB, and Redis; admit one synthetic character, submit `bridge.observation.v1`, intentionally drop the synchronous response, retry, receive one logical event, reconnect, and prove no duplicate aggregate mutation.

  Run: `cd backend; pnpm.cmd test:integration -- tests/integration/bridge/reference-adapter-e2e.test.ts`

- [ ] **Step 6: Verify and commit**

  Run: `cd backend; pnpm.cmd build`

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: add SkyMP bridge reference adapter"
  ```

---

### Task 10: Add Metrics, Safe Logging, and Operator Recovery Interfaces

**Files:**
- Create: `backend/src/bridge/observability/metrics.ts`
- Create: `backend/src/bridge/observability/safe-log.ts`
- Create: `backend/src/routes/internal/bridge-operations.ts`
- Create: `backend/tests/bridge/log-redaction.test.ts`
- Create: `backend/tests/bridge/metrics.test.ts`
- Create: `backend/tests/bridge/operator-recovery.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Produces: in-process metric interface, safe structured bridge logger, and private read/repair operations protected by a separate operator capability.
- Consumes: audit, quarantine, server registry, event cursors, and outbox state.

- [ ] **Step 1: Write failing redaction and metrics tests**

  Inject every forbidden field and prove it is dropped, not masked after serialization. Assert bounded-cardinality counters/histograms for admission rejection, HMAC rejection, nonce replay, action latency, idempotency conflict, outbox age/depth, replay, snapshot, slow consumer, quarantine, Redis health, and MySQL health.

- [ ] **Step 2: Write failing operator tests**

  Cover server disablement, key-version metadata rotation, quarantine inspection/release, cursor inspection, and forced channel disconnect. Require separate operator authentication, reason text, correlation ID, two-person production procedure in the runbook, and an immutable audit record.

- [ ] **Step 3: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/log-redaction.test.ts tests/bridge/metrics.test.ts tests/bridge/operator-recovery.test.ts`

- [ ] **Step 4: Implement allow-listed telemetry**

  Metric labels may include action type, stable outcome code, environment, and server status; never account, character, ticket, nonce, idempotency key, event payload, or IP address. Log fields are constructed from explicit safe properties.

- [ ] **Step 5: Implement private operator routes**

  Bind them under `/internal/operations/bridge/v1`, require a capability distinct from SkyMP action credentials, forbid public CORS, require HTTPS proxy attestation in production, and audit every attempt and outcome.

- [ ] **Step 6: Verify and commit**

  Run focused tests, `cd backend; pnpm.cmd build`, and `git diff --check`.

  ```powershell
  git add backend/src backend/tests
  git commit -m "feat: observe and recover SkyMP bridge"
  ```

---

### Task 11: Add Disposable Fault-Injection and Load Verification

**Files:**
- Create: `backend/tests/integration/bridge/fault-injection.test.ts`
- Create: `backend/tests/integration/bridge/conservation.test.ts`
- Create: `backend/tests/integration/bridge/load.test.ts`
- Create: `backend/scripts/run-bridge-preflight.mjs`
- Create: `backend/scripts/run-bridge-load.mjs`
- Modify: `backend/package.json`

**Interfaces:**
- Produces: redacted pass/fail bridge preflight and bounded load report.
- Consumes: official Node 22, disposable MariaDB 11.4, disposable Redis 7, Fastify, and the reference adapter.

- [ ] **Step 1: Write fault matrix as executable tests**

  Test MySQL loss before mutation, during transaction, and after commit; Redis flush and restart; lost HTTPS response; dropped WebSocket; lost acknowledgement; dispatcher termination with an active lease; SkyMP adapter restart; duplicate concurrent actions; slow consumer; and SIGTERM during delivery.

- [ ] **Step 2: Add conservation properties**

  Generate bounded sequences of synthetic debit/credit and inventory-transfer operations using `bigint`. After every committed sequence, assert total currency and item quantity are conserved, no balance violates its domain invariant, and retries change no totals.

- [ ] **Step 3: Add realistic load profile**

  Exercise admissions, observation actions, retries, acknowledgements, reconnects, and replays. Exclude movement and combat. Bound the run to synthetic data and report p50/p95/p99 action latency, rejection rate, duplicate suppression, outbox maximum age, replay count, and zero-duplication assertion.

- [ ] **Step 4: Implement redacted preflight scripts**

  Scripts emit only versions, counts, durations, and pass/fail gates. They reject production hostnames and require an explicit `BRIDGE_TEST_ENVIRONMENT=disposable` guard before starting.

- [ ] **Step 5: Run official Node 22 verification**

  Run:

  ```powershell
  cd backend
  pnpm.cmd test
  pnpm.cmd test:integration -- tests/integration/bridge
  pnpm.cmd build
  pnpm.cmd run bridge:preflight
  pnpm.cmd run bridge:load
  ```

  Repeat the suite inside official `node:22-bookworm-slim` with MariaDB and Redis isolated on a Docker network and no database port published to external interfaces.

- [ ] **Step 6: Commit**

  ```powershell
  git add backend
  git commit -m "test: prove SkyMP bridge fault tolerance"
  ```

---

### Task 12: Write Deployment, Rotation, Recovery, and Rollback Runbooks

**Files:**
- Create: `backend/docs/skymp-bridge-deployment.md`
- Create: `backend/docs/skymp-bridge-key-rotation.md`
- Create: `backend/docs/skymp-bridge-recovery.md`
- Create: `backend/docs/skymp-bridge-rollback.md`
- Create: `backend/docs/skymp-bridge-protocol.md`
- Create: `backend/tests/bridge/runbook-contract.test.ts`
- Modify: `README.md`

**Interfaces:**
- Produces: operator-ready gates and the frozen v1 protocol contract for the actual SkyMP SDK integration task.
- Consumes: all bridge tests, metrics, operator recovery controls, and the account API production gates.

- [ ] **Step 1: Write failing runbook contract test**

  Assert the documents explicitly cover private test server, mutation-disabled phase, observation-only phase, bounded economy cohort, backup restore, production database preflight, HMAC rotation, channel-key rotation, server revocation, Redis loss, MySQL loss, outbox recovery, replay, snapshots, poison events, rollback, alert validation, and prohibition on overwriting newer player records.

- [ ] **Step 2: Verify RED**

  Run: `cd backend; pnpm.cmd test -- tests/bridge/runbook-contract.test.ts`

- [ ] **Step 3: Write the protocol document**

  Include exact headers, canonicalization fixture reference, HTTPS endpoints, TypeBox-derived JSON schemas, stable error codes, event frames, acknowledgement rules, snapshot boundary, size limits, time windows, version negotiation, and additive compatibility policy. Include no live secret or hostname other than approved public API examples.

- [ ] **Step 4: Write deployment and key-rotation procedures**

  Require verified TLS, private routing, least-privilege MySQL grants, `rediss://`, secret-store injection, current/next overlap rehearsal, emergency server disablement, metrics/alerts, and a synthetic end-to-end admission/action/replay check before enabling mutations.

- [ ] **Step 5: Write recovery and rollback procedures**

  Document safe lease reclamation, replay from durable cursor, snapshot recovery, poison quarantine, two-person production repair, application rollback without schema/data destruction, and forward-compatible operation during a mixed-version window.

- [ ] **Step 6: Run the completion gate**

  Run:

  ```powershell
  cd backend
  pnpm.cmd lint
  pnpm.cmd build
  pnpm.cmd test
  pnpm.cmd test:integration
  pnpm.cmd run bridge:preflight
  git diff --check
  ```

  Verify the repository contains no secrets and that no test contacted IONOS or production.

- [ ] **Step 7: Commit**

  ```powershell
  git add backend README.md
  git commit -m "docs: add SkyMP bridge production gates"
  ```

## Completion Gates

The bridge is **integration-ready** only when Tasks 1-12 pass under official Node 22 with disposable MariaDB and Redis, the reference adapter completes admission/action/event/reconnect tests, and fault injection demonstrates no duplicated or lost durable mutation.

The bridge is **ready for a private SkyMP server test** only after the unified account API game-ticket task is complete, the actual SkyMP SDK wrapper has been designed against `backend/docs/skymp-bridge-protocol.md`, and movement/combat remain outside this bridge.

The bridge is **production-ready** only after:

1. the account API's separate VPS-to-IONOS TLS preflight and backup restoration gate pass;
2. production TLS, private routing, Redis TLS, secret injection, least-privilege grants, monitoring, and alerting pass;
3. HMAC and event-key rotation, server revocation, replay, snapshot, poison-event recovery, and rollback are rehearsed;
4. a mutation-disabled private SkyMP test and observation-only player test pass;
5. a bounded economy-enabled cohort demonstrates zero duplication and acceptable outbox lag; and
6. no deferred settlement, banking, cargo, governance, AI, or macro-simulation feature bypasses the bridge contracts.

## Dependent Specifications

After the bridge is integration-ready, write separate designs and plans for:

- the actual SkyMP SDK wrapper and game-side UI integration;
- authoritative inventory and item catalogs;
- settlements, territorial claims, housing, and construction;
- AI NPC orders and worker simulation;
- banking, ledgers, taxes, wages, bankruptcy, and physical currency;
- cargo, carriage transit, markets, ambushes, and smuggling;
- mayor/Jarl governance, seasons, crises, and serialized macro-simulation.
