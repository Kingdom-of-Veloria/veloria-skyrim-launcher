import type {
  AuthoritativeEventHandler,
  AuthoritativeInventoryState,
  AuthoritativeWalletState,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { FileSequenceTransaction } from "./file-sequence-store.js";

type Event = Parameters<AuthoritativeEventHandler<FileSequenceTransaction>["applyEvent"]>[0];
type Snapshot = Parameters<AuthoritativeEventHandler<FileSequenceTransaction>["applySnapshot"]>[0];

interface InventoryStack {
  readonly stackId: string;
  readonly itemDefinitionId: string;
  readonly quantity: string;
}

interface WorldDrop {
  readonly dropId: string;
  readonly itemDefinitionId: string;
  readonly quantity: string;
  readonly state: "available" | "claimed";
  readonly dropVersion: string;
}

interface SnapshotStack extends InventoryStack {}
type SnapshotPayload =
  | Readonly<{
      snapshotType: "economy.wallet.snapshot.v1";
      characterId: string;
      balanceMinor: string;
      walletVersion: string;
    }>
  | Readonly<{
      snapshotType: "inventory.snapshot.v1";
      characterId: string;
      inventoryVersion: string;
      stacks: readonly SnapshotStack[];
    }>
  | Readonly<{
      snapshotType: "character.state.snapshot.v1";
      characterId: string;
      wallet: Readonly<{ balanceMinor: string; walletVersion: string }>;
      inventory: Readonly<{ inventoryVersion: string; stacks: readonly SnapshotStack[] }>;
    }>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stacks(value: unknown): value is readonly SnapshotStack[] {
  return Array.isArray(value) && value.every((stack) => record(stack)
    && typeof stack.stackId === "string" && typeof stack.itemDefinitionId === "string"
    && typeof stack.quantity === "string");
}

function snapshotPayload(value: unknown): SnapshotPayload {
  if (!record(value) || typeof value.characterId !== "string") throw new Error("authoritative_state_invalid");
  if (value.snapshotType === "economy.wallet.snapshot.v1"
    && typeof value.balanceMinor === "string" && typeof value.walletVersion === "string") return value as unknown as SnapshotPayload;
  if (value.snapshotType === "inventory.snapshot.v1"
    && typeof value.inventoryVersion === "string" && stacks(value.stacks)) return value as unknown as SnapshotPayload;
  if (value.snapshotType === "character.state.snapshot.v1" && record(value.wallet)
    && typeof value.wallet.balanceMinor === "string" && typeof value.wallet.walletVersion === "string"
    && record(value.inventory) && typeof value.inventory.inventoryVersion === "string"
    && stacks(value.inventory.stacks)) return value as unknown as SnapshotPayload;
  throw new Error("authoritative_state_invalid");
}

export class AuthoritativeState implements AuthoritativeEventHandler<FileSequenceTransaction> {
  readonly #stacks = new Map<string, InventoryStack>();
  readonly #drops = new Map<string, WorldDrop>();
  #inventoryVersion = "0";
  #wallet: AuthoritativeWalletState | undefined;

  constructor(private readonly options: {
    connectionId: string;
    characterId: string;
    send(connectionId: string, payload: unknown): Promise<void>;
    deliveryFailed?(error: unknown): void;
    wallet?: AuthoritativeWalletState;
    inventory?: AuthoritativeInventoryState;
  }) {
    if (options.wallet && options.wallet.characterId !== options.characterId) throw new Error("authoritative_state_invalid");
    if (options.inventory && options.inventory.characterId !== options.characterId) throw new Error("authoritative_state_invalid");
    this.#wallet = options.wallet ? Object.freeze({ ...options.wallet }) : undefined;
    if (options.inventory) {
      this.#inventoryVersion = options.inventory.inventoryVersion;
      for (const stack of options.inventory.stacks) this.#stacks.set(stack.stackId, Object.freeze({ ...stack }));
      for (const drop of options.inventory.drops) this.#drops.set(drop.dropId, Object.freeze({ ...drop }));
    }
  }

  async #deliver(payload: unknown): Promise<void> {
    try {
      await this.options.send(this.options.connectionId, payload);
    } catch (error) {
      try { this.options.deliveryFailed?.(error); } catch { /* reporting must not invalidate committed state */ }
    }
  }

  async publishCurrent(): Promise<void> {
    if (this.#wallet) await this.options.send(this.options.connectionId, Object.freeze({
      type: "wallet.confirmed.v1",
      balanceMinor: this.#wallet.balanceMinor,
      walletVersion: this.#wallet.walletVersion,
    }));
    if (this.#inventoryVersion !== "0") await this.options.send(this.options.connectionId, Object.freeze({
      type: "inventory.confirmed.v1",
      inventoryVersion: this.#inventoryVersion,
      stacks: Object.freeze([...this.#stacks.values()].sort((left, right) => left.stackId.localeCompare(right.stackId))),
    }));
    for (const drop of [...this.#drops.values()].sort((left, right) => left.dropId.localeCompare(right.dropId))) {
      await this.options.send(this.options.connectionId, Object.freeze({ type: "drop.confirmed.v1", drop }));
    }
  }

  async applyEvent(event: Event, transaction: FileSequenceTransaction): Promise<void> {
    if (event.payload.characterId !== this.options.characterId) throw new Error("authoritative_state_invalid");
    if (event.eventType === "economy.transfer.committed.v1") {
      const message = Object.freeze({
        type: "wallet.confirmed.v1",
        balanceMinor: event.payload.balanceMinor,
        walletVersion: event.payload.walletVersion,
      });
      transaction.afterCommit(async () => {
        this.#wallet = Object.freeze({
          characterId: this.options.characterId,
          balanceMinor: event.payload.balanceMinor,
          walletVersion: event.payload.walletVersion,
        });
        await this.#deliver(message);
      });
      return;
    }
    if (event.eventType === "inventory.stack.changed.v1") {
      const next = new Map(this.#stacks);
      if (event.payload.quantity === "0") next.delete(event.payload.stackId);
      else next.set(event.payload.stackId, Object.freeze({
        stackId: event.payload.stackId,
        itemDefinitionId: event.payload.itemDefinitionId,
        quantity: event.payload.quantity,
      }));
      const stacks = [...next.values()].sort((left, right) => left.stackId.localeCompare(right.stackId));
      transaction.afterCommit(async () => {
        this.#stacks.clear();
        for (const stack of stacks) this.#stacks.set(stack.stackId, stack);
        this.#inventoryVersion = event.payload.inventoryVersion;
        await this.#deliver(Object.freeze({
          type: "inventory.confirmed.v1",
          inventoryVersion: this.#inventoryVersion,
          stacks: Object.freeze(stacks),
        }));
      });
      return;
    }
    if (event.eventType === "inventory.world-drop.changed.v1") {
      const drop = Object.freeze({
        dropId: event.payload.dropId,
        itemDefinitionId: event.payload.itemDefinitionId,
        quantity: event.payload.quantity,
        state: event.payload.state,
        dropVersion: event.payload.dropVersion,
      });
      transaction.afterCommit(async () => {
        this.#drops.set(drop.dropId, drop);
        await this.#deliver(Object.freeze({ type: "drop.confirmed.v1", drop }));
      });
    }
  }

  async applySnapshot(snapshot: Snapshot, transaction: FileSequenceTransaction): Promise<void> {
    const payload = snapshotPayload(snapshot.payload);
    if (payload.characterId !== this.options.characterId) throw new Error("authoritative_state_invalid");
    if (payload.snapshotType === "economy.wallet.snapshot.v1") {
      transaction.afterCommit(async () => {
        this.#wallet = Object.freeze({
          characterId: this.options.characterId,
          balanceMinor: payload.balanceMinor,
          walletVersion: payload.walletVersion,
        });
        await this.#deliver(Object.freeze({
          type: "wallet.confirmed.v1",
          balanceMinor: payload.balanceMinor,
          walletVersion: payload.walletVersion,
        }));
      });
      return;
    }
    const inventory = payload.snapshotType === "character.state.snapshot.v1" ? payload.inventory : payload;
    const stacks = inventory.stacks.map((stack) => Object.freeze({ ...stack }));
    const inventoryVersion = inventory.inventoryVersion;
    transaction.afterCommit(async () => {
      this.#stacks.clear();
      for (const stack of stacks) this.#stacks.set(stack.stackId, stack);
      this.#inventoryVersion = inventoryVersion;
      if (payload.snapshotType === "character.state.snapshot.v1") {
        this.#wallet = Object.freeze({
          characterId: this.options.characterId,
          balanceMinor: payload.wallet.balanceMinor,
          walletVersion: payload.wallet.walletVersion,
        });
        await this.#deliver(Object.freeze({
          type: "wallet.confirmed.v1",
          balanceMinor: payload.wallet.balanceMinor,
          walletVersion: payload.wallet.walletVersion,
        }));
      }
      await this.#deliver(Object.freeze({
        type: "inventory.confirmed.v1",
        inventoryVersion,
        stacks: Object.freeze(stacks),
      }));
    });
  }
}
