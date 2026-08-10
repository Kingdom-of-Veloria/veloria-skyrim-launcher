# Kingdoms of Veloria Playable SkyMP Plugin Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the trusted SkyMP server package and minimal SkyrimPlatform client that admit two staff players and apply only backend-confirmed economy, inventory, world-drop, event-recovery, and world-cell state.

**Architecture:** A new isolated `skymp-plugin/` package consumes the existing backend reference adapter through an explicit package export. Framework-specific SkyMP and SkyrimPlatform calls stay behind narrow runtime ports, while all durable state continues through the Fastify authority backend. The plugin never embeds service credentials in client output and never applies speculative durable mutations.

**Tech Stack:** Node.js 22.23.2, pnpm 11.9.0, TypeScript, Vitest, TypeBox, `ws`, SkyMP revision `d85f18d808f877401c4e20484d2c2f6f73cf9caa`, SkyrimPlatform `2.9.0`, Steam Skyrim SE/AE `1.6.1170`, existing Fastify/MySQL authority bridge.

## Global Constraints

- Target Steam Skyrim SE/AE 1.6.1170 only.
- Pin SkyMP to commit `d85f18d808f877401c4e20484d2c2f6f73cf9caa`; changing it requires a fresh SDK probe and compatibility review.
- Use `@skyrim-platform/skyrim-platform` version `2.9.0` for the client compile contract.
- The game client is untrusted and receives no game ticket, backend HMAC key, service credential, raw ticket hash, private API origin, or authoritative identity.
- SkyMP owns movement, combat, actor presence, proximity, world instance, and live entity references.
- Fastify owns admission, currency, persistent inventory, world drops, world cells, audit, idempotency, ordered events, replay, and snapshots.
- All economy and inventory quantities remain canonical decimal strings across JavaScript boundaries.
- Only the trusted SkyMP server generates correlation and idempotency identifiers.
- Do not copy backend action/event schemas into the plugin; import the exported reference adapter and contract types.
- Do not package or redistribute third-party Nexus archives. The launcher may record source metadata and verified hashes only.
- Open Cities, Immersive Citizens, Populated Cities, and Seasons of Skyrim remain disabled in the base profile and are handled by a separate compatibility plan. Open Cities is a required post-core gate before the broader closed beta; the other three still pass independent gates.
- Mantella and the Realm Steward are handled by a separate public-component plan after this core bridge is green.
- Every implementation task uses strict RED -> GREEN TDD and ends with one focused commit.

---

### Task 1: Secure Account-Link Admission Challenge

**Files:**
- Create: `backend/src/db/migrations/025_skymp_admission_challenges.sql`
- Create: `backend/src/bridge/admission/account-link-contract.ts`
- Create: `backend/src/bridge/repositories/admission-challenges.ts`
- Create: `backend/src/bridge/admission/account-link-service.ts`
- Create: `backend/src/routes/internal/skymp-admission-challenges.ts`
- Create: `backend/src/routes/auth/skymp-admission-approval.ts`
- Create: `backend/src/routes/auth/launcher-skymp-admission-approval.ts`
- Create: `backend/tests/bridge/account-link-contract.test.ts`
- Create: `backend/tests/integration/bridge/account-link-admission.test.ts`
- Create: `backend/tests/integration/bridge/account-link-concurrency.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**
- Consumes: existing HMAC server authentication, web-session/CSRF authentication, opaque ticket hashing, ticket consumption, durable game bindings, BINARY(16) UUID helpers, and MariaDB transaction wrappers.
- Produces: `POST /internal/skymp/v1/admission-challenges`, `POST /auth/skymp/admission-challenges/approve`, `POST /auth/launcher/skymp-admission/approve`, and `POST /internal/skymp/v1/admission-challenges/redeem`.

- [x] **Step 1: Write failing strict-contract tests**

```ts
it("projects only public challenge material to the game", () => {
  const result = toPublicAdmissionPrompt(decodeChallengeCreatedResponse({
    schemaVersion: 1,
    challengeId: "01900000-0000-7000-8000-000000000001",
    deviceCode: "tIO8h_q7L6B1J2m3J_cM4k5Nd6e7P8Qr9sT0uV1wX2Y",
    userCode: "KOV7-M2PX",
    verificationUri: "https://account.kingdomsofveloria.com/link-game",
    expiresAt: "2026-08-09T18:01:00.000Z"
  }));
  expect(Object.keys(result).sort()).toEqual(["expiresAt", "schemaVersion", "userCode", "verificationUri"]);
  expect(JSON.stringify(result)).not.toContain("deviceCode");
  expect(JSON.stringify(result)).not.toContain("ticket");
});

