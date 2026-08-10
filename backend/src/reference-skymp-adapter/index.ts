import { randomBytes } from "node:crypto";
import { v7 as uuidV7 } from "uuid";
import type { ChannelKeyProvider } from "../bridge/events/event-mac.js";
import { stableJsonBytes } from "../bridge/protocol/action-result.js";
import { isEconomyTransferAcceptedActionResultV1 } from "../bridge/protocol/action-result.js";
import {
  ActionClient,
  BindingScopedActionClient,
  type ActionIntent,
  type ActionResult,
  type EconomyTransferActionResult,
  type EconomyTransferCommand,
  type InventoryClaimDropCommand,
  type InventoryDropCommand,
  type PendingActionStore,
  type PreparedActionIntent,
} from "./action-client.js";
import { AdmissionClient, type AdmissionBinding, type RetainedAdmissionBinding } from "./admission-client.js";
import {
  RetainedAuthoritativeWallet,
  RetainedAuthoritativeInventory,
  type AuthoritativeEventHandler,
  type AuthoritativeInventoryState,
  type AuthoritativeWalletState,
  type DurableSequenceStore,
} from "./event-applier.js";
import { EventClient, type EventChannel, type ReferenceEventTransport } from "./event-client.js";
import {
  ReferenceHttpSigner,
  responseError,
  type ReferenceAdapterRandom,
  type ReferenceHttpTransport,
} from "./http-signer.js";

export interface SkyMpBridgeClient<TTransaction = unknown> {
  admit(ticket: string, actorRef: string): Promise<AdmissionBinding>;
  adoptAdmission(binding: AdmissionBinding, actorRef: string): AdmissionBinding;
  prepare<TIntent>(bindingId: string, action: ActionIntent<TIntent>): Promise<PreparedActionIntent<TIntent>>;
  submit<TIntent, TResult>(
    bindingId: string,
    action: ActionIntent<TIntent> | PreparedActionIntent<TIntent>,
  ): Promise<ActionResult<TResult>>;
  economy(binding: AdmissionBinding): SkyMpEconomySession;
  inventory(binding: AdmissionBinding): SkyMpInventorySession;
  connectEvents(binding: AdmissionBinding, handler: AuthoritativeEventHandler<TTransaction>): Promise<EventChannel>;
  walletState(bindingId: string): AuthoritativeWalletState | undefined;
  inventoryState(bindingId: string): AuthoritativeInventoryState | undefined;
  close(bindingId: string): Promise<void>;
}

export interface SkyMpEconomySession {
  createTransfer(command: EconomyTransferCommand): Promise<PreparedActionIntent<EconomyTransferCommand>>;
  submitTransfer(prepared: PreparedActionIntent<EconomyTransferCommand>): Promise<EconomyTransferActionResult>;
  cancelTransfer(prepared: PreparedActionIntent<EconomyTransferCommand>): Promise<void>;
}
export interface SkyMpInventorySession {
  prepareDrop(command: InventoryDropCommand): Promise<PreparedActionIntent<InventoryDropCommand>>;
  submitDrop(prepared: PreparedActionIntent<InventoryDropCommand>): Promise<ActionResult<unknown>>;
  prepareClaimDrop(command: InventoryClaimDropCommand): Promise<PreparedActionIntent<InventoryClaimDropCommand>>;
  submitClaimDrop(prepared: PreparedActionIntent<InventoryClaimDropCommand>): Promise<ActionResult<unknown>>;
}

