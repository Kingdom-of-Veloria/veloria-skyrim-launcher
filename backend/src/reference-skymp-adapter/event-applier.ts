import { createHash } from "node:crypto";
import type { AuthoritativeEvent } from "../bridge/events/event-contract.js";
import {
  verifyAuthoritativeEventV1,
  verifyAuthoritativeEventV2,
  type ChannelKeyProvider,
} from "../bridge/events/event-mac.js";
import { SnapshotMacVerifier, type SnapshotEnvelopeV1 } from "../bridge/events/snapshot-provider.js";
import { stableJsonBytes } from "../bridge/protocol/action-result.js";
import { isEconomyWalletSnapshotV1 } from "../bridge/events/economy-wallet-snapshot.js";
import {
  isCharacterStateSnapshotV1,
  isInventorySnapshotV1,
  type InventorySnapshotV1,
} from "../bridge/events/inventory-snapshot.js";

const maximumSequence = 18_446_744_073_709_551_615n;
const sequencePattern = /^(0|[1-9][0-9]{0,19})$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface DurableSequenceStore<TTransaction = unknown> {
  load(streamId: string): Promise<DurableStreamPosition | undefined>;
  transact<TResult>(
    streamId: string,
    operation: (
      transaction: TTransaction,
      currentPosition: DurableStreamPosition,
    ) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>,
  ): Promise<TResult>;
}

export interface DurableStreamPosition {
  sequence: string;
  identitySha256?: string;
}

export interface AuthoritativeEventHandler<TTransaction = unknown> {
  applyEvent(event: AuthoritativeEvent, transaction: TTransaction): Promise<void>;
  applySnapshot(snapshot: SnapshotEnvelopeV1, transaction: TTransaction): Promise<void>;
}

export type EventApplication =
  | { outcome: "applied" | "duplicate"; sequence: string }
  | { outcome: "gap"; expectedSequence: string };

export interface AuthoritativeWalletState {
  characterId: string;
  balanceMinor: string;
  walletVersion: string;
}

export type WalletReconciliation = "applied" | "duplicate" | "ignored";

export interface AuthoritativeInventoryStackState {
  stackId: string;
  itemDefinitionId: string;
  quantity: string;
}

export interface AuthoritativeWorldDropState {
  dropId: string;
  itemDefinitionId: string;
  quantity: string;
  state: "available" | "claimed";
  dropVersion: string;
}

export interface AuthoritativeInventoryState {
  characterId: string;
  inventoryVersion: string;
  stacks: readonly AuthoritativeInventoryStackState[];
  drops: readonly AuthoritativeWorldDropState[];
}

type InventoryReconciliation = "applied" | "duplicate" | "ignored";

function walletVersion(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!/^[1-9][0-9]{0,19}$/u.test(value) || parsed > maximumSequence || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch { throw new Error("wallet_state_invalid"); }
}

