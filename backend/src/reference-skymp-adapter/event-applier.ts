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
    const incoming = sequence(event.sequence, false);
    const identitySha256 = canonicalIdentity(event);
    const apply = async (walletState: AuthoritativeWalletState | undefined) => {
      let nextWallet: AuthoritativeWalletState | undefined;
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
        await this.options.handler.applyEvent(event, transaction);
        return {
          result: { outcome: "applied", sequence: event.sequence } as const,
          appliedPosition: { sequence: event.sequence, identitySha256 },
        };
      });
      return { result, ...(nextWallet ? { next: nextWallet } : {}) };
    };
    return this.options.wallet
      ? await this.options.wallet.runExclusive(apply)
      : (await apply(undefined)).result;
  }

  async applySnapshot(value: unknown, expectedStreamId: string): Promise<"applied" | "duplicate"> {
    if (!exactSnapshot(value) || value.streamId !== expectedStreamId) throw new Error("snapshot_invalid");
    const through = sequence(value.throughSequence);
    if (through !== sequence(value.aggregateVersion)
      || createHash("sha256").update(stableJsonBytes(value.payload)).digest("hex") !== value.payloadSha256
      || !await this.#snapshotVerifier.verify(value)) throw new Error("snapshot_invalid");
    if (this.options.wallet && (!isEconomyWalletSnapshotV1(value.payload)
      || value.payload.characterId !== this.options.wallet.characterId)) throw new Error("snapshot_invalid");
    const economySnapshot = (value.payload as { snapshotType?: unknown }).snapshotType === "economy.wallet.snapshot.v1"
      ? value.payload : undefined;
    if (economySnapshot !== undefined && (!isEconomyWalletSnapshotV1(economySnapshot)
      || economySnapshot.streamSequence !== value.throughSequence
      || economySnapshot.streamSequence !== value.aggregateVersion
      || (this.options.wallet && economySnapshot.characterId !== this.options.wallet.characterId))) {
      throw new Error("snapshot_invalid");
    }
    const identitySha256 = canonicalIdentity(value);
    const apply = async (walletState: AuthoritativeWalletState | undefined) => {
      let nextWallet: AuthoritativeWalletState | undefined;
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
          await this.options.handler.applySnapshot(value, transaction);
          return {
            result: "applied" as const,
            appliedPosition: { sequence: value.throughSequence, identitySha256 },
          };
        },
      );
      return { result, ...(nextWallet ? { next: nextWallet } : {}) };
    };
    return this.options.wallet
      ? await this.options.wallet.runExclusive(apply)
      : (await apply(undefined)).result;
  }
}
