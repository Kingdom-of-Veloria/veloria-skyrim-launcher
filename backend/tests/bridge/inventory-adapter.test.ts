import { describe, expect, it } from "vitest";
import { signAuthoritativeEventV1, type ChannelKeyProvider } from "../../src/bridge/events/event-mac.js";
import { signSnapshotV1 } from "../../src/bridge/events/snapshot-provider.js";
import {
  EventApplier,
  RetainedAuthoritativeInventory,
  RetainedAuthoritativeWallet,
} from "../../src/reference-skymp-adapter/event-applier.js";
import type {
  AuthoritativeEventHandler,
  DurableSequenceStore,
  DurableStreamPosition,
  PendingActionRecord,
  PendingActionStore,
  ReferenceEventConnection,
  ReferenceEventTransport,
  ReferenceHttpRequest,
  ReferenceHttpResponse,
  ReferenceHttpTransport,
} from "../../src/reference-skymp-adapter/index.js";
import { createReferenceSkyMpAdapter } from "../../src/reference-skymp-adapter/index.js";

const serverId = "019b0000-0000-7000-8000-000000000301";
const bindingId = "019b0000-0000-7000-8000-000000000302";
const characterId = "019b0000-0000-7000-8000-000000000303";
const streamId = "019b0000-0000-7000-8000-000000000304";
const stackId = "019b0000-0000-7000-8000-000000000305";
const dropId = "019b0000-0000-7000-8000-000000000306";
const itemDefinitionId = "019b0000-0000-7000-8000-000000000307";
const now = new Date("2026-08-05T12:00:00.000Z");
const channelKeys: ChannelKeyProvider = {
  getChannelKeys: async () => ({ current: { version: "inventory-v1", secret: Buffer.alloc(32, 0x49) } }),
};

class Http implements ReferenceHttpTransport {
  readonly requests: ReferenceHttpRequest[] = [];
  readonly responses: ReferenceHttpResponse[] = [];
  async request(request: ReferenceHttpRequest): Promise<ReferenceHttpResponse> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error("unexpected_http_request");
    return response;
  }
}

class Pending implements PendingActionStore {
  readonly records = new Map<string, PendingActionRecord>();
  async save(record: PendingActionRecord) { this.records.set(record.handle, { ...record, exactBody: Buffer.from(record.exactBody) }); }
  async load(handle: string) { const record = this.records.get(handle); return record ? { ...record, exactBody: Buffer.from(record.exactBody) } : undefined; }
  async delete(handle: string) { this.records.delete(handle); }
}

class Durable implements DurableSequenceStore {
  position: DurableStreamPosition = { sequence: "0" };
  async load() { return this.position; }
  async transact<TResult>(_streamId: string, operation: (transaction: undefined, current: DurableStreamPosition) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>) {
    const outcome = await operation(undefined, this.position);
    if (outcome.appliedPosition) this.position = outcome.appliedPosition;
    return outcome.result;
  }
}

