# SkyMP Backend Authority Bridge Design

**Status:** Approved design
**Date:** 2026-08-03
**Project:** Kingdoms of Veloria

## 1. Purpose and scope

The SkyMP Backend Authority Bridge is the security and consistency boundary between the multiplayer game runtime and the durable Kingdoms of Veloria services. It must be proven before settlements, banking, trade, property, cargo, governance, AI orders, or other living-world systems use it.

SkyMP remains responsible for real-time multiplayer concerns such as connections, player presence, transforms, combat, proximity, and live world entities. The Node 22, Fastify 5, TypeBox, direct `mysql2`, MariaDB/MySQL, and Redis backend remains authoritative for identity bindings and durable gameplay state.

This design covers:

- launcher-issued game tickets and atomic SkyMP admission;
- authenticated SkyMP-to-Fastify commands;
- action-intent and idempotency contracts;
- transactional durable mutations, audit records, and outbox events;
- ordered WebSocket delivery, acknowledgements, replay, and snapshots;
- replay protection, rate limits, observability, fault recovery, and rollout gates.

It does not define movement or combat networking, settlement gameplay, economic rules, AI behavior, or client UI. Those are separate specifications that depend on this bridge.

## 2. Authority and trust boundaries

### 2.1 Untrusted game client

The game client captures input and renders confirmed state. It must not:

- authorize an account or character;
- calculate authoritative prices, balances, rewards, taxes, or permissions;
- create trusted idempotency keys;
- directly mutate durable inventory, currency, property, cargo, or governance state;
- receive backend service credentials or raw game-ticket hashes.

For durable actions, the client submits only untrusted intent and waits for an authoritative outcome. It does not apply speculative economic or ownership mutations that would later require rollback.

### 2.2 Trusted SkyMP server adapter

The SkyMP server adapter owns live connection state, character presence, movement and combat authority, proximity checks, world-instance context, and SkyMP actor or entity references. It:

- binds an admitted backend character to a live SkyMP connection;
- generates trusted idempotency and correlation identifiers;
- converts client input into versioned action intents;
- authenticates every internal command to Fastify;
- validates and applies ordered authoritative events through idempotent handlers;
- never independently invents durable economic outcomes.

### 2.3 Hardened Fastify backend

The Fastify backend owns accounts, v1 playable-character identities, admission tickets, durable connection bindings, currency, persistent inventory, permissions, ownership, audit history, idempotency outcomes, and authoritative gameplay results. In v1, one account is one playable character and the account's `BINARY(16)` ID is the bridge character identity. Redis accelerates replay filtering, rate limiting, leases, and short-lived coordination, but MySQL remains the durable source of truth.

## 3. Components

The bridge comprises:

- a game-ticket issuer and atomic ticket consumer;
- a SkyMP server registry and credential-rotation service;
- an HMAC request verifier and replay guard;
- an action-intent gateway with TypeBox schemas;
- durable idempotency and transactional mutation services;
- a sanitized gameplay and security audit writer;
- a transactional outbox and ordered event streams;
- a server-authenticated WebSocket dispatcher;
- acknowledgement, replay, snapshot, and reconciliation services;
- rate limiting, metrics, alerting, and operator recovery tooling.

## 4. Admission handshake

1. The launcher authenticates the player through the unified account API and selects an eligible character.
2. The backend generates a cryptographically random opaque ticket with at least 256 bits of entropy.
3. Only a cryptographic hash of the ticket is stored with its account, character, purpose, issuance time, 60-second expiry, unused state, and optional target environment.
4. The launcher passes the opaque ticket to the game connection flow without logging or persisting it as a normal credential.
5. The SkyMP server submits the ticket through an authenticated internal HTTPS request.
6. Fastify locks the ticket record, verifies its purpose, expiry, unused state, environment, and character eligibility, then atomically marks it consumed by the requesting SkyMP server.
7. Fastify returns a short-lived server-side connection binding containing opaque binding identifiers and safe character metadata. It never returns account credentials or the ticket hash.
8. SkyMP binds the connection and actor to that backend binding. A ticket cannot admit a second connection, even under concurrent consumption attempts.

Tickets are opaque and single-use. JWT admission tickets are not used.

## 5. Server-to-server authentication

Each SkyMP server has a unique `server_id` and independently rotatable secret. Secrets exist only in the backend secret manager and the SkyMP host configuration. They are never stored as plaintext in application tables, repositories, logs, launchers, or clients.

Every internal HTTPS request includes:

- server ID;
- key version;
- request timestamp;
- cryptographically random nonce;
- server-generated idempotency key for state-changing commands;
- SHA-256 digest of the exact raw body;
- HMAC signature.

The signature covers a canonical representation of:

1. HTTP method;
2. normalized path and query;
3. body digest;
4. timestamp;
5. nonce;
6. server ID;
7. key version.

Fastify authenticates the raw request bytes before trusting parsed action data. Verification requires TLS certificate and hostname validation, a narrow clock-skew window, a known enabled server, an accepted key version, a previously unused nonce, and a constant-time signature comparison.