function walletBalance(value: string): bigint {
  try {
    const parsed = BigInt(value);
    if (!/^(0|[1-9][0-9]{0,18})$/u.test(value) || parsed > 9_223_372_036_854_775_807n
      || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch { throw new Error("wallet_state_invalid"); }
}

export function reconcileAuthoritativeWalletState(
  current: AuthoritativeWalletState | undefined,
  incoming: AuthoritativeWalletState,
): { outcome: WalletReconciliation; state: AuthoritativeWalletState | undefined } {
  if (!uuidPattern.test(incoming.characterId) || (current && !uuidPattern.test(current.characterId))) {
    throw new Error("wallet_character_invalid");
  }
  walletBalance(incoming.balanceMinor);
  const incomingVersion = walletVersion(incoming.walletVersion);
  if (!current) return { outcome: "applied", state: Object.freeze({ ...incoming }) };
  if (current.characterId !== incoming.characterId) throw new Error("wallet_character_invalid");
  walletBalance(current.balanceMinor);
  const currentVersion = walletVersion(current.walletVersion);
  if (incomingVersion < currentVersion) return { outcome: "ignored", state: current };
  if (incomingVersion === currentVersion) {
    if (incoming.balanceMinor !== current.balanceMinor) throw new Error("wallet_state_conflict");
    return { outcome: "duplicate", state: current };
  }
  return { outcome: "applied", state: Object.freeze({ ...incoming }) };
}

export class RetainedAuthoritativeWallet {
  #state: AuthoritativeWalletState | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(readonly characterId: string) {
    if (!uuidPattern.test(characterId)) throw new Error("wallet_character_invalid");
  }

  current(): AuthoritativeWalletState | undefined {
    return this.#state ? Object.freeze({ ...this.#state }) : undefined;
  }

  async runExclusive<TResult>(
    operation: (current: AuthoritativeWalletState | undefined) => Promise<{
      result: TResult;
      next?: AuthoritativeWalletState;
    }>,
  ): Promise<TResult> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const completed = await operation(this.#state);
      if (completed.next) this.#state = Object.freeze({ ...completed.next });
      return completed.result;
    } finally { release(); }
  }

  async reconcile(incoming: AuthoritativeWalletState): Promise<WalletReconciliation> {
    if (incoming.characterId !== this.characterId) throw new Error("wallet_character_invalid");
    return await this.runExclusive(async (current) => {
      const reconciled = reconcileAuthoritativeWalletState(current, incoming);
      return { result: reconciled.outcome, ...(reconciled.state ? { next: reconciled.state } : {}) };
    });
  }
}

function immutableInventoryState(state: AuthoritativeInventoryState): AuthoritativeInventoryState {
  return Object.freeze({
    characterId: state.characterId,
    inventoryVersion: state.inventoryVersion,
    stacks: Object.freeze(state.stacks.map((stack) => Object.freeze({ ...stack }))),
    drops: Object.freeze(state.drops.map((drop) => Object.freeze({ ...drop }))),
  });
}

function canonicalInventoryQuantity(value: string, allowZero: boolean): bigint {
  try {
    const parsed = BigInt(value);
    if (!/^(0|[1-9][0-9]{0,18})$/u.test(value) || parsed > 9_223_372_036_854_775_807n
      || (!allowZero && parsed === 0n) || parsed.toString() !== value) throw new Error();
    return parsed;
  } catch { throw new Error("inventory_state_invalid"); }
}

function compareUuid(left: string, right: string): number {
  if (!uuidPattern.test(left) || !uuidPattern.test(right)) throw new Error("inventory_state_invalid");
  return Buffer.compare(Buffer.from(left.replaceAll("-", ""), "hex"), Buffer.from(right.replaceAll("-", ""), "hex"));
}

function inventoryStatesEqual(left: AuthoritativeInventoryState, right: AuthoritativeInventoryState): boolean {
  return canonicalIdentity(left) === canonicalIdentity(right);
}