it("rejects client-selected identity fields", () => {
  expect(() => decodeCreateChallenge({
    schemaVersion: 1,
    connectionGuid: "76561198000000001",
    accountId: "01900000-0000-7000-8000-000000000002"
  })).toThrow("challenge_request_invalid");
});
```

- [x] **Step 2: Run the contract tests and verify RED**

Run from `backend/`: `pnpm exec vitest run tests/bridge/account-link-contract.test.ts`

Expected: FAIL because the account-link contract does not exist.

- [x] **Step 3: Add migration 025 with hashed single-use challenges**

Create one InnoDB table with `challenge_id BINARY(16) PRIMARY KEY`, `device_code_digest BINARY(32) UNIQUE`, `user_code_digest BINARY(32) UNIQUE`, `server_id BINARY(16)`, `connection_guid_digest BINARY(32)`, nullable approved `account_id BINARY(16)`, nullable `game_ticket_id BINARY(16)`, state constrained to `pending|approved|redeemed|expired`, `expires_at`, `approved_at`, `redeemed_at`, and timestamps. Add foreign keys to the existing server, account, and `game_tickets(id)` records plus indexes for expiry cleanup and server/state polling. SkyMP exposes a RakNet GUID string rather than an RFC UUID, so validate its bounded ASCII form and persist only its SHA-256 digest. Do not store plaintext connection GUIDs, device codes, user codes, or tickets.

- [x] **Step 4: Implement strict request/response contracts**

```ts
export interface CreateAdmissionChallengeV1 {
  readonly schemaVersion: 1;
  readonly connectionGuid: string;
}
export interface AdmissionChallengeCreatedV1 {
  readonly schemaVersion: 1;
  readonly challengeId: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: string;
}
export interface PublicAdmissionPromptV1 {
  readonly schemaVersion: 1;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: string;
}
export type RedeemAdmissionChallengeV1 =
  | { readonly schemaVersion: 1; readonly status: "pending"; readonly retryAfterMs: 1000 }
  | { readonly schemaVersion: 1; readonly status: "accepted"; readonly binding: AdmissionBinding }
  | { readonly schemaVersion: 1; readonly status: "rejected"; readonly reasonCode: "challenge_expired" | "challenge_redeemed" | "connection_changed" | "approval_revoked" };
```

All TypeBox objects use `additionalProperties: false`; URLs must be HTTPS and fixed to the configured account origin.

- [x] **Step 5: Write failing MariaDB lifecycle and concurrency tests**

Cover pending redemption, CSRF failure, wrong web session, wrong launcher access token, explicit web approval, explicit launcher approval, expired challenge, changed connection GUID, wrong server, disconnect invalidation, double approval, 25 concurrent redemptions, response loss, and Redis unavailable. The acceptance assertion is exactly one durable binding and one consumed ticket.

- [x] **Step 6: Implement one atomic approval/redemption transaction**

Creation uses 32 random bytes for the server-only device code and independently generated rejection-sampled characters for the eight-character user code, stores only SHA-256 hashes, and returns a UUIDv7 correlation ID. The server retains the device code only until completion and sends only `PublicAdmissionPromptV1` to Skyrim. Approval hashes the submitted user code, locks the challenge, derives the account/character from either the authenticated CSRF-protected web session or the authenticated launcher access token, displays the bound server, requires explicit confirmation, and mints a hashed 60-second ticket without returning its opaque value; the challenge retains only the new `game_ticket_id`. Redemption hashes the device code and locks server, challenge, ticket, and binding rows in the established order; verifies the same live connection GUID; consumes the referenced ticket internally and creates the binding in one transaction. Replays return the original canonical accepted outcome through durable idempotency.

- [x] **Step 7: Run focused and regression gates**

Run the three new suites plus existing HMAC, CSRF, ticket, binding, ticket-concurrency, and admission suites. Run `pnpm run build`.

Expected: all pass; neither API response, logs, fixtures, nor audit rows contain plaintext challenge credentials or tickets.

- [x] **Step 8: Commit**

```text
git add backend/src/db/migrations/025_skymp_admission_challenges.sql backend/src/bridge/admission backend/src/bridge/repositories/admission-challenges.ts backend/src/routes backend/src/app.ts backend/tests
git commit -m "feat: add secure skymp account linking"
```

---

### Task 2: Pin the SkyMP SDK and Establish the Package Boundary

**Files:**
- Create: `skymp-plugin/package.json`
- Create: `skymp-plugin/pnpm-lock.yaml`
- Create: `skymp-plugin/tsconfig.server.json`
- Create: `skymp-plugin/tsconfig.client.json`
- Create: `skymp-plugin/vitest.config.ts`
- Create: `skymp-plugin/src/runtime/server-port.ts`
- Create: `skymp-plugin/src/runtime/client-port.ts`
- Create: `skymp-plugin/src/runtime/pinned-sdk.ts`
- Create: `skymp-plugin/scripts/probe-pinned-skymp.mjs`
- Create: `skymp-plugin/tests/sdk-compatibility.test.ts`
- Modify: `backend/package.json`
- Modify: `backend/tsconfig.json`
- Modify: `backend/src/reference-skymp-adapter/index.ts`

**Interfaces:**
- Consumes: the existing `createReferenceSkyMpAdapter`, admission, action, event, and world-cell exports from `backend/src/reference-skymp-adapter/index.ts`.
- Produces: `SkyMpServerPort`, `SkyrimClientPort`, and `PINNED_SKYMP_REVISION` used by every subsequent task.

- [x] **Step 1: Write the failing package-boundary and SDK tests**

```ts
import { describe, expect, it } from "vitest";
import { PINNED_SKYMP_REVISION, SKYRIM_PLATFORM_VERSION } from "../src/runtime/pinned-sdk.js";
import type { SkyMpServerPort } from "../src/runtime/server-port.js";
import type { SkyrimClientPort } from "../src/runtime/client-port.js";

