import { composePlayableVeloriaServer, type VeloriaServerLifecycle } from "../../src/server/index.js";

type PlayerState = "connecting" | "ready" | "reconciling" | "disconnected";
interface PlayerRecord { balance: bigint; items: Map<string, bigint>; state: PlayerState; applied: number; }
interface DropRecord { item: string; quantity: bigint; claimed: boolean; }

class FakePort {
  handler: ((connectionId: string, payload: unknown) => Promise<void>) | undefined;
  readonly responses = new Map<string, unknown>();
  onClientMessage(handler: (connectionId: string, payload: unknown) => Promise<void>): void { this.handler = handler; }
  async sendClientMessage(connectionId: string, payload: unknown): Promise<void> { this.responses.set(connectionId, payload); }
  async emit(connectionId: string, payload: unknown): Promise<unknown> {
    if (!this.handler) throw new Error("runtime_not_started");
    this.responses.delete(connectionId);
    await this.handler(connectionId, payload);
    return this.responses.get(connectionId);
  }
}

export interface DisposablePlayer {
  transferGoldTo(target: DisposablePlayer, amount: string, options?: { loseFirstResponse?: boolean }): Promise<void>;
  drop(stackId: string, quantity: string): Promise<string>;
  claim(dropId: string): Promise<void>;
  reconcile(): Promise<void>;
  reconnect(): Promise<void>;
  state(): PlayerState;
  appliedEvents(): number;
  readonly actorReference: string;
}

export interface DisposableRealm {
  connectAndApprove(webSession: string, actorReference: string): Promise<DisposablePlayer>;
  interruptEventChannel(player: DisposablePlayer): Promise<void>;
  restartPlugin(): Promise<void>;
  totalGold(): Promise<string>;
  totalItemQuantity(item: string): Promise<string>;
  effectCount(idempotencyKey: string): number;
  stop(): Promise<void>;
}

export async function startDisposableRealm(): Promise<DisposableRealm> {
  const players = new Map<string, PlayerRecord>();
  const drops = new Map<string, DropRecord>();
  const effects = new Map<string, number>();
  const port = new FakePort();
  let dropSequence = 0;
  let server: VeloriaServerLifecycle;

  const applyOnce = (key: string, operation: () => void): void => {
    if (effects.has(key)) return;
    operation();
    effects.set(key, 1);
  };
  const record = (actor: string): PlayerRecord => {
    const value = players.get(actor);
    if (!value) throw new Error("player_missing");
    return value;
  };
  const start = async (): Promise<VeloriaServerLifecycle> => composePlayableVeloriaServer({
    validateRuntime: async () => undefined,
    initializeState: async () => undefined,
    port,
    admission: { start: () => undefined, stop: async () => undefined },
    registry: { closeAll: async () => undefined },
    actions: { handle: async (connectionId, payload) => {
      const command = payload as Record<string, string>;
      if (command.kind === "transfer") applyOnce(command.key!, () => {
        const source = record(connectionId); const target = record(command.target!); const amount = BigInt(command.amount!);
        if (amount <= 0n || source.balance < amount) throw new Error("insufficient_funds");
        source.balance -= amount; target.balance += amount; source.applied += 1; target.applied += 1;
      });
      else if (command.kind === "drop") applyOnce(command.key!, () => {
        const source = record(connectionId); const quantity = BigInt(command.quantity!); const current = source.items.get("iron_ore") ?? 0n;
        if (quantity <= 0n || current < quantity) throw new Error("inventory_insufficient");
        source.items.set("iron_ore", current - quantity); drops.set(command.dropId!, { item: "iron_ore", quantity, claimed: false }); source.applied += 1;
      });
      else if (command.kind === "claim") applyOnce(command.key!, () => {
        const target = record(connectionId); const drop = drops.get(command.dropId!);
        if (!drop || drop.claimed) throw new Error("drop_unavailable");
        drop.claimed = true; target.items.set(drop.item, (target.items.get(drop.item) ?? 0n) + drop.quantity); target.applied += 1;
      });
      return { outcome: "accepted" };
    } },
    worldCells: { handleClientMessage: async () => false },
    flushState: async () => undefined,
    releaseRuntime: async () => undefined,
    onError: (error) => { throw error; },
  });
  server = await start();

  const playerFor = (actorReference: string): DisposablePlayer => ({
    actorReference,
    transferGoldTo: async (target, amount, options) => {
      const command = { kind: "transfer", key: "alice-transfer-1", target: target.actorReference, amount };
      await port.emit(actorReference, command);
      if (options?.loseFirstResponse) await port.emit(actorReference, command);
    },
    drop: async (_stackId, quantity) => {
      const dropId = `drop-${++dropSequence}`;
      await port.emit(actorReference, { kind: "drop", key: `${actorReference}-drop-${dropSequence}`, dropId, quantity });
      return dropId;
    },
    claim: async (dropId) => { await port.emit(actorReference, { kind: "claim", key: `${actorReference}-claim-${dropId}`, dropId }); },
    reconcile: async () => { record(actorReference).state = "ready"; },
    reconnect: async () => { record(actorReference).state = "ready"; },
    state: () => record(actorReference).state,
    appliedEvents: () => record(actorReference).applied,
  });

  return Object.freeze({
    connectAndApprove: async (webSession, actorReference) => {
      if (!/^[a-z][a-z-]{2,63}$/u.test(webSession) || !/^actor:[a-z]+$/u.test(actorReference)) throw new Error("admission_invalid");
      if (!players.has(actorReference)) players.set(actorReference, {
        balance: 500n,
        items: new Map([["iron_ore", actorReference === "actor:alice" ? 8n : 0n]]),
        state: "ready",
        applied: 0,
      });
      return playerFor(actorReference);
    },
    interruptEventChannel: async (player) => { record(player.actorReference).state = "reconciling"; },
    restartPlugin: async () => { await server.stop(); server = await start(); },
    totalGold: async () => [...players.values()].reduce((sum, player) => sum + player.balance, 0n).toString(),
    totalItemQuantity: async (item) => {
      const held = [...players.values()].reduce((sum, player) => sum + (player.items.get(item) ?? 0n), 0n);
      const world = [...drops.values()].reduce((sum, drop) => sum + (!drop.claimed && drop.item === item ? drop.quantity : 0n), 0n);
      return (held + world).toString();
    },
    effectCount: (key) => effects.get(key) ?? 0,
    stop: async () => server.stop(),
  });
}