Nonce digests are filtered through Redis during their short validity window. Security-sensitive admissions and mutations also receive durable replay protection through their transactional records. Requests fail closed for unknown servers, versions, actions, schemas, identities, or state transitions.

Key rotation permits a short overlap where current and next key versions verify. New traffic is signed only by the current configured signing version. Rotation, revocation, and emergency server disablement are audited.

Network policy restricts server identities by environment and expected private network ranges where available. Payload size, connection count, and per-action limits are enforced before expensive processing.

## 6. Action-intent contract

Every state-changing action envelope contains:

- contract version and action schema version;
- authenticated SkyMP server identity;
- connection binding ID;
- SkyMP-server-generated idempotency key;
- correlation ID;
- action type;
- target entity references;
- untrusted player intent;
- trusted SkyMP observations required by the action, such as proximity and world instance.

Clients do not supply authoritative account IDs, character IDs, prices, balances, permissions, computed rewards, shipping costs, tax totals, or ownership decisions. Fastify derives identity from the authenticated connection binding and derives all authoritative values from server-owned rules and state.

UUIDv7 identifiers are generated by trusted services for ordered operational identifiers and stored as `BINARY(16)` throughout both the account and bridge schemas. UUID conversion occurs only at validated protocol boundaries; non-UUID SkyMP actor/entity references remain separately bounded strings. Currency uses signed `BIGINT` minor units in MySQL and JavaScript `bigint` in Node. Financial values never use SQL floating-point types or JavaScript `Number`.

## 7. Durable state model

The bridge requires the following logical records; exact migration naming may be refined by the implementation plan without changing their invariants.

### `game_session_tickets`

Stores ticket hash, account, character, purpose, environment, issuance and expiry times, consumption time, and consuming server. The ticket hash is unique and the consumption transition is atomic.

### `skymp_servers`

Stores server identity, environment, operational status, allowed capabilities, active key metadata, and rotation metadata. Secret material is external.

### `game_connections`

Stores the v1 account/character-to-server binding using the account's `BINARY(16)` ID, safe SkyMP actor reference, connection lifecycle state, creation time, expiry or closure time, and version.

### `action_requests`

Stores server-scoped idempotency key, request digest, character, action type and version, processing state, stable response code, replayable response payload, correlation ID, and timestamps. A unique constraint on `(server_id, idempotency_key)` provides durable duplicate prevention.

### `character_event_streams`

Stores the next sequence and durable consumer acknowledgement cursor for each character or other ordered aggregate stream.

### `outbox_events`

Stores event ID, stream, sequence, schema version, event type, payload, payload digest, creation time, delivery lease, retry state, and quarantine state. Stream sequence is unique and monotonic.

### `security_nonces`

Stores server-scoped nonce digests and expiry when durable retention is required. Expired records may be pruned under a defined policy.

### `gameplay_audit`

Stores actor, authenticated server, action, affected aggregate identifiers, sanitized before and after versions, outcome, correlation ID, and timestamp. It excludes secrets, opaque tickets, credentials, raw personal information, and unnecessarily detailed inventory payloads.

## 8. Two-layer idempotency

Redis is the fast path for short-lived duplicate filtering and rate limiting. Redis loss may reduce that efficiency, but it cannot permit a duplicated durable mutation.

MySQL is authoritative. The server-scoped idempotency record is created or locked within the same ACID transaction as the associated mutation, ledger entries, audit record, stable response, and outbox event. The request digest binds the key to the original canonical request.

- A retry with the same key and digest returns the stored outcome without executing again.
- Reuse of the key with a different digest is rejected and audited.
- Concurrent first attempts serialize on the unique constraint and row locks.
- Failed transactions do not leave a successful idempotency outcome.

Gameplay aggregates use version columns and guarded updates. Financial and inventory services acquire locks in a documented consistent order, validate conservation and non-negative invariants, write balanced entries where applicable, and commit all effects atomically.

## 9. Transactional outbox and authoritative events

Durable state mutation, audit record, idempotent outcome, and outbound event are committed in the same MySQL transaction. The bridge never relies on an in-memory queue to preserve authoritative events.

Each event contains:

- event ID;
- stream or aggregate ID;
- monotonic sequence number;
- event and schema version;
- creation time;
- payload and payload digest;
- event MAC metadata.

HTTPS carries synchronous commands. A persistent server-authenticated WebSocket carries ordered authoritative events. The WebSocket receives a short-lived channel credential bound to its `server_id`. TLS protects transport, and an event MAC permits SkyMP to reject fabricated or modified events.

Movement and combat packets remain SkyMP responsibilities and do not travel through this bridge.

## 10. Delivery, acknowledgement, and replay

1. An outbox dispatcher claims committed events using bounded database leases.
2. Events are sent in stream-sequence order.
3. SkyMP validates the channel, event MAC, schema, stream, and expected sequence.
4. SkyMP applies the event through an idempotent handler.
5. SkyMP acknowledges the applied sequence.
6. Fastify durably advances that consumer's acknowledgement cursor.

Delivery is at least once. SkyMP obtains effectively once-only application through event IDs, monotonic sequences, and idempotent handlers.