export function createReferenceSkyMpAdapter<TTransaction = unknown>(options: {
  serverId: string;
  keyVersion: string;
  requestSecret: Uint8Array;
  channelKeys: ChannelKeyProvider;
  http: ReferenceHttpTransport;
  events: ReferenceEventTransport;
  durableStore: DurableSequenceStore<TTransaction>;
  pendingActions: PendingActionStore;
  clock?: { now(): Date };
  random?: ReferenceAdapterRandom;
}): SkyMpBridgeClient<TTransaction> {
  const random = options.random ?? {
    nonce: () => randomBytes(24).toString("base64url"),
    uuidV7,
  };
  const signer = new ReferenceHttpSigner({
    serverId: options.serverId,
    keyVersion: options.keyVersion,
    secret: options.requestSecret,
    clock: options.clock,
    random,
  });
  const bindings = new Map<string, RetainedAdmissionBinding>();
  const wallets = new Map<string, RetainedAuthoritativeWallet>();
  const inventories = new Map<string, RetainedAuthoritativeInventory>();
  const admission = new AdmissionClient({ signer, http: options.http, bindings });
  const actions = new ActionClient({
    signer, http: options.http, random, bindings, pendingActions: options.pendingActions,
  });
  const eventClient = new EventClient({
    signer,
    http: options.http,
    events: options.events,
    channelKeys: options.channelKeys,
    durableStore: options.durableStore,
    walletForBinding: (bindingId) => wallets.get(bindingId),
    inventoryForBinding: (bindingId) => inventories.get(bindingId),
  });
  const reconcileEconomyWallet = async (bindingId: string, result: unknown): Promise<void> => {
    if (!isEconomyTransferAcceptedActionResultV1(result)) return;
    const wallet = wallets.get(bindingId);
    if (!wallet) throw new Error("binding_not_found");
    try {
      await wallet.reconcile({
        characterId: wallet.characterId,
        balanceMinor: result.result.balanceMinor,
        walletVersion: result.result.walletVersion,
      });
    } catch { throw new Error("authoritative_wallet_invalid"); }
  };

  return Object.freeze({
    adoptAdmission: (binding: AdmissionBinding, actorRef: string) => {
      const adopted = admission.adopt(binding, actorRef);
      if (!wallets.has(adopted.bindingId)) {
        wallets.set(adopted.bindingId, new RetainedAuthoritativeWallet(adopted.character.id));
        inventories.set(adopted.bindingId, new RetainedAuthoritativeInventory(adopted.character.id));
      }
      return adopted;
    },
    admit: async (ticket: string, actorRef: string) => {
      const binding = await admission.admit(ticket, actorRef);
      wallets.set(binding.bindingId, new RetainedAuthoritativeWallet(binding.character.id));
      inventories.set(binding.bindingId, new RetainedAuthoritativeInventory(binding.character.id));
      return binding;
    },
    prepare: async <TIntent>(bindingId: string, action: ActionIntent<TIntent>) =>
      await actions.prepare(bindingId, action),
    submit: async <TIntent, TResult>(
      bindingId: string,
      action: ActionIntent<TIntent> | PreparedActionIntent<TIntent>,
    ) => {
      const result = await actions.submit<TIntent, TResult>(bindingId, action);
      await reconcileEconomyWallet(bindingId, result);
      return result;
    },
    economy: (binding: AdmissionBinding): SkyMpEconomySession => {
      const retained = bindings.get(binding.bindingId);
      if (!retained || retained.binding !== binding || !wallets.has(binding.bindingId)) throw new Error("binding_not_found");
      const scoped = new BindingScopedActionClient({
        signer,
        http: options.http,
        random,
        clock: options.clock,
        binding: retained,
        pendingActions: options.pendingActions,
        delegate: actions,
      });
      return Object.freeze({
        createTransfer: async (command: EconomyTransferCommand) => await scoped.createEconomyTransferEnvelope(command),
        submitTransfer: async (prepared: PreparedActionIntent<EconomyTransferCommand>) => {
          const result = await scoped.submitEconomyTransfer(prepared);
          await reconcileEconomyWallet(binding.bindingId, result);
          return result;
        },
        cancelTransfer: async (prepared: PreparedActionIntent<EconomyTransferCommand>) => await scoped.cancel(prepared),
      });
    },
    inventory: (binding: AdmissionBinding): SkyMpInventorySession => {
      const retained = bindings.get(binding.bindingId);
      if (!retained || retained.binding !== binding) throw new Error("binding_not_found");
      const scoped = new BindingScopedActionClient({
        signer, http: options.http, random, clock: options.clock, binding: retained,
        pendingActions: options.pendingActions, delegate: actions,
      });
      return Object.freeze({
        prepareDrop: async (command: InventoryDropCommand) => await scoped.createInventoryDropEnvelope(command),
        submitDrop: async (prepared: PreparedActionIntent<InventoryDropCommand>) => await scoped.submit(prepared),
        prepareClaimDrop: async (command: InventoryClaimDropCommand) => await scoped.createInventoryClaimDropEnvelope(command),
        submitClaimDrop: async (prepared: PreparedActionIntent<InventoryClaimDropCommand>) => await scoped.submit(prepared),
      });
    },
    connectEvents: async (binding: AdmissionBinding, handler: AuthoritativeEventHandler) => {
      const retained = bindings.get(binding.bindingId);
      if (!retained || retained.binding !== binding || !wallets.has(binding.bindingId)) throw new Error("binding_not_found");
      return await eventClient.connect(binding, handler);
    },
    walletState: (bindingId: string) => wallets.get(bindingId)?.current(),
    inventoryState: (bindingId: string) => inventories.get(bindingId)?.current(),
    close: async (bindingId: string) => {
      if (!bindings.has(bindingId)) throw new Error("binding_not_found");
      const response = await options.http.request(signer.sign(
        "POST", `/internal/skymp/v1/connections/${bindingId}/close`, stableJsonBytes({}),
      ));
      if (response.statusCode !== 200) throw responseError(response);
      await eventClient.closeBinding(bindingId);
      bindings.delete(bindingId);
      wallets.delete(bindingId);
      inventories.delete(bindingId);
    },
  });
}

export { ReferenceHttpSigner } from "./http-signer.js";
export { WorldCellClient } from "./world-cell-client.js";
export type { ChannelKeyProvider } from "../bridge/events/event-mac.js";
export type { WorldCellSnapshotV1 } from "./world-cell-client.js";
export type {
  ReferenceAdapterRandom,
  ReferenceHttpRequest,
  ReferenceHttpResponse,
  ReferenceHttpTransport,
} from "./http-signer.js";
export type { AdmissionBinding } from "./admission-client.js";
export type {
  ActionIntent,
  ActionResult,
  EconomyTransferActionResult,
  EconomyTransferCommand,
  InventoryClaimDropCommand,
  InventoryDropCommand,
  PendingActionRecord,
  PendingActionStore,
  PreparedActionIntent,
} from "./action-client.js";
export type {
  AuthoritativeEventHandler,
  AuthoritativeInventoryState,
  AuthoritativeInventoryStackState,
  AuthoritativeWorldDropState,
  AuthoritativeWalletState,
  DurableSequenceStore,
  DurableStreamPosition,
} from "./event-applier.js";
export type { EventChannel, ReferenceEventConnection, ReferenceEventTransport } from "./event-client.js";