class Connection implements ReferenceEventConnection {
  readonly sent: string[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  constructor(readonly onFrame: (frame: string) => void | Promise<void>) {}
  async send(frame: string) { this.sent.push(frame); }
  async close(code?: number, reason?: string) { this.closes.push({ code, reason }); }
  async emit(value: unknown) { await this.onFrame(JSON.stringify(value)); }
}

class Events implements ReferenceEventTransport {
  connection?: Connection;
  async connect(input: { onFrame(frame: string): void | Promise<void> }) {
    this.connection = new Connection(input.onFrame);
    return this.connection;
  }
}

function response(statusCode: number, value: unknown): ReferenceHttpResponse {
  return { statusCode, body: Buffer.from(JSON.stringify(value)) };
}

function harness() {
  const http = new Http();
  const pendingActions = new Pending();
  const events = new Events();
  const durableStore = new Durable();
  let nextId = 400;
  const client = createReferenceSkyMpAdapter({
    serverId,
    keyVersion: "v1",
    requestSecret: Buffer.alloc(32, 0x41),
    channelKeys,
    http,
    events,
    durableStore,
    pendingActions,
    clock: { now: () => new Date(now) },
    random: {
      nonce: () => `inventory-adapter-nonce-${nextId++}`,
      uuidV7: () => `019b0000-0000-7000-8000-${String(nextId++).padStart(12, "0")}`,
    },
  });
  return { client, http, pendingActions, events };
}

function admission() {
  return { bindingId, character: { id: characterId, displayName: "Inventory Tester" }, expiresAt: "2026-08-05T12:05:00.000Z", eventStreamId: streamId };
}

const handler: AuthoritativeEventHandler = {
  async applyEvent() {},
  async applySnapshot() {},
};

describe("public binding-scoped inventory adapter", () => {
  it("prepares backend-issued references without speculative inventory mutation and rejects cloned bindings", async () => {
    const { client, http, pendingActions } = harness();
    http.responses.push(response(200, admission()));
    const binding = await client.admit(Buffer.alloc(32, 0x51).toString("base64url"), "actor:inventory-test");
    const inventory = client.inventory(binding);

    const prepared = await inventory.prepareDrop({ stackId, worldInstance: "world:test:one", quantity: "2" });
    expect(client.inventoryState(binding.bindingId)).toBeUndefined();
    const stored = pendingActions.records.get(prepared.handle)!;
    const envelope = JSON.parse(Buffer.from(stored.exactBody).toString("utf8")) as Record<string, unknown>;
    expect(envelope).not.toHaveProperty("characterId");
    expect(envelope).not.toHaveProperty("serverId");
    expect(envelope).toMatchObject({ bindingId, actionType: "inventory.drop.v1", targets: [{ type: "entity", reference: stackId }] });
    expect(() => client.inventory({ ...binding })).toThrow("binding_not_found");

    http.responses.push(response(200, {
      version: 1, code: "accepted", actionType: "inventory.drop.v1", actionVersion: 1,
      correlationId: stored.correlationId,
      result: {
        mutationId: "019b0000-0000-7000-8000-000000000501",
        dropId, itemDefinitionId, quantity: "2", remainingQuantity: "3", inventoryVersion: "2",
      },
    }));
    await expect(inventory.submitDrop(prepared)).resolves.toMatchObject({ code: "accepted" });
    expect(client.inventoryState(binding.bindingId)).toBeUndefined();
  });

  it("applies signed absolute stack/drop events once and leaves state unchanged after tampering", async () => {
    const { client, http, events } = harness();
    http.responses.push(response(200, admission()));
    const binding = await client.admit(Buffer.alloc(32, 0x51).toString("base64url"), "actor:inventory-test");
    http.responses.push(response(201, {
      credential: Buffer.alloc(32, 0x52).toString("base64url"),
      expiresAt: "2026-08-05T12:01:00.000Z",
      scopes: ["events:read", "events:ack"],
    }));
    await client.connectEvents(binding, handler);
    const stackEvent = await signAuthoritativeEventV1({
      eventId: "019b0000-0000-7000-8000-000000000601", streamId, sequence: "1", schemaVersion: 1,
      eventType: "inventory.stack.changed.v1", createdAt: now.toISOString(),
      payload: {
        version: 1, actionType: "inventory.claim-drop.v1", aggregateVersion: "1", characterId,
        stackId, itemDefinitionId, quantity: "5", inventoryVersion: "2",
      },
    }, channelKeys);
    const dropEvent = await signAuthoritativeEventV1({
      eventId: "019b0000-0000-7000-8000-000000000602", streamId, sequence: "2", schemaVersion: 1,
      eventType: "inventory.world-drop.changed.v1", createdAt: now.toISOString(),
      payload: {
        version: 1, actionType: "inventory.drop.v1", aggregateVersion: "2", characterId,
        dropId, itemDefinitionId, quantity: "2", state: "available", dropVersion: "1",
      },
    }, channelKeys);

    await events.connection!.emit({ type: "event", version: 1, event: stackEvent });
    await events.connection!.emit({ type: "event", version: 1, event: dropEvent });
    expect(client.inventoryState(binding.bindingId)).toEqual({
      characterId,
      inventoryVersion: "2",
      stacks: [{ stackId, itemDefinitionId, quantity: "5" }],
      drops: [{ dropId, itemDefinitionId, quantity: "2", state: "available", dropVersion: "1" }],
    });

    await events.connection!.emit({ type: "event", version: 1, event: dropEvent });
    expect(client.inventoryState(binding.bindingId)?.drops).toHaveLength(1);
    await events.connection!.emit({
      type: "event", version: 1,
      event: { ...dropEvent, sequence: "3", payload: { ...dropEvent.payload, aggregateVersion: "3", state: "claimed" } },
    });
    expect(client.inventoryState(binding.bindingId)?.drops[0]?.state).toBe("available");
    expect(events.connection!.closes).toEqual([{ code: 1008, reason: "authoritative_event_invalid" }]);
  });

  it("replaces inventory stacks from a verified absolute snapshot and rejects signed noncanonical ordering", async () => {
    const durable = new Durable();
    const inventory = new RetainedAuthoritativeInventory(characterId);
    const applier = new EventApplier({ channelKeys, durableStore: durable, handler, inventory });
    const payload = {
      version: 1 as const,
      snapshotType: "inventory.snapshot.v1" as const,
      characterId,
      inventoryVersion: "5",
      stacks: [
        { stackId, itemDefinitionId, quantity: "9" },
        {
          stackId: "019b0000-0000-7000-8000-000000000308",
          itemDefinitionId: "019b0000-0000-7000-8000-000000000309",
          quantity: "1",
        },
      ],
      streamSequence: "4",
      generatedAt: now.toISOString(),
    };
    const snapshot = await signSnapshotV1({
      schemaVersion: 1, streamId, throughSequence: "4", aggregateVersion: "4", payload,
    }, channelKeys);

    await expect(applier.applySnapshot(snapshot, streamId)).resolves.toBe("applied");
    expect(inventory.current()).toMatchObject({ characterId, inventoryVersion: "5", stacks: payload.stacks });

    const noncanonical = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "5",
      aggregateVersion: "5",
      payload: { ...payload, streamSequence: "5", stacks: [...payload.stacks].reverse() },
    }, channelKeys);
    await expect(applier.applySnapshot(noncanonical, streamId)).rejects.toThrow("snapshot_invalid");
    expect(inventory.current()).toMatchObject({ inventoryVersion: "5", stacks: payload.stacks });
  });