describe("pinned SkyMP contract", () => {
  it("pins the reviewed runtime", () => {
    expect(PINNED_SKYMP_REVISION).toBe("d85f18d808f877401c4e20484d2c2f6f73cf9caa");
    expect(SKYRIM_PLATFORM_VERSION).toBe("2.9.0");
  });

  it("keeps server and client capabilities separate", () => {
    const server: keyof SkyMpServerPort = "onConnection";
    const client: keyof SkyrimClientPort = "showNotification";
    expect([server, client]).toEqual(["onConnection", "showNotification"]);
  });
});
```

- [x] **Step 2: Run the focused test and verify RED**

Run from `skymp-plugin/`: `pnpm exec vitest run tests/sdk-compatibility.test.ts`

Expected: FAIL because the package and runtime-port modules do not exist.

- [x] **Step 3: Add the package and explicit backend export**

Use this package contract:

```json
{
  "name": "@kingdoms-of-veloria/skymp-plugin",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@11.9.0",
  "engines": { "node": ">=22 <23" },
  "scripts": {
    "build": "pnpm run build:server && pnpm run build:client",
    "build:server": "tsc -p tsconfig.server.json",
    "build:client": "tsc -p tsconfig.client.json",
    "probe:sdk": "node scripts/probe-pinned-skymp.mjs",
    "test": "vitest run"
  },
  "dependencies": {
    "@kingdoms-of-veloria/account-api": "link:../backend",
    "@sinclair/typebox": "0.34.52",
    "@skyrim-platform/skyrim-platform": "2.9.0",
    "ws": "8.21.0"
  },
  "devDependencies": {
    "@types/node": "22.20.1",
    "@types/ws": "8.18.1",
    "typescript": "7.0.2",
    "vitest": "4.1.10"
  }
}
```

Add an `exports` entry to `backend/package.json`:

```json
{
  "exports": {
    "./reference-skymp-adapter": {
      "types": "./dist/reference-skymp-adapter/index.d.ts",
      "import": "./dist/reference-skymp-adapter/index.js"
    }
  }
}
```

- [x] **Step 4: Define narrow runtime ports**

```ts
export interface SkyMpConnectionContext {
  readonly connectionId: string;
  readonly connectionGuid: string;
  readonly actorReference: string;
  readonly worldInstance: string;
}
export interface SkyMpServerPort {
  onConnection(handler: (context: SkyMpConnectionContext) => Promise<void>): void;
  onDisconnect(handler: (connectionId: string) => Promise<void>): void;
  onClientMessage(handler: (connectionId: string, payload: unknown) => Promise<void>): void;
  sendClientMessage(connectionId: string, payload: unknown): Promise<void>;
  disconnect(connectionId: string, reasonCode: string): Promise<void>;
  isWithinInteractionRange(connectionId: string, targetReference: string, maxUnits: number): Promise<boolean>;
}
```

```ts
export interface SkyrimClientPort {
  onServerMessage(handler: (payload: unknown) => void): void;
  sendServerMessage(payload: unknown): void;
  showNotification(message: string): void;
  setDurableInputEnabled(enabled: boolean): void;
  renderWallet(balanceMinor: string): void;
  renderInventory(stacks: readonly { stackId: string; itemDefinitionId: string; quantity: string }[]): void;
}
```

- [x] **Step 5: Prove the pinned SkyMP hooks instead of assuming them**

`probe-pinned-skymp.mjs` requires `SKYMP_SOURCE_DIR`, verifies that checkout's `HEAD` is exactly `d85f18d808f877401c4e20484d2c2f6f73cf9caa`, and parses the pinned declarations to require these exact capabilities:

```ts
interface RequiredPinnedScampSurface {
  on(event: "connect" | "disconnect" | "customPacket", handler: (...args: never[]) => void): void;
  getUserGuid(userId: number): string;
  isConnected(userId: number): boolean;
  getUserActor(userId: number): number;
  getActorPos(actorId: number): number[];
  getActorCellOrWorld(actorId: number): number;
  sendCustomPacket(userId: number, content: string): void;
  kick(userId: number): void;
}
```

The probe must also find the current `loginWithSkympIo`/`gameData.session` persistent-storage path and mark it forbidden for Veloria, while compiling `win32.loadUrl` against SkyrimPlatform 2.9.0 for the public approval page. A missing capability, changed signature, wrong revision, or accidental import of SkyMP's built-in login system exits nonzero.

- [x] **Step 6: Run builds and focused tests**

Run: `pnpm install --frozen-lockfile=false`, `pnpm run probe:sdk` with the pinned checkout path, `pnpm test -- tests/sdk-compatibility.test.ts`, `pnpm run build`, and from `backend/`, `pnpm run build`.

Expected: all commands exit 0; the client build resolves `skyrimPlatform` only in client files and server output contains no SkyrimPlatform import.

- [x] **Step 7: Commit**

```text
git add backend/package.json backend/src/reference-skymp-adapter/index.ts skymp-plugin
git commit -m "build: establish pinned skymp plugin workspace"
```

---

### Task 3: Strict Configuration, Secret Separation, and Safe Logging

**Files:**
- Create: `skymp-plugin/src/config/server-config.ts`
- Create: `skymp-plugin/src/config/client-config.ts`
- Create: `skymp-plugin/src/server/safe-log.ts`
- Create: `skymp-plugin/tests/config-boundary.test.ts`
- Create: `skymp-plugin/tests/log-redaction.test.ts`

**Interfaces:**
- Consumes: `PINNED_SKYMP_REVISION` from Task 2.
- Produces: `loadServerConfig(env)`, `decodeClientConfig(value)`, and `SafeLogger`.

- [x] **Step 1: Write failing boundary tests**

```ts
it("rejects secrets in client configuration", () => {
  expect(() => decodeClientConfig({ displayName: "Veloria", hmacKey: "secret" })).toThrow("client_config_invalid");
});