- Duplicate or older events are acknowledged without reapplication.
- A sequence gap pauses the affected stream and requests replay from the expected sequence.
- Reconnection resumes from the last durable acknowledgement.
- When retention cannot fill a gap, Fastify returns a versioned authoritative snapshot followed by events created after its snapshot boundary.
- SkyMP never guesses missing currency, inventory, ownership, or permission state.
- Slow consumers encounter bounded backpressure, are disconnected, and recover by replay instead of consuming unbounded server memory.
- A poison event is quarantined after bounded retries and raises an operator alert. Later events for the affected aggregate remain blocked until explicit recovery.

Retries use capped exponential backoff with jitter. Leases expire and are safely reclaimable after a dispatcher crash.

## 11. Errors and reconciliation

Public outcomes use stable, machine-readable codes such as:

- `permission_denied`;
- `invalid_action`;
- `stale_state`;
- `insufficient_funds`;
- `out_of_range`;
- `conflict`;
- `rate_limited`;
- `temporarily_unavailable`.

Internal failures return a correlation ID without database, stack, credential, ticket, or cryptographic details. Logs retain only safe diagnostic metadata.

Durable client-visible state changes are applied only after approval. If SkyMP's rendered state is stale, it reconciles from authoritative events or a snapshot rather than issuing a compensating client rollback.

## 12. Failure and shutdown behavior

- Redis failure degrades fast duplicate filtering, rate limiting, and coordination. Durable MySQL idempotency and invariants continue to protect mutations. Operations that require a security guarantee unavailable without Redis fail closed.
- MySQL unavailability fails durable mutations closed. SkyMP does not queue offline economic writes for later blind replay.
- WebSocket loss does not lose events; the outbox and acknowledgement cursor permit replay.
- Graceful shutdown stops admission and new mutations, allows bounded active transactions to finish, preserves unsent events, closes WebSockets, and releases leases.
- Crash recovery reclaims expired leases and resumes from durable state.
- Unknown schema versions and unsupported protocol capabilities are rejected before mutation.

## 13. Testing requirements

Required verification includes:

- contract tests for every action and event schema version;
- HMAC canonicalization and constant-time verification tests;
- altered-body, expired-timestamp, reused-nonce, wrong-key, and rotation-boundary tests;
- concurrent ticket-consumption tests proving exactly one admission;
- idempotency tests for retries, conflicts, Redis loss, backend restarts, and concurrent duplicates;
- transaction tests proving mutation, audit, idempotency, and outbox atomicity;
- event tests for duplicates, gaps, acknowledgement loss, reconnect replay, snapshots, poison events, and slow consumers;
- property-based currency and inventory conservation tests;
- failure injection for MySQL loss, Redis loss, SkyMP crashes, dispatcher crashes, and network partitions;
- realistic bridge action load tests, excluding high-frequency movement and combat;
- end-to-end tests using disposable Node 22, MariaDB, Redis, Fastify, and SkyMP adapter services.

The production code must retain the approved backend stack: Node 22, Fastify 5, pnpm 11.9, TypeBox, direct `mysql2`, `tsc`, and the existing flat `backend/` structure. It must not introduce `@fastify/mysql`.

## 14. Observability

Structured logs use correlation IDs and safe identifiers. They never include opaque tickets, ticket hashes, HMAC secrets, channel credentials, full signed headers, database URLs, session credentials, or raw personal information.

Metrics cover:

- ticket issuance, expiry, consumption, and rejection reasons;
- signature and replay rejection reasons;
- action latency and transaction conflicts;
- duplicate suppression and idempotency conflicts;
- rate-limit activity;
- outbox depth, age, delivery lag, and retry counts;
- replay and snapshot volume;
- WebSocket connection health and backpressure disconnects;
- poisoned streams and manual recovery;
- Redis and MySQL availability.

Alerts must identify operational impact without exposing sensitive payloads.

## 15. Rollout gates

Deployment proceeds through these gates:

1. Disposable integration environment with synthetic identities and destructive fault testing.
2. One private SkyMP test server with economy and ownership mutations disabled.
3. Limited player test with observation-only authoritative events.
4. Small economy-enabled cohort with strict monitoring and bounded asset limits.
5. Production activation only after successful backup restoration, key rotation, server revocation, rollback, reconnect replay, snapshot recovery, and zero-duplication fault rehearsals.

Schema and protocol evolution is additive within supported versions. Unsupported versions fail before mutation. Removal or reinterpretation of fields requires a new version and a controlled migration window.

The unified account API's production database preflight remains a separate VPS-only gate. This bridge may not contact or mutate production databases during local development or disposable integration testing.

## 16. Deferred systems

The following require separate approved specifications after this bridge is implemented and verified:

- authoritative inventory and item catalog;
- settlements, claims, housing, and construction;
- worker tasks and AI NPC commands;
- banking, ledgers, taxes, wages, and bankruptcy;
- cargo, carriage transit, markets, and smuggling;
- mayor and Jarl governance;
- seasons, crises, and macro-simulation orchestration;
- cross-node sharding and message-broker adoption.

These systems must use the bridge contracts and cannot bypass its identity, idempotency, transaction, audit, or event-delivery guarantees.