function reconcileInventoryEventState(
  current: AuthoritativeInventoryState | undefined,
  event: AuthoritativeEvent,
  expectedCharacterId: string,
): { outcome: InventoryReconciliation; state: AuthoritativeInventoryState | undefined } {
  if (event.eventType !== "inventory.stack.changed.v1" && event.eventType !== "inventory.world-drop.changed.v1") {
    return { outcome: "ignored", state: current };
  }
  if (event.payload.characterId !== expectedCharacterId) throw new Error("inventory_character_invalid");
  if (event.eventType === "inventory.stack.changed.v1") {
    const incomingVersion = walletVersion(event.payload.inventoryVersion);
    canonicalInventoryQuantity(event.payload.quantity, true);
    const stacks = new Map((current?.stacks ?? []).map((stack) => [stack.stackId, stack]));
    const existing = stacks.get(event.payload.stackId);
    if (current) {
      const currentVersion = walletVersion(current.inventoryVersion);
      if (incomingVersion < currentVersion) return { outcome: "ignored", state: current };
      if (incomingVersion === currentVersion) {
        const matches = event.payload.quantity === "0"
          ? existing === undefined
          : existing?.itemDefinitionId === event.payload.itemDefinitionId && existing.quantity === event.payload.quantity;
        if (!matches) throw new Error("inventory_state_conflict");
        return { outcome: "duplicate", state: current };
      }
      if (incomingVersion !== currentVersion + 1n) throw new Error("inventory_state_gap");
    }
    if (event.payload.quantity === "0") stacks.delete(event.payload.stackId);
    else stacks.set(event.payload.stackId, Object.freeze({
      stackId: event.payload.stackId,
      itemDefinitionId: event.payload.itemDefinitionId,
      quantity: event.payload.quantity,
    }));
    const state = immutableInventoryState({
      characterId: expectedCharacterId,
      inventoryVersion: event.payload.inventoryVersion,
      stacks: [...stacks.values()].sort((left, right) => compareUuid(left.stackId, right.stackId)),
      drops: current?.drops ?? [],
    });
    return { outcome: "applied", state };
  }
  canonicalInventoryQuantity(event.payload.quantity, false);
  const drops = new Map((current?.drops ?? []).map((drop) => [drop.dropId, drop]));
  const existing = drops.get(event.payload.dropId);
  const incomingVersion = walletVersion(event.payload.dropVersion);
  if (existing) {
    const currentVersion = walletVersion(existing.dropVersion);
    if (incomingVersion < currentVersion) return { outcome: "ignored", state: current };
    if (incomingVersion === currentVersion) {
      if (existing.itemDefinitionId !== event.payload.itemDefinitionId || existing.quantity !== event.payload.quantity
        || existing.state !== event.payload.state) throw new Error("inventory_state_conflict");
      return { outcome: "duplicate", state: current };
    }
    if (incomingVersion !== currentVersion + 1n || existing.state === "claimed") throw new Error("inventory_state_gap");
  }
  if (!current) throw new Error("inventory_state_gap");
  drops.set(event.payload.dropId, Object.freeze({
    dropId: event.payload.dropId,
    itemDefinitionId: event.payload.itemDefinitionId,
    quantity: event.payload.quantity,
    state: event.payload.state,
    dropVersion: event.payload.dropVersion,
  }));
  return {
    outcome: "applied",
    state: immutableInventoryState({ ...current, drops: [...drops.values()].sort((left, right) => compareUuid(left.dropId, right.dropId)) }),
  };
}

function reconcileInventorySnapshotState(
  current: AuthoritativeInventoryState | undefined,
  snapshot: InventorySnapshotV1,
  expectedCharacterId: string,
): { outcome: InventoryReconciliation; state: AuthoritativeInventoryState | undefined } {
  if (snapshot.characterId !== expectedCharacterId) throw new Error("inventory_character_invalid");
  const incomingVersion = walletVersion(snapshot.inventoryVersion);
  const incoming = immutableInventoryState({
    characterId: expectedCharacterId,
    inventoryVersion: snapshot.inventoryVersion,
    stacks: snapshot.stacks,
    drops: current?.drops ?? [],
  });
  if (!current) return { outcome: "applied", state: incoming };
  const currentVersion = walletVersion(current.inventoryVersion);
  if (incomingVersion < currentVersion) return { outcome: "ignored", state: current };
  if (incomingVersion === currentVersion) {
    if (!inventoryStatesEqual(current, incoming)) throw new Error("inventory_state_conflict");
    return { outcome: "duplicate", state: current };
  }
  return { outcome: "applied", state: incoming };
}

