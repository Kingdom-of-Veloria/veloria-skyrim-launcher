import { describe, expect, it } from "vitest";
import { appendEventsInOrder } from "../../src/bridge/events/append-event-batch.js";
import {
  buildAuthoritativePayloadV1,
  canonicalPayloadBytesV1,
  isAuthoritativeEventV1,
  type InventoryStackChangedPayloadV1,
} from "../../src/bridge/events/event-contract.js";
import { signAuthoritativeEventV1, verifyAuthoritativeEventV1 } from "../../src/bridge/events/event-mac.js";
import { uuidToBuffer } from "../../src/db/uuid.js";

const streamId = "019b0000-0000-7000-8000-000000000101";
const characterId = "019b0000-0000-7000-8000-000000000102";
const stackId = "019b0000-0000-7000-8000-000000000103";
const dropId = "019b0000-0000-7000-8000-000000000104";
const itemDefinitionId = "019b0000-0000-7000-8000-000000000105";
const correlationId = "019b0000-0000-7000-8000-000000000106";
const channelKeys = {
  getChannelKeys: async () => ({ current: { version: "channel-v1", secret: Buffer.alloc(32, 0x41) } }),
};

describe("inventory event contract", () => {
  it("builds and canonicalizes a closed absolute stack state", () => {
    const payload = buildAuthoritativePayloadV1("inventory.stack.changed.v1", {
      version: 1,
      actionType: "inventory.drop.v1",
      characterId,
      stackId,
      itemDefinitionId,
      quantity: "0",
      inventoryVersion: "2",
    }, "7");

    expect(payload).toEqual({
      version: 1,
      actionType: "inventory.drop.v1",
      aggregateVersion: "7",
      characterId,
      stackId,
      itemDefinitionId,
      quantity: "0",
      inventoryVersion: "2",
    });
    expect(canonicalPayloadBytesV1("inventory.stack.changed.v1", payload).toString("utf8")).toBe(
      `{"actionType":"inventory.drop.v1","aggregateVersion":"7","characterId":"${characterId}","inventoryVersion":"2","itemDefinitionId":"${itemDefinitionId}","quantity":"0","stackId":"${stackId}","version":1}`,
    );
    expect(() => canonicalPayloadBytesV1("inventory.stack.changed.v1", { ...payload, extra: true } as never))
      .toThrow("authoritative_event_invalid");
  });

  it("signs both strict inventory events and rejects absolute-state tampering", async () => {
    const stackPayload = buildAuthoritativePayloadV1("inventory.stack.changed.v1", {
      version: 1, actionType: "inventory.claim-drop.v1", characterId, stackId, itemDefinitionId,
      quantity: "4", inventoryVersion: "3",
    }, "8") as InventoryStackChangedPayloadV1;
    const event = await signAuthoritativeEventV1({
      eventId: "019b0000-0000-7000-8000-000000000107",
      streamId,
      sequence: "8",
      schemaVersion: 1,
      eventType: "inventory.stack.changed.v1",
      createdAt: "2026-08-05T12:00:00.000Z",
      payload: stackPayload,
    }, channelKeys);

    expect(isAuthoritativeEventV1(event)).toBe(true);
    await expect(verifyAuthoritativeEventV1(event, channelKeys)).resolves.toBe(true);
    await expect(verifyAuthoritativeEventV1({
      ...event,
      payload: { ...event.payload, quantity: "5" },
    }, channelKeys)).resolves.toBe(false);
  });

  it("appends ordered signed stack and world-drop events through the existing outbox", async () => {
    const statements: string[] = [];
    const connection = {
      execute: async (sql: string) => {
        statements.push(sql);
        if (sql.startsWith("SELECT next_sequence")) {
          return [[{ next_sequence: "3", character_id: uuidToBuffer(characterId) }]];
        }
        if (sql.startsWith("SELECT recovery_state")) return [[]];
        return [{ affectedRows: 1 }];
      },
    };
    const ids = [
      "019b0000-0000-7000-8000-000000000108",
      "019b0000-0000-7000-8000-000000000109",
    ];
    const events = await appendEventsInOrder(connection as never, [
      {
        streamId,
        eventType: "inventory.stack.changed.v1",
        correlationId,
        payload: {
          version: 1, actionType: "inventory.drop.v1", characterId, stackId, itemDefinitionId,
          quantity: "6", inventoryVersion: "2",
        },
      },
      {
        streamId,
        eventType: "inventory.world-drop.changed.v1",
        correlationId,
        payload: {
          version: 1, actionType: "inventory.drop.v1", characterId, dropId, itemDefinitionId,
          quantity: "4", state: "available", dropVersion: "1",
        },
      },
    ], {
      clock: { now: () => new Date("2026-08-05T12:00:00.000Z") },
      random: { bytes: (length) => Buffer.alloc(length), uuidV7: () => ids.shift()! },
      channelKeys,
    });

    expect(events.map((event) => [event.eventType, event.sequence, event.payload.aggregateVersion])).toEqual([
      ["inventory.stack.changed.v1", "3", "3"],
      ["inventory.world-drop.changed.v1", "4", "4"],
    ]);
    expect(statements.filter((sql) => sql.includes("INSERT INTO outbox_events"))).toHaveLength(2);
  });
});
