import { describe, expect, it } from "vitest";
import { appendEvent, AuthoritativeEventPersistenceError } from "../../src/bridge/events/append-event.js";
import { uuidToBuffer } from "../../src/db/uuid.js";

const streamId = "01989c50-0000-7000-8000-000000000601";
const expectedCharacterId = "01989c50-0000-7000-8000-000000000602";
const wrongCharacterId = "01989c50-0000-7000-8000-000000000603";

describe("authoritative event append identity", () => {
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
