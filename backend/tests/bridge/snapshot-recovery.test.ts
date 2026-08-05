import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthoritativeEventV1 } from "../../src/bridge/events/event-contract.js";
import { stableJsonBytes } from "../../src/bridge/protocol/action-result.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  signSnapshotV1,
  SnapshotMacVerifier,
  SnapshotRecoveryError,
  type SnapshotEnvelopeV1,
  type SnapshotRepository,
} from "../../src/bridge/events/snapshot-provider.js";
import { runMigrations } from "../../src/db/migrate.js";
import { uuidToBuffer } from "../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../helpers/mariadb.js";

const serverId = "01989c70-0000-7000-8000-000000000001";
const streamId = "01989c70-0000-7000-8000-000000000101";

function event(sequence: number): AuthoritativeEventV1 {
  return {
    eventId: `01989c70-0000-7000-8000-${String(sequence).padStart(12, "0")}`,
    streamId,
    sequence: String(sequence),
    schemaVersion: 1,
    eventType: "bridge.observation.accepted.v1",
    createdAt: `2026-08-04T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    payload: {
      version: 1,
      actionType: "bridge.observation.v1",
      aggregateVersion: String(sequence),
      bindingId: "01989c70-0000-7000-8000-000000000201",
      characterId: "01989c70-0000-7000-8000-000000000301",
      observationKind: "presence",
    },
    payloadSha256: "a".repeat(64),
    keyVersion: "channel-v1",
    mac: Buffer.alloc(32, sequence).toString("base64url"),
  };
}

function snapshot(throughSequence = "5"): SnapshotEnvelopeV1<{ version: 1; balanceMinor: string }> {
  const payload = { version: 1 as const, balanceMinor: "2500" };
  return {
    schemaVersion: 1,
    streamId,
    throughSequence,
    aggregateVersion: throughSequence,
    payload,
    payloadSha256: createHash("sha256").update(stableJsonBytes(payload)).digest("hex"),
    mac: Buffer.alloc(32, 7).toString("base64url"),
  };
}

class MemorySnapshots implements SnapshotRepository {
  latest: SnapshotEnvelopeV1 | null = snapshot();
  recoveryState: "quarantined" | "closed" | null = null;
  async canConsume(input: { serverId: string; streamId: string }): Promise<boolean> {
    return input.serverId === serverId && input.streamId === streamId;
  }
  async loadLatest(): Promise<SnapshotEnvelopeV1 | null> { return this.latest; }
  async getRecoveryState(): Promise<"quarantined" | "closed" | null> { return this.recoveryState; }
}

describe("snapshot recovery", () => {
  it("cryptographically signs snapshots and rejects a tampered boundary", async () => {
    const keys = { getChannelKeys: async () => ({
      current: { version: "channel-v1", secret: Buffer.alloc(32, 7) },
    }) };
    const signed = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, balanceMinor: "2500" },
    }, keys);
    const verifier = new SnapshotMacVerifier(keys);

    await expect(verifier.verify(signed)).resolves.toBe(true);
    await expect(verifier.verify({ ...signed, throughSequence: "6" })).resolves.toBe(false);
  });

  it("recovers a pruned gap from an authenticated snapshot and only returns events after its boundary", async () => {
    const repository = new MemorySnapshots();
    const requestedAfter: string[] = [];
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: {
        async loadAfterSnapshot(input) {
          requestedAfter.push(input.afterSequence);
          return [event(6), event(7)];
        },
      },
    });

    const recovery = await provider.recover({ serverId, streamId, expectedSequence: "2" });

    expect(recovery.snapshot).toEqual(snapshot());
    expect(recovery.events.map((item) => item.sequence)).toEqual(["6", "7"]);
    expect(requestedAfter).toEqual(["5"]);
  });

  it("rejects a stale snapshot that cannot cover the requested gap", async () => {
    const repository = new MemorySnapshots();
    repository.latest = snapshot("4");
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });

    await expect(provider.recover({ serverId, streamId, expectedSequence: "5" }))
      .rejects.toEqual(expect.objectContaining<Partial<SnapshotRecoveryError>>({ code: "snapshot_stale" }));
  });

  it("rejects a snapshot whose digest or MAC does not authenticate", async () => {
    const repository = new MemorySnapshots();
    repository.latest = { ...snapshot(), payloadSha256: "0".repeat(64) };
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });
    await expect(provider.recover({ serverId, streamId, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_invalid" });

    repository.latest = snapshot();
    const badMac = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => false },
      replay: { loadAfterSnapshot: async () => [] },
    });
    await expect(badMac.recover({ serverId, streamId, expectedSequence: "1" }))
      .rejects.toMatchObject({ code: "snapshot_invalid" });
  });

  it("never recovers a quarantined or permanently closed stream through a snapshot", async () => {
    const repository = new MemorySnapshots();
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: { verify: () => true },
      replay: { loadAfterSnapshot: async () => [] },
    });
    for (const recoveryState of ["quarantined", "closed"] as const) {
      repository.recoveryState = recoveryState;
      await expect(provider.recover({ serverId, streamId, expectedSequence: "1" }))
        .rejects.toMatchObject({ code: "snapshot_denied" });
    }
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)("MySQL authenticated snapshot recovery", () => {
  let database: TestMariaDb;
  const keys = { getChannelKeys: async () => ({
    current: { version: "channel-v1", secret: Buffer.alloc(32, 7) },
  }) };
  const accountId = "01989c70-0000-7000-8000-000000000301";
  const bindingId = "01989c70-0000-7000-8000-000000000302";
  const snapshotId = "01989c70-0000-7000-8000-000000000303";
  const at = new Date("2026-08-04T12:00:00.000Z");

  beforeAll(async () => {
    database = await startMariaDb();
    await runMigrations(database.pool);
    await database.pool.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', 'Snapshot Test', 'request-v1', '{"version":1,"allowed":["events"]}', ?, ?)`,
      [uuidToBuffer(serverId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
        password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
        version, auth_version, created_at, updated_at)
       VALUES (?, 'snapshot@example.test', 'snapshot@example.test', 'Snapshot Test', 'snapshot test',
         '$argon2id$synthetic', ?, 'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
      [uuidToBuffer(accountId), at, at, at, at],
    );
    await database.pool.execute(
      `INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at)
       VALUES (?, ?, 'character', 6, ?, ?)`,
      [uuidToBuffer(streamId), uuidToBuffer(accountId), at, at],
    );
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, 'actor:snapshot', 'active', 1, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(bindingId), uuidToBuffer(serverId), uuidToBuffer(accountId), uuidToBuffer(accountId), at],
    );
  }, 180_000);

  afterAll(async () => { await database?.stop(); });

  it("creates, reconstructs, verifies, and recovers an eligible snapshot", async () => {
    const repository = new MySqlSnapshotRepository(database.pool, keys);
    const stored = await repository.store({
      id: snapshotId,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { version: 1, balanceMinor: "2500" },
      createdAt: at,
    });
    const provider = new AuthoritativeSnapshotProvider({
      repository,
      verifier: new SnapshotMacVerifier(keys),
      replay: new MySqlSnapshotReplay(database.pool),
    });

    await expect(provider.recover({ serverId, streamId, expectedSequence: "2" }))
      .resolves.toEqual({ snapshot: stored, events: [] });
  });
});