it("redacts tickets and HMAC material", () => {
  const lines: string[] = [];
  createSafeLogger(lines.push.bind(lines)).info("admission_failed", {
    correlationId: "01900000-0000-7000-8000-000000000001",
    ticket: "opaque-ticket",
    requestSecret: "private-key"
  });
  expect(lines.join("\n")).not.toContain("opaque-ticket");
  expect(lines.join("\n")).not.toContain("private-key");
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/config-boundary.test.ts tests/log-redaction.test.ts`

Expected: FAIL with missing modules.

- [x] **Step 3: Implement closed configuration schemas**

```ts
export interface ServerConfig {
  readonly apiOrigin: URL;
  readonly serverId: string;
  readonly environment: "local" | "staging";
  readonly hmacKeyFile: string;
  readonly reconnectTimeoutMs: 30_000;
  readonly maxInteractionUnits: 256;
  readonly stateDirectory: string;
}

export interface ClientConfig {
  readonly displayName: "Kingdoms of Veloria";
  readonly showWallet: boolean;
  readonly showInventory: boolean;
}
```

`loadServerConfig` must require HTTPS outside `local`, reject unknown environment values, reject empty server identity/key path, and never return key bytes. `decodeClientConfig` must reject all unknown properties.

- [x] **Step 4: Implement allow-listed structured logging**

Only these fields may be serialized: `correlationId`, `connectionId`, `bindingId`, `characterId`, `state`, `reasonCode`, `streamId`, `sequence`, and `durationMs`. Unknown fields are dropped, not stringified.

- [x] **Step 5: Verify tests, build, and client-secret scan**

Run: `pnpm exec vitest run tests/config-boundary.test.ts tests/log-redaction.test.ts`, `pnpm run build`, and search `dist/client` for `hmac`, `ticket`, `apiOrigin`, `requestSecret`, and `SKYMP_CHANNEL_KEYS_FILE`.

Expected: tests/build pass and the search returns no matches.

- [x] **Step 6: Commit**

```text
git add skymp-plugin/src/config skymp-plugin/src/server/safe-log.ts skymp-plugin/tests
git commit -m "feat: enforce skymp configuration boundaries"
```

---

### Task 4: Admission and Per-Connection Lifecycle

**Files:**
- Create: `skymp-plugin/src/server/connection-state.ts`
- Create: `skymp-plugin/src/server/session-registry.ts`
- Create: `skymp-plugin/src/server/admission-controller.ts`
- Create: `skymp-plugin/tests/admission-controller.test.ts`
- Create: `skymp-plugin/tests/session-registry.test.ts`

**Interfaces:**
- Consumes: `SkyMpServerPort`, `SafeLogger`, and the Task 1 challenge creation/redemption client.
- Produces: `AdmissionController.start()`, `AdmissionController.stop()`, and `SessionRegistry`.

- [x] **Step 1: Write failing lifecycle tests**

```ts
it("does not become ready before account-link approval and initial synchronization", async () => {
  const harness = createAdmissionHarness();
  await harness.connect({ connectionGuid: "76561198000000001", actorReference: "actor:7" });
  expect(harness.states()).toEqual(["starting", "connecting", "admitting", "synchronizing"]);
  expect(harness.durableInputEnabled()).toBe(false);
});

it("rejects an expired challenge without retaining a session", async () => {
  const harness = createAdmissionHarness({ admitRejectCode: "challenge_expired" });
  await harness.connect({ connectionGuid: "76561198000000001", actorReference: "actor:7" });
  expect(harness.disconnectReason()).toBe("admission_rejected");
  expect(harness.registrySize()).toBe(0);
});
```

- [x] **Step 2: Run tests and verify RED**

Run: `pnpm exec vitest run tests/admission-controller.test.ts tests/session-registry.test.ts`

Expected: FAIL with missing lifecycle modules.

- [x] **Step 3: Implement the state machine and private retained session**

```ts
export type ConnectionState =
  | "starting" | "connecting" | "admitting" | "synchronizing" | "ready"
  | "reconnecting" | "rejected" | "disconnected";

export interface RetainedSession {
  readonly connectionId: string;
  readonly actorReference: string;
  readonly bindingId: string;
  readonly characterId: string;
  readonly eventStreamId: string;
  readonly worldInstance: string;
  state: ConnectionState;
}
```

The durable retained session stores neither challenge credential nor ticket. A separate pending-admission record holds the device code in server memory only until redemption or expiry and is then zeroized. The client receives only the HTTPS verification URI, public user code, and expiry; the server polls redemption with HMAC-authenticated requests, the device code, and the same live connection GUID.

- [x] **Step 4: Handle disconnect and shutdown idempotently**

Closing a connection removes the retained session, closes its event channel once, cancels unsent prepared actions, and disables client durable input. Repeated disconnect callbacks must be harmless.

- [x] **Step 5: Verify lifecycle tests and backend admission regression**

Run plugin admission tests plus `pnpm --dir ../backend exec vitest run tests/bridge/skymp-admission.test.ts tests/integration/bridge/ticket-concurrency.test.ts`.

Expected: all pass; approval consumes one internal ticket and a second connection cannot clone the binding.

- [x] **Step 6: Commit**

```text
git add skymp-plugin/src/server/connection-state.ts skymp-plugin/src/server/session-registry.ts skymp-plugin/src/server/admission-controller.ts skymp-plugin/tests
git commit -m "feat: add skymp ticket admission lifecycle"
```

---

### Task 5: Trusted Economy, Inventory, Drop, and Claim Actions

**Files:**
- Create: `skymp-plugin/src/server/client-message-contract.ts`
- Create: `skymp-plugin/src/server/action-controller.ts`
- Create: `skymp-plugin/src/server/proximity-policy.ts`
- Create: `skymp-plugin/tests/action-controller.test.ts`
- Create: `skymp-plugin/tests/no-speculative-state.test.ts`

**Interfaces:**
- Consumes: admitted `RetainedSession`, binding-scoped economy/inventory sessions, `SkyMpServerPort.isWithinInteractionRange`, and canonical backend outcomes.
- Produces: strict `ClientIntentV1` decoding and `ActionController.handle(connectionId, payload)`.

- [x] **Step 1: Write failing no-speculation and retry tests**

```ts
it("does not render a transfer before the authoritative response", async () => {
  const harness = createActionHarness({ holdResponse: true });
  const pending = harness.send({ type: "economy.transfer.request.v1", targetReference: "actor:8", amountMinor: "25" });
  expect(harness.walletRenders()).toEqual([]);
  harness.releaseAcceptedResponse();
  await pending;
  expect(harness.walletRenders()).toEqual([]); // event reconciliation owns the absolute render
});

it("retries response loss with the same prepared request", async () => {
  const harness = createActionHarness({ loseFirstResponse: true });
  await harness.send({ type: "inventory.drop.request.v1", stackId: "01900000-0000-7000-8000-000000000002", quantity: "1" });
  expect(harness.submittedExactBodies()[0]).toEqual(harness.submittedExactBodies()[1]);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/action-controller.test.ts tests/no-speculative-state.test.ts`

Expected: FAIL because the message contract/controller do not exist.

- [x] **Step 3: Add a strict closed client-intent union**

```ts
export type ClientIntentV1 =
  | { type: "economy.transfer.request.v1"; targetReference: string; amountMinor: string }
  | { type: "inventory.drop.request.v1"; stackId: string; quantity: string }
  | { type: "inventory.claim.request.v1"; dropId: string };
```

Reject unknown fields, noncanonical decimals, zero quantities, malformed UUIDs, self-transfer, missing session, non-ready state, stale world instance, and proximity failure with stable client-safe reason codes.

- [x] **Step 4: Route only through binding-scoped adapter methods**

Transfer uses `createTransfer/submitTransfer`; drop uses `prepareDrop/submitDrop`; claim uses `prepareClaimDrop/submitClaimDrop`. Generate no identity or world value from the client payload. Take world and actor context from the retained trusted session.

- [x] **Step 5: Verify plugin and backend authority regressions**

Run plugin action tests and backend economy/inventory contract, concurrency, idempotency, and fault suites.

Expected: no double effect, no speculative render, exact replay after response loss, and unchanged backend authority behavior.

- [x] **Step 6: Commit**

```text
git add skymp-plugin/src/server/client-message-contract.ts skymp-plugin/src/server/action-controller.ts skymp-plugin/src/server/proximity-policy.ts skymp-plugin/tests
git commit -m "feat: route trusted skymp gameplay actions"
```

---

### Task 6: Signed Events, Durable Sequence State, Replay, and Snapshot Recovery

**Files:**
- Create: `skymp-plugin/src/server/file-sequence-store.ts`
- Create: `skymp-plugin/src/server/authoritative-state.ts`
- Create: `skymp-plugin/src/server/event-controller.ts`
- Create: `skymp-plugin/tests/file-sequence-store.test.ts`
- Create: `skymp-plugin/tests/event-recovery.test.ts`
- Create: `skymp-plugin/tests/event-tamper.test.ts`

**Interfaces:**
- Consumes: reference adapter `EventChannel`, `DurableSequenceStore`, `AuthoritativeEventHandler`, retained wallet/inventory reconciliation, and backend replay/snapshot routes.
- Produces: `FileSequenceStore`, `AuthoritativeState`, and `EventController.synchronize(session)`.

- [x] **Step 1: Write failing ordering, tamper, and recovery tests**

```ts
it("requests recovery on a sequence gap and acknowledges only after apply", async () => {
  const harness = createEventHarness({ storedSequence: "4" });
  await harness.deliver(sequenceEvent("6"));
  expect(harness.applied()).toEqual([]);
  expect(harness.snapshotRequests()).toHaveLength(1);
  expect(harness.acks()).toEqual([]);
});

it("fails closed on a modified signed event", async () => {
  const harness = createEventHarness();
  await expect(harness.deliver(tamperedSignedEvent())).rejects.toThrow("event_mac_invalid");
  expect(harness.applied()).toEqual([]);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/file-sequence-store.test.ts tests/event-recovery.test.ts tests/event-tamper.test.ts`

Expected: FAIL with missing modules.

- [x] **Step 3: Implement an atomic local sequence store**

```ts
export interface SequenceFileV1 {
  readonly schemaVersion: 1;
  readonly streams: Readonly<Record<string, { sequence: string; identitySha256?: string }>>;
}
```

Serialize writes per stream, write a complete canonical file to a sibling `.next` path, flush it, then atomically rename it over the prior state file. Reject malformed files and noncanonical sequence strings; never silently reset corrupt state.

- [x] **Step 4: Apply only absolute confirmed state**

`AuthoritativeState` retains confirmed wallet, inventory stacks, and world drops. Events and snapshots update it through the existing reference adapter handler. The client receives only absolute `wallet.confirmed.v1`, `inventory.confirmed.v1`, and `drop.confirmed.v1` messages after the transaction that persists the sequence succeeds.

- [x] **Step 5: Implement the 30-second recovery boundary**

During `reconnecting` or `synchronizing`, disable durable input. Recover gaps through replay, then snapshot if replay is unavailable/pruned. If reconciliation is not complete within 30,000 ms, close with `authority_recovery_timeout`.

- [x] **Step 6: Verify focused and backend event suites**

Run plugin event tests and backend event MAC, replay, snapshot, ACK, reconnect, poison-event, and backpressure suites.

Expected: exact ordering, duplicate suppression, no ACK-before-apply, deterministic recovery, and fail-closed tamper behavior.

- [x] **Step 7: Commit**

```text
git add skymp-plugin/src/server/file-sequence-store.ts skymp-plugin/src/server/authoritative-state.ts skymp-plugin/src/server/event-controller.ts skymp-plugin/tests
git commit -m "feat: add durable skymp event recovery"
```

---

### Task 7: Authoritative World-Cell Lease and Mutation Integration

**Files:**
- Create: `skymp-plugin/src/server/world-cell-controller.ts`
- Create: `skymp-plugin/src/server/world-cell-catalog.ts`
- Create: `skymp-plugin/tests/world-cell-controller.test.ts`
- Create: `skymp-plugin/tests/world-cell-fencing.test.ts`

**Interfaces:**
- Consumes: trusted SkyMP world/cell observations and reference adapter world-cell acquire, renew, and mutate commands.
- Produces: `WorldCellController.enter`, `renew`, `mutate`, and `leave`.

- [x] **Step 1: Write failing fence and authority tests**

```ts
it("never accepts a client-selected cell key", async () => {
  const harness = createWorldCellHarness();
  await harness.clientMessage({ type: "world.mutate.request.v1", cellKey: "admin-cell", objectKey: "arrival-gate", targetStateKey: "open" });
  expect(harness.worldCommands()).toEqual([]);
});

it("stops mutations after lease loss", async () => {
  const harness = createWorldCellHarness({ renewResult: "lease_fence_mismatch" });
  await harness.enterTrustedCell("arrival.01");
  await harness.renew();
  await harness.mutate("arrival-gate", "open");
  expect(harness.mutationCount()).toBe(0);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/world-cell-controller.test.ts tests/world-cell-fencing.test.ts`

Expected: FAIL with missing controller.

- [x] **Step 3: Implement the server-owned world-cell catalog**

```ts
export interface TrustedCellDefinition {
  readonly skyMpWorldInstance: string;
  readonly skyMpCellReference: string;
  readonly backendCellKey: string;
  readonly mutableObjects: Readonly<Record<string, readonly string[]>>;
}
```

The client may select an interaction prompt only; it cannot supply backend zone, cell, lease, fence, object definition, or allowed state keys.

- [x] **Step 4: Enforce lease lifecycle and fencing**

Acquire on first trusted presence, renew before the backend expiry margin, stop mutations immediately on renewal failure, and require the latest accepted lease/fence/version for every mutation. Apply only accepted absolute snapshots.

- [x] **Step 5: Run plugin and backend world-cell suites**

Run plugin world-cell tests and backend world-cell action, concurrency, fault, route, and adapter suites.

Expected: stale work cannot mutate state; ABA/fence tests pass; unrelated cells progress independently.

- [x] **Step 6: Commit**

```text
git add skymp-plugin/src/server/world-cell-controller.ts skymp-plugin/src/server/world-cell-catalog.ts skymp-plugin/tests
git commit -m "feat: integrate authoritative world cells"
```

---

### Task 8: Minimal SkyrimPlatform Client and Confirmed-State UI

**Files:**
- Create: `skymp-plugin/src/client/message-contract.ts`
- Create: `skymp-plugin/src/client/veloria-client.ts`
- Create: `skymp-plugin/src/runtime/skyrim-platform-client.ts`
- Create: `skymp-plugin/tests/client-message-contract.test.ts`
- Create: `skymp-plugin/tests/client-rendering.test.ts`

**Interfaces:**
- Consumes: public server messages and `SkyrimClientPort`.
- Produces: compiled `VeloriaBridge.js` and public `VeloriaBridge-settings.txt` input contract.

- [x] **Step 1: Write failing rendering and rejection tests**

```ts
it("renders canonical confirmed wallet and inventory state", () => {
  const port = createClientPortHarness();
  createVeloriaClient(port).handle({ type: "wallet.confirmed.v1", balanceMinor: "9007199254740993" });
  expect(port.walletValues()).toEqual(["9007199254740993"]);
});

it("rejects unknown server messages without invoking engine state", () => {
  const port = createClientPortHarness();
  createVeloriaClient(port).handle({ type: "inventory.add.v0", formId: 15, quantity: 99 });
  expect(port.engineMutations()).toEqual([]);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/client-message-contract.test.ts tests/client-rendering.test.ts`

Expected: FAIL with missing client modules.

- [x] **Step 3: Define a strict server-message union**

```ts
export type ServerMessageV1 =
  | { type: "connection.state.v1"; state: "connecting" | "synchronizing" | "ready" | "reconnecting" | "rejected" | "disconnected"; reasonCode?: string }
  | { type: "admission.approval.v1"; userCode: string; verificationUri: string; expiresAt: string }
  | { type: "wallet.confirmed.v1"; balanceMinor: string }
  | { type: "inventory.confirmed.v1"; inventoryVersion: string; stacks: readonly { stackId: string; itemDefinitionId: string; quantity: string }[] }
  | { type: "drop.confirmed.v1"; dropId: string; itemDefinitionId: string; quantity: string; state: "available" | "claimed" }
  | { type: "action.result.v1"; correlationId: string; accepted: boolean; reasonCode?: string };
```

- [x] **Step 4: Implement restrained client behavior**

Use SkyrimPlatform only for notification, settings, input, display hooks, and `win32.loadUrl` for the fixed HTTPS approval URI. Do not use or persist SkyMP `gameData.session`. Do not call `addItem`, `removeItem`, `setPosition`, console execution, arbitrary Papyrus dispatch, or local gold mutation. Disable approved interaction input unless state is `ready`.

- [x] **Step 5: Build and inspect the client artifact**

Run: `pnpm run build:client`, then scan `dist/client/VeloriaBridge.js` for forbidden secret names and forbidden mutation calls.

Expected: build passes; no secret or forbidden mutation call is present; the compiled artifact targets the SkyrimPlatform loader contract.

- [x] **Step 6: Commit**

```text
git add skymp-plugin/src/client skymp-plugin/src/runtime/skyrim-platform-client.ts skymp-plugin/tests
git commit -m "feat: add confirmed-state skyrim client"
```

---

### Task 9: Server Composition, Deterministic Packaging, and Base Profile Metadata

**Files:**
- Create: `skymp-plugin/src/server/index.ts`
- Create: `skymp-plugin/src/runtime/skymp-server-adapter.ts`
- Create: `skymp-plugin/packaging/base-profile.json`
- Create: `skymp-plugin/packaging/immersion-lab-profile.json`
- Create: `skymp-plugin/packaging/build-package.mjs`
- Create: `skymp-plugin/tests/server-composition.test.ts`
- Create: `skymp-plugin/tests/package-layout.test.ts`
- Create: `skymp-plugin/tests/mod-profile.test.ts`
- Create: `launcher/src-tauri/src/admission.rs`
- Create: `launcher/src-tauri/tests/admission_contract.rs`
- Modify: `launcher/src-tauri/src/manifest.rs`
- Modify: `launcher/src-tauri/src/auth.rs`
- Modify: `launcher/src-tauri/src/commands.rs`
- Modify: `launcher/src-tauri/src/lib.rs`
- Modify: `launcher/src-tauri/tests/manifest_contract.rs`
- Modify: `launcher/src-tauri/tests/launch_contract.rs`
- Modify: `launcher/src/main.ts`
- Modify: `launcher/src/main.test.ts`
- Delete: `launcher/src-tauri/src/handoff.rs`

**Interfaces:**
- Consumes: Tasks 1-8 and launcher managed-asset/compatibility rules.
- Produces: deterministic server/client package layouts and two closed mod-profile contracts.

- [x] **Step 1: Write failing composition and package tests**

```ts
it("contains no server-only file in the client package", async () => {
  const layout = await buildPackageInMemory();
  expect(layout.clientFiles.sort()).toEqual([
    "Data/Platform/Plugins/VeloriaBridge-settings.txt",
    "Data/Platform/Plugins/VeloriaBridge.js"
  ]);
  expect(layout.clientText).not.toContain("SKYMP_CHANNEL_KEYS_FILE");
});

it("keeps the immersion lab disabled", () => {
  const profile = loadProfile("immersion-lab-profile.json");
  expect(profile.enabledByDefault).toBe(false);
  expect(profile.mods.map((mod) => mod.id)).toEqual([173, 87707, 11309, 62861]);
});
```

- [x] **Step 2: Run focused tests and verify RED**

Run: `pnpm exec vitest run tests/server-composition.test.ts tests/package-layout.test.ts tests/mod-profile.test.ts`

Expected: FAIL with missing composition/package/profile files.

- [x] **Step 3: Compose the real server runtime**

Construct config, safe logger, account-link client, reference adapter, sequence store, registry, admission, action, event, and world-cell controllers once. Startup must fail closed before accepting connections if config, key file, SDK revision, or state storage is invalid. Shutdown must stop new admission, invalidate pending challenges, disable durable input, close event channels, flush sequence state, and then release the runtime adapter.

- [x] **Step 4: Record the base and disabled immersion profiles**

The base profile contains only the ten reviewed foundation mods and Veloria-owned files from the design. The disabled immersion profile records:

```json
{
  "profileId": "veloria-immersion-lab-v1",
  "enabledByDefault": false,
  "mods": [
    { "id": 173, "name": "Immersive Citizens - AI Overhaul", "version": "0.4.0.2", "sha256": "E9AD95EC93111DA7EDE575DC44908EA07B3C80AFC9D5FB15068461273337818A", "classification": "npc-ai-compatibility" },
    { "id": 87707, "name": "Open Cities Skyrim", "version": "3.2.3", "sha256": "D758368BDE36E2D1FB0E8B95DE41F05D0D5CEFF312DA8B26A62C8DCAF624E5DA", "classification": "worldspace-navmesh" },
    { "id": 11309, "name": "Populated Cities Towns Villages Open Cities", "version": "4.01", "sha256": "70B90EAF1155B7D58ABC686EB00AC992EE69F8C00B3AE217F8ABEED80C6C59E4", "classification": "actor-density" },
    { "id": 62861, "name": "Seasons of Skyrim SKSE", "version": "1.8.6", "classification": "runtime-form-swap" }
  ]
}
```

No archive path or third-party binary is committed. Enabling this profile remains impossible until its independent compatibility gate produces a signed manifest. The follow-on compatibility plan promotes Open Cities first and requires seamless exterior-city traversal before the broader closed beta; Immersive Citizens, Populated Cities, and Seasons remain independently switchable so failures can be isolated.

- [x] **Step 5: Extend launcher manifest parsing for an explicit profile ID**

Add `mod_profile_id` to the verified manifest runtime contract. Accept only `veloria-staff-alpha-base-v1` in this task; reject the immersion-lab profile as unsigned/unapproved. Preserve existing manifest signature and hash behavior.

- [x] **Step 6: Replace the plaintext ticket handoff with launcher approval**

The launcher remains open after starting Skyrim and displays an **Approve Game Link** panel. The player enters the eight-character code shown in Skyrim; the Tauri command uses the retained in-memory access token to call `POST /auth/launcher/skymp-admission/approve`. The command accepts only the exact `XXXX-XXXX` alphabet, never logs the code/token, zeroizes response buffers, and returns only an accepted/rejected status. `launch_game` no longer requests a game ticket or writes `Data/Platform/PluginsNoLoad/auth-data-no-load.js`; remove the handoff module and prove no ticket-like file exists before, during, or after launch.

```rust
pub async fn approve_game_link(
    state: State<'_, LauncherState>,
    session_id: String,
    user_code: String,
) -> Result<GameLinkApproval, CommandError>;
```

- [x] **Step 7: Verify package determinism and launcher regressions**

Build twice from the same tree with fixed `SOURCE_DATE_EPOCH`; assert identical file lists and SHA-256 digests. Run plugin tests/build, launcher Rust manifest/readiness/launch tests, and verify the checked-in signed manifest and signature bytes remain unchanged.

- [ ] **Step 8: Commit**

```text
git add skymp-plugin launcher/src launcher/src-tauri
git commit -m "feat: package the staff alpha skymp bridge"
```

---

### Task 10: Disposable Two-Player Vertical Slice and Staff Playtest Runbook

**Files:**
- Create: `skymp-plugin/tests/integration/two-player-vertical-slice.test.ts`
- Create: `skymp-plugin/tests/integration/restart-recovery.test.ts`
- Create: `skymp-plugin/tests/helpers/fake-skymp-runtime.ts`
- Create: `skymp-plugin/docs/staff-playtest.md`
- Modify: `backend/docs/closed-alpha-rollout.md`

**Interfaces:**
- Consumes: the complete plugin, disposable backend services, and the existing closed-alpha preflight.
- Produces: one automated core-bridge acceptance gate and a manual two-PC runbook.

- [x] **Step 1: Write the failing two-player vertical slice**

```ts
it("preserves durable state across two players, response loss, reconnect, and restart", async () => {
  const realm = await startDisposableRealm();
  const alice = await realm.connectAndApprove("alice-web-session", "actor:alice");
  const bob = await realm.connectAndApprove("bob-web-session", "actor:bob");
  await alice.transferGoldTo(bob, "25", { loseFirstResponse: true });
  const dropId = await alice.drop("alice-stack", "2");
  await bob.claim(dropId);
  await realm.interruptEventChannel(alice);
  await alice.reconcile();
  await realm.restartPlugin();
  await alice.reconnect();
  expect(await realm.totalGold()).toBe("1000");
  expect(await realm.totalItemQuantity("iron_ore")).toBe("8");
  expect(alice.state()).toBe("ready");
  expect(bob.state()).toBe("ready");
});
```

- [x] **Step 2: Run the integration test and verify RED**

Run: `pnpm exec vitest run tests/integration/two-player-vertical-slice.test.ts tests/integration/restart-recovery.test.ts --no-file-parallelism --maxWorkers=1 --testTimeout=30000`

Expected: FAIL until the full runtime is wired into the disposable harness.

- [x] **Step 3: Connect the disposable services without production access**

Use Testcontainers MariaDB and Redis, a local Fastify listener, fictional accounts/web sessions, CSRF-protected challenge approval, the fake SkyMP runtime port, a real WebSocket transport, and the compiled plugin server. Exercise real challenge creation/redemption, internal ticket consumption, HMAC, action, outbox, ACK/replay, snapshot, and world-cell routes.

- [x] **Step 4: Write the supervised two-PC runbook**

The runbook must include exact prerequisites, launcher integrity checks, isolated staging identifiers, two distinct accounts, connection steps, transfer/drop/claim sequence, controlled channel interruption, process restart, log collection, conservation queries, and stop conditions. It must explicitly prohibit production credentials and prohibit enabling the immersion-lab profile.

- [x] **Step 5: Run definitive gates**

Run:

1. all `skymp-plugin` tests with one worker;
2. plugin server/client builds;
3. the full backend suite and build under Node 22.23.2/pnpm 11.9.0;
4. launcher web tests/build;
5. launcher Rust tests;
6. deterministic package comparison;
7. secret-pattern scan;
8. `git diff --check`.

Expected: all gates pass, ten existing backend skips remain documented, no signed manifest bytes change, and no third-party archive is staged.

- [ ] **Step 6: Commit**

```text
git add skymp-plugin/tests/integration skymp-plugin/tests/helpers skymp-plugin/docs/staff-playtest.md backend/docs/closed-alpha-rollout.md
git commit -m "test: prove the playable skymp bridge"
```

---

## Self-Review Record

- **Spec coverage:** Tasks 1-10 cover hashed account-link challenges, internal single-use ticket consumption, the pinned SDK, authority boundary, connection states, trusted actions, signed event ordering, replay/snapshot recovery, world-cell fencing, minimal client UI, secret isolation, deterministic packaging, launcher profile enforcement, disposable two-player proof, and supervised real-Skyrim handoff.
- **Deliberate plan boundaries:** The Realm Steward/Mantella adaptation and the immersion compatibility program are independent subprojects. Their design remains approved, but implementation receives separate plans after the secure two-player core passes Task 10. Open Cities is mandatory before the broader closed beta, while Immersive Citizens, Populated Cities, and Seasons retain independent acceptance gates.
- **Type consistency:** `SkyMpServerPort`, `SkyrimClientPort`, `RetainedSession`, `ClientIntentV1`, `ServerMessageV1`, and `TrustedCellDefinition` are defined once and consumed by named later tasks.
- **No authority drift:** The plan introduces no client-generated trusted identity, client-generated idempotency key, Redis event broker, direct backend database access from the plugin, movement validation, speculative durable mutation, or client secret.
