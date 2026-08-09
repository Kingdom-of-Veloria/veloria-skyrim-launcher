import { describe, expect, it } from "vitest";
import { appendEvent, AuthoritativeEventPersistenceError } from "../../src/bridge/events/append-event.js";
import { appendEventsInOrder } from "../../src/bridge/events/append-event-batch.js";
import { uuidToBuffer } from "../../src/db/uuid.js";

const streamId = "01989c50-0000-7000-8000-000000000601";
const expectedCharacterId = "01989c50-0000-7000-8000-000000000602";
const wrongCharacterId = "01989c50-0000-7000-8000-000000000603";
const lowerStreamId = "019b0000-0000-7000-8000-000000000001";
const higherStreamId = "019b0000-0000-7000-8000-000000000010";
const debitCharacterId = "019b0000-0000-7000-8000-000000000002";
const creditCharacterId = "019b0000-0000-7000-8000-000000000003";

function economyDraft(streamId: string, characterId: string, direction: "debit" | "credit") {
  return {
    streamId,
    eventType: "economy.transfer.committed.v1" as const,
    correlationId: "019b0000-0000-7000-8000-000000000004",
    payload: {
      version: 1 as const,
      actionType: "economy.transfer.v1" as const,
      amountMinor: "100",
      balanceMinor: direction === "debit" ? "400" : "600",
      characterId,
      direction,
      transactionId: "019b0000-0000-7000-8000-000000000004",
      walletVersion: direction === "debit" ? "2" : "8",
    },
  };
}

const economyDependencies = {
  clock: { now: () => new Date("2026-08-05T12:00:00.000Z") },
  random: {
    bytes: (length: number) => Buffer.alloc(length),
    uuidV7: (() => {
      const ids = ["019b0000-0000-7000-8000-000000000005", "019b0000-0000-7000-8000-000000000006"];
      return () => ids.shift() ?? "019b0000-0000-7000-8000-000000000007";
    })(),
  },
  channelKeys: { getChannelKeys: async () => ({ current: { version: "channel-v1", secret: Buffer.alloc(32, 0x41) } }) },
};