export class RetainedAuthoritativeInventory {
  #state: AuthoritativeInventoryState | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(readonly characterId: string) {
    if (!uuidPattern.test(characterId)) throw new Error("inventory_character_invalid");
  }

  current(): AuthoritativeInventoryState | undefined {
    return this.#state ? immutableInventoryState(this.#state) : undefined;
  }

  async runExclusive<TResult>(operation: (current: AuthoritativeInventoryState | undefined) => Promise<{
    result: TResult;
    next?: AuthoritativeInventoryState;
  }>): Promise<TResult> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const completed = await operation(this.#state);
      if (completed.next) this.#state = immutableInventoryState(completed.next);
      return completed.result;
    } finally { release(); }
  }
}

function sequence(value: string, allowZero = true): bigint {
  try {
    const parsed = BigInt(value);
    if (!sequencePattern.test(value) || parsed > maximumSequence || parsed.toString() !== value
      || (!allowZero && parsed === 0n)) throw new Error();
    return parsed;
  } catch {
    throw new Error("authoritative_event_invalid");
  }
}

function exactSnapshot(value: unknown): value is SnapshotEnvelopeV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = ["schemaVersion", "streamId", "throughSequence", "aggregateVersion", "payload", "payloadSha256", "mac"];
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key))
    && record.schemaVersion === 1 && typeof record.streamId === "string" && uuidPattern.test(record.streamId)
    && typeof record.throughSequence === "string" && typeof record.aggregateVersion === "string"
    && typeof record.payload === "object" && record.payload !== null && !Array.isArray(record.payload)
    && typeof record.payloadSha256 === "string" && /^[0-9a-f]{64}$/u.test(record.payloadSha256)
    && typeof record.mac === "string" && /^[A-Za-z0-9_-]{43}$/u.test(record.mac);
}

function canonicalIdentity(value: unknown): string {
  try { return createHash("sha256").update(stableJsonBytes(value)).digest("hex"); } catch {
    throw new Error("authoritative_event_invalid");
  }
}

export class EventApplier<TTransaction = unknown> {
  readonly #snapshotVerifier: SnapshotMacVerifier;

  constructor(private readonly options: {
    channelKeys: ChannelKeyProvider;
    durableStore: DurableSequenceStore<TTransaction>;
    handler: AuthoritativeEventHandler<TTransaction>;
    wallet?: RetainedAuthoritativeWallet;
    inventory?: RetainedAuthoritativeInventory;
  }) {
    this.#snapshotVerifier = new SnapshotMacVerifier(options.channelKeys);
  }

  async expectedSequence(streamId: string): Promise<string> {
    return (sequence((await this.options.durableStore.load(streamId))?.sequence ?? "0") + 1n).toString();
  }

