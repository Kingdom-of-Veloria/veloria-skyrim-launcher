import type { RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendEvent } from "../../../src/bridge/events/append-event.js";
import { claimEvents } from "../../../src/bridge/events/claim-events.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "../../../src/bridge/events/acknowledge.js";
import { MySqlReplayRepository, ReplayService } from "../../../src/bridge/events/replay.js";
import { runMigrations } from "../../../src/db/migrate.js";
import { withTransaction } from "../../../src/db/transaction.js";
import { uuidToBuffer } from "../../../src/db/uuid.js";
import { startMariaDb, type TestMariaDb } from "../../helpers/mariadb.js";

const now = new Date("2026-08-04T12:00:00.000Z");
const serverOne = "01989c70-0000-7000-8000-000000000001";
const serverTwo = "01989c70-0000-7000-8000-000000000002";
const accountId = "01989c70-0000-7000-8000-000000000101";
const streamId = "01989c70-0000-7000-8000-000000000201";
let counter = 300;
let database: TestMariaDb;

function uuid() { return `01989c70-0000-7000-8000-${String(counter++).padStart(12, "0")}`; }

beforeAll(async () => {
  database = await startMariaDb();
  await runMigrations(database.pool);
  for (const [id, name] of [[serverOne, "Task Seven One"], [serverTwo, "Task Seven Two"]]) {
    await database.pool.execute(
      `INSERT INTO skymp_servers (id, environment, status, public_name, current_key_version, next_key_version, capabilities, created_at, updated_at)
       VALUES (?, 'test', 'active', ?, 'request-v1', NULL, '{"version":1,"allowed":["events"]}', ?, ?)`,
      [uuidToBuffer(id), name, now, now],
    );
  }
  await database.pool.execute(
    `INSERT INTO accounts (id, email_display, email_normalized, character_name_display, character_name_normalized,
      password_hash, email_verified_at, terms_version, terms_accepted_at, state, game_ready, whitelist_state,
      version, auth_version, created_at, updated_at)
     VALUES (?, 'task7@example.test', 'task7@example.test', 'Task Seven', 'task seven', '$argon2id$synthetic', ?,
       'seven-edicts-v1', ?, 'active', 1, 'approved', 1, 1, ?, ?)`,
    [uuidToBuffer(accountId), now, now, now, now],
  );
  await database.pool.execute(
    "INSERT INTO character_event_streams (id, character_id, stream_kind, next_sequence, created_at, updated_at) VALUES (?, ?, 'character', 1, ?, ?)",
    [uuidToBuffer(streamId), uuidToBuffer(accountId), now, now],
  );
  for (const serverId of [serverOne, serverTwo]) {
    await database.pool.execute(
      `INSERT INTO game_connections (id, server_id, account_id, character_id, game_ticket_id, actor_reference,
        state, version, created_at, expires_at, closed_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'active', 1, ?, DATE_ADD(?, INTERVAL 5 MINUTE), NULL)`,
      [uuidToBuffer(uuid()), uuidToBuffer(serverId), uuidToBuffer(accountId), uuidToBuffer(accountId), `actor:${serverId.slice(-4)}`, now, new Date("2027-08-04T12:00:00.000Z")],
    );
  }
  for (let index = 0; index < 3; index += 1) {
    await withTransaction(database.pool, (connection) => appendEvent(connection, {
      streamId,
      eventType: "bridge.observation.accepted.v1",
      payload: { version: 1, actionType: "bridge.observation.v1", bindingId: uuid(), characterId: accountId, observationKind: "presence" },
      correlationId: uuid(),
    }, {
      clock: { now: () => new Date(now.getTime() + index * 1_000) },
      random: { bytes: (length) => Buffer.alloc(length, 0x51), uuidV7: uuid },
      channelKeys: { async getChannelKeys() { return { current: { version: "channel-v1", secret: Buffer.alloc(32, 0x61) } }; } },
    }));
  }
}, 180_000);

afterAll(async () => { await database?.stop(); });

describe("durable reconnect replay", () => {
  it("replays from each server's independent durable cursor after disconnect and acknowledgement loss", async () => {
    const replay = new ReplayService(new MySqlReplayRepository(database.pool));
    const acknowledgements = new AcknowledgementService(new MySqlAcknowledgementRepository(database.pool));
    expect((await replay.loadPage({ serverId: serverOne, streamId, expectedSequence: "1", limit: 100 })).map((item) => item.sequence))
      .toEqual(["1", "2", "3"]);
    await acknowledgements.acknowledge({ serverId: serverOne, streamId, sequence: "2", deliveredThrough: "3", updatedAt: now });

    const resumedOne = await replay.resume(serverOne);
    const resumedTwo = await replay.resume(serverTwo);
    expect(resumedOne.flatMap((page) => page.events.map((item) => item.sequence))).toEqual(["3"]);
    expect(resumedTwo.flatMap((page) => page.events.map((item) => item.sequence))).toEqual(["1", "2", "3"]);

    await acknowledgements.acknowledge({ serverId: serverTwo, streamId, sequence: "3", deliveredThrough: "3", updatedAt: now });
    expect(await replay.resume(serverTwo)).toEqual([{ streamId, expectedSequence: "4", events: [] }]);
    expect((await replay.resume(serverOne)).flatMap((page) => page.events.map((item) => item.sequence))).toEqual(["3"]);

    const firstClaim = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: "01989c70-0000-7000-8000-000000000901",
      leaseDurationSeconds: 30,
      limit: 1,
      maximumAttempts: 3,
    })))[0]!;
    await acknowledgements.acknowledge({
      serverId: serverOne,
      streamId,
      sequence: "1",
      deliveredThrough: "3",
      updatedAt: now,
      claims: [firstClaim],
    });
    const [delivered] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state FROM outbox_events WHERE id = ?",
      [uuidToBuffer(firstClaim.event.eventId)],
    );
    expect(delivered[0]?.delivery_state).toBe("delivered");

    const secondClaim = (await withTransaction(database.pool, (connection) => claimEvents(connection, {
      leaseOwner: "01989c70-0000-7000-8000-000000000902",
      leaseDurationSeconds: 30,
      limit: 1,
      maximumAttempts: 3,
    })))[0]!;
    await acknowledgements.release([secondClaim]);
    const [released] = await database.pool.execute<RowDataPacket[]>(
      "SELECT delivery_state, delivery_lease_owner FROM outbox_events WHERE id = ?",
      [uuidToBuffer(secondClaim.event.eventId)],
    );
    expect(released[0]).toMatchObject({ delivery_state: "pending", delivery_lease_owner: null });
  });
});