describe("authoritative event append identity", () => {
  it("locks debit and credit streams by binary stream ID before reserving and appending either direction", async () => {
    const lockedStreamIds: string[] = [];
    const statements: string[] = [];
    const connection = {
      execute: async (sql: string, parameters: unknown[]) => {
        statements.push(sql);
        if (sql.startsWith("SELECT next_sequence")) {
          lockedStreamIds.push(Buffer.from(parameters[0] as Uint8Array).toString("hex"));
          const id = Buffer.from(parameters[0] as Uint8Array).toString("hex");
          return [[{
            next_sequence: id.endsWith("000000000001") ? "9" : "5",
            character_id: uuidToBuffer(id.endsWith("000000000001") ? creditCharacterId : debitCharacterId),
          }]];
        }
        if (sql.startsWith("SELECT recovery_state")) return [[]];
        return [{ affectedRows: 1 }];
      },
    };
    const events = await appendEventsInOrder(connection as never, [
      economyDraft(higherStreamId, debitCharacterId, "debit"),
      economyDraft(lowerStreamId, creditCharacterId, "credit"),
    ], economyDependencies);

    expect(lockedStreamIds).toEqual([
      "019b0000000070008000000000000001",
      "019b0000000070008000000000000010",
    ]);
    expect(events.map((event) => [event.payload.direction, event.sequence, event.payload.aggregateVersion]))
      .toEqual([["debit", "5", "5"], ["credit", "9", "9"]]);
    expect(statements.filter((statement) => statement.startsWith("UPDATE character_event_streams"))).toHaveLength(2);
  });

  it("does not reserve either stream sequence when either locked stream is quarantined", async () => {
    const statements: string[] = [];
    let recoveryReads = 0;
    const connection = {
      execute: async (sql: string, parameters: unknown[]) => {
        statements.push(sql);
        if (sql.startsWith("SELECT next_sequence")) {
          const id = Buffer.from(parameters[0] as Uint8Array).toString("hex");
          return [[{
            next_sequence: "5",
            character_id: uuidToBuffer(id.endsWith("000000000001") ? creditCharacterId : debitCharacterId),
          }]];
        }
        if (sql.startsWith("SELECT recovery_state")) {
          recoveryReads += 1;
          return recoveryReads === 1 ? [[]] : [[{ recovery_state: "quarantined" }]];
        }
        return [{ affectedRows: 1 }];
      },
    };
    await expect(appendEventsInOrder(connection as never, [
      economyDraft(higherStreamId, debitCharacterId, "debit"),
      economyDraft(lowerStreamId, creditCharacterId, "credit"),
    ], economyDependencies)).rejects.toMatchObject({ code: "event_stream_unavailable" });
    expect(statements.some((statement) => statement.startsWith("UPDATE character_event_streams"))).toBe(false);
    expect(statements.some((statement) => statement.includes("INSERT INTO outbox_events"))).toBe(false);
  });

  it("rejects a payload character that does not own the locked stream before writes", async () => {
    const statements: string[] = [];
    const connection = {
      execute: async (sql: string) => {
        statements.push(sql);
        if (sql.startsWith("SELECT")) {
          return [[{ next_sequence: "1", character_id: uuidToBuffer(expectedCharacterId) }]];
        }
        return [{ affectedRows: 1 }];
      },
    };

    await expect(appendEvent(connection as never, {
      streamId,
      eventType: "bridge.observation.accepted.v1",
      correlationId: "01989c50-0000-7000-8000-000000000604",
      payload: {
        version: 1,
        actionType: "bridge.observation.v1",
        bindingId: "01989c50-0000-7000-8000-000000000605",
        characterId: wrongCharacterId,
        observationKind: "presence",
      },
    }, {
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      random: { bytes: (length) => Buffer.alloc(length), uuidV7: () => "01989c50-0000-7000-8000-000000000606" },
      channelKeys: { getChannelKeys: async () => ({ current: { version: "v1", secret: Buffer.alloc(32, 0x61) } }) },
    })).rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("character_id");
  });

  it("rejects top-level accessors and custom prototypes before reads or SQL", async () => {
    let getterReads = 0;
    let sqlCalled = false;
    const connection = { execute: async () => { sqlCalled = true; return [[]]; } };
    const input = {
      streamId,
      eventType: "bridge.observation.accepted.v1" as const,
      correlationId: "01989c50-0000-7000-8000-000000000607",
      payload: {
        version: 1 as const,
        actionType: "bridge.observation.v1" as const,
        bindingId: "01989c50-0000-7000-8000-000000000608",
        characterId: expectedCharacterId,
        observationKind: "presence" as const,
      },
    };
    Object.defineProperty(input, "streamId", {
      enumerable: true,
      get: () => { getterReads += 1; return getterReads === 1 ? streamId : wrongCharacterId; },
    });
    const dependencies = {
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      random: { bytes: (length: number) => Buffer.alloc(length), uuidV7: () => "01989c50-0000-7000-8000-000000000609" },
      channelKeys: { getChannelKeys: async () => ({ current: { version: "v1", secret: Buffer.alloc(32, 0x61) } }) },
    };
    await expect(appendEvent(connection as never, input, dependencies))
      .rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    expect(getterReads).toBe(0);
    expect(sqlCalled).toBe(false);

    const inherited = Object.assign(Object.create({ secret: "private" }) as object, {
      ...input,
      streamId,
    });
    await expect(appendEvent(connection as never, inherited as never, dependencies))
      .rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    expect(sqlCalled).toBe(false);
  });

  it("rejects a stateful top-level Proxy before field reads or SQL", async () => {
    let reads = 0;
    let sqlCalled = false;
    const connection = {
      execute: async (sql: string) => {
        sqlCalled = true;
        if (sql.startsWith("SELECT")) return [[{ next_sequence: "1", character_id: uuidToBuffer(expectedCharacterId) }]];
        return [{ affectedRows: 1 }];
      },
    };
    const source = {
      streamId,
      eventType: "bridge.observation.accepted.v1" as const,
      correlationId: "01989c50-0000-7000-8000-000000000610",
      payload: {
        version: 1 as const,
        actionType: "bridge.observation.v1" as const,
        bindingId: "01989c50-0000-7000-8000-000000000611",
        characterId: expectedCharacterId,
        observationKind: "presence" as const,
      },
    };
    const input = new Proxy(source, {
      get(target, property, receiver) {
        if (property === "streamId") {
          reads += 1;
          return reads % 2 === 1 ? streamId : wrongCharacterId;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(appendEvent(connection as never, input, {
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      random: { bytes: (length) => Buffer.alloc(length), uuidV7: () => "01989c50-0000-7000-8000-000000000612" },
      channelKeys: { getChannelKeys: async () => ({ current: { version: "v1", secret: Buffer.alloc(32, 0x61) } }) },
    })).rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    expect(reads).toBe(0);
    expect(sqlCalled).toBe(false);
  });

  it("rejects a stateful nested payload Proxy before field reads or SQL", async () => {
    let reads = 0;
    let sqlCalled = false;
    const connection = { execute: async () => { sqlCalled = true; return [[]]; } };
    const payload = new Proxy({
      version: 1 as const,
      actionType: "bridge.observation.v1" as const,
      bindingId: "01989c50-0000-7000-8000-000000000613",
      characterId: expectedCharacterId,
      observationKind: "presence" as const,
    }, {
      get(target, property, receiver) {
        if (property === "characterId") {
          reads += 1;
          return reads % 2 === 1 ? expectedCharacterId : wrongCharacterId;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    await expect(appendEvent(connection as never, {
      streamId,
      eventType: "bridge.observation.accepted.v1",
      correlationId: "01989c50-0000-7000-8000-000000000614",
      payload,
    }, {
      clock: { now: () => new Date("2026-08-04T12:00:00.000Z") },
      random: { bytes: (length) => Buffer.alloc(length), uuidV7: () => "01989c50-0000-7000-8000-000000000615" },
      channelKeys: { getChannelKeys: async () => ({ current: { version: "v1", secret: Buffer.alloc(32, 0x61) } }) },
    })).rejects.toBeInstanceOf(AuthoritativeEventPersistenceError);
    expect(reads).toBe(0);
    expect(sqlCalled).toBe(false);
  });
});