  async applyEvent(event: AuthoritativeEvent): Promise<EventApplication> {
    const verified = event.schemaVersion === 1
      ? await verifyAuthoritativeEventV1(event, this.options.channelKeys)
      : event.schemaVersion === 2
        ? await verifyAuthoritativeEventV2(event, this.options.channelKeys)
        : false;
    if (!verified) throw new Error("authoritative_event_invalid");
    if (this.options.wallet && event.payload.characterId !== this.options.wallet.characterId) {
      throw new Error("authoritative_event_invalid");
    }
    if (this.options.inventory && event.payload.characterId !== this.options.inventory.characterId) {
      throw new Error("authoritative_event_invalid");
    }
    const incoming = sequence(event.sequence, false);
    const identitySha256 = canonicalIdentity(event);
    const apply = async (walletState: AuthoritativeWalletState | undefined, inventoryState: AuthoritativeInventoryState | undefined) => {
      let nextWallet: AuthoritativeWalletState | undefined;
      let nextInventory: AuthoritativeInventoryState | undefined;
      const result = await this.options.durableStore.transact<EventApplication>(event.streamId, async (transaction, currentPosition) => {
        const current = sequence(currentPosition.sequence);
        if (incoming < current) throw new Error("authoritative_event_invalid");
        if (incoming === current) {
          if (currentPosition.identitySha256 !== identitySha256) throw new Error("authoritative_event_invalid");
          return { result: { outcome: "duplicate", sequence: event.sequence } as const };
        }
        if (incoming !== current + 1n) {
          return { result: { outcome: "gap", expectedSequence: (current + 1n).toString() } as const };
        }
        if (event.eventType === "economy.transfer.committed.v1") {
          try {
            nextWallet = reconcileAuthoritativeWalletState(walletState, {
              characterId: event.payload.characterId,
              balanceMinor: event.payload.balanceMinor,
              walletVersion: event.payload.walletVersion,
            }).state;
          } catch { throw new Error("authoritative_event_invalid"); }
        }
        if (event.eventType === "inventory.stack.changed.v1" || event.eventType === "inventory.world-drop.changed.v1") {
          try { nextInventory = reconcileInventoryEventState(inventoryState, event, this.options.inventory?.characterId ?? event.payload.characterId).state; }
          catch { throw new Error("authoritative_event_invalid"); }
        }
        await this.options.handler.applyEvent(event, transaction);
        return {
          result: { outcome: "applied", sequence: event.sequence } as const,
          appliedPosition: { sequence: event.sequence, identitySha256 },
        };
      });
      return { result, nextWallet, nextInventory };
    };
    const withInventory = async (walletState: AuthoritativeWalletState | undefined) => {
      if (!this.options.inventory) return await apply(walletState, undefined);
      return await this.options.inventory.runExclusive(async (inventoryState) => {
        const completed = await apply(walletState, inventoryState);
        return { result: completed, ...(completed.nextInventory ? { next: completed.nextInventory } : {}) };
      });
    };
    if (!this.options.wallet) return (await withInventory(undefined)).result;
    return await this.options.wallet.runExclusive(async (walletState) => {
      const completed = await withInventory(walletState);
      return { result: completed.result, ...(completed.nextWallet ? { next: completed.nextWallet } : {}) };
    });
  }