  it("restores wallet and inventory atomically from one verified recovery boundary", async () => {
    const durable = new Durable();
    const wallet = new RetainedAuthoritativeWallet(characterId);
    const inventory = new RetainedAuthoritativeInventory(characterId);
    const applier = new EventApplier({ channelKeys, durableStore: durable, handler, wallet, inventory });
    const payload = {
      version: 1 as const,
      snapshotType: "character.state.snapshot.v1" as const,
      characterId,
      wallet: { balanceMinor: "2500", walletVersion: "3" },
      inventory: {
        inventoryVersion: "5",
        stacks: [{ stackId, itemDefinitionId, quantity: "9" }],
      },
      streamSequence: "4",
      generatedAt: now.toISOString(),
    };
    const snapshot = await signSnapshotV1({
      schemaVersion: 1,
      streamId,
      throughSequence: "4",
      aggregateVersion: "4",
      payload,
    }, channelKeys);

    await expect(applier.applySnapshot(snapshot, streamId)).resolves.toBe("applied");
    expect(wallet.current()).toEqual({ characterId, balanceMinor: "2500", walletVersion: "3" });
    expect(inventory.current()).toEqual({
      characterId,
      inventoryVersion: "5",
      stacks: [{ stackId, itemDefinitionId, quantity: "9" }],
      drops: [],
    });
    expect(durable.position).toMatchObject({ sequence: "4" });
  });
});