  async applySnapshot(value: unknown, expectedStreamId: string): Promise<"applied" | "duplicate"> {
    if (!exactSnapshot(value) || value.streamId !== expectedStreamId) throw new Error("snapshot_invalid");
    const through = sequence(value.throughSequence);
    if (through !== sequence(value.aggregateVersion)
      || createHash("sha256").update(stableJsonBytes(value.payload)).digest("hex") !== value.payloadSha256
      || !await this.#snapshotVerifier.verify(value)) throw new Error("snapshot_invalid");
    const economySnapshot = (value.payload as { snapshotType?: unknown }).snapshotType === "economy.wallet.snapshot.v1"
      ? value.payload : undefined;
    const inventorySnapshot = (value.payload as { snapshotType?: unknown }).snapshotType === "inventory.snapshot.v1"
      ? value.payload : undefined;
    const characterSnapshot = (value.payload as { snapshotType?: unknown }).snapshotType === "character.state.snapshot.v1"
      ? value.payload : undefined;
    if (economySnapshot !== undefined && (!isEconomyWalletSnapshotV1(economySnapshot)
      || economySnapshot.streamSequence !== value.throughSequence
      || economySnapshot.streamSequence !== value.aggregateVersion
      || (this.options.wallet && economySnapshot.characterId !== this.options.wallet.characterId))) {
      throw new Error("snapshot_invalid");
    }
    if (inventorySnapshot !== undefined && (!isInventorySnapshotV1(inventorySnapshot)
      || inventorySnapshot.streamSequence !== value.throughSequence
      || inventorySnapshot.streamSequence !== value.aggregateVersion
      || (this.options.inventory && inventorySnapshot.characterId !== this.options.inventory.characterId))) {
      throw new Error("snapshot_invalid");
    }
    if (characterSnapshot !== undefined && (!isCharacterStateSnapshotV1(characterSnapshot)
      || characterSnapshot.streamSequence !== value.throughSequence
      || characterSnapshot.streamSequence !== value.aggregateVersion
      || (this.options.wallet && characterSnapshot.characterId !== this.options.wallet.characterId)
      || (this.options.inventory && characterSnapshot.characterId !== this.options.inventory.characterId))) {
      throw new Error("snapshot_invalid");
    }
    if (this.options.wallet && this.options.inventory && characterSnapshot === undefined) {
      throw new Error("snapshot_invalid");
    }
    if ((this.options.wallet || this.options.inventory) && economySnapshot === undefined
      && inventorySnapshot === undefined && characterSnapshot === undefined) {
      throw new Error("snapshot_invalid");
    }
    const identitySha256 = canonicalIdentity(value);
    const apply = async (walletState: AuthoritativeWalletState | undefined, inventoryState: AuthoritativeInventoryState | undefined) => {
      let nextWallet: AuthoritativeWalletState | undefined;
      let nextInventory: AuthoritativeInventoryState | undefined;
      const result = await this.options.durableStore.transact<"applied" | "duplicate">(
        value.streamId,
        async (transaction, currentPosition) => {
          const current = sequence(currentPosition.sequence);
          if (through < current) throw new Error("snapshot_invalid");
          if (through === current) {
            if (currentPosition.identitySha256 !== identitySha256) throw new Error("snapshot_invalid");
            return { result: "duplicate" as const };
          }
          if (economySnapshot && isEconomyWalletSnapshotV1(economySnapshot)) {
            try {
              nextWallet = reconcileAuthoritativeWalletState(walletState, {
                characterId: economySnapshot.characterId,
                balanceMinor: economySnapshot.balanceMinor,
                walletVersion: economySnapshot.walletVersion,
              }).state;
            } catch { throw new Error("snapshot_invalid"); }
          }
          if (inventorySnapshot && isInventorySnapshotV1(inventorySnapshot) && this.options.inventory) {
            try { nextInventory = reconcileInventorySnapshotState(inventoryState, inventorySnapshot, this.options.inventory.characterId).state; }
            catch { throw new Error("snapshot_invalid"); }
          }
          if (characterSnapshot && isCharacterStateSnapshotV1(characterSnapshot)) {
            try {
              nextWallet = reconcileAuthoritativeWalletState(walletState, {
                characterId: characterSnapshot.characterId,
                balanceMinor: characterSnapshot.wallet.balanceMinor,
                walletVersion: characterSnapshot.wallet.walletVersion,
              }).state;
              if (this.options.inventory) {
                nextInventory = reconcileInventorySnapshotState(inventoryState, {
                  version: 1,
                  snapshotType: "inventory.snapshot.v1",
                  characterId: characterSnapshot.characterId,
                  inventoryVersion: characterSnapshot.inventory.inventoryVersion,
                  stacks: characterSnapshot.inventory.stacks,
                  streamSequence: characterSnapshot.streamSequence,
                  generatedAt: characterSnapshot.generatedAt,
                }, this.options.inventory.characterId).state;
              }
            } catch { throw new Error("snapshot_invalid"); }
          }
          await this.options.handler.applySnapshot(value, transaction);
          return {
            result: "applied" as const,
            appliedPosition: { sequence: value.throughSequence, identitySha256 },
          };
        },
      );
      return { result, nextWallet, nextInventory };
    };
    const withInventory = async (walletState: AuthoritativeWalletState | undefined) => {
      if (!this.options.inventory) return await apply(walletState, undefined);
      return await this.options.inventory.runExclusive(async (inventoryState) => {
        const completed = await apply(walletState, inventoryState);
        return { result: completed, ...(completed.nextInventory ? { next: completed.nextInventory } : {}) };
      });
    };
    if (!this.options.wallet) return (await withInventory(undefined)).result;
    return await this.options.wallet.runExclusive(async (walletState) => {
      const completed = await withInventory(walletState);
      return { result: completed.result, ...(completed.nextWallet ? { next: completed.nextWallet } : {}) };
    });
  }
}
