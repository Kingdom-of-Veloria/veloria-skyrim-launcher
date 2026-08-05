import { randomBytes } from "node:crypto";
import { v7 as uuidV7 } from "uuid";
import type { ChannelKeyProvider } from "../bridge/events/event-mac.js";
import { stableJsonBytes } from "../bridge/protocol/action-result.js";
import {
  ActionClient,
  type ActionIntent,
  type ActionResult,
  type PendingActionStore,
  type PreparedActionIntent,
} from "./action-client.js";
import { AdmissionClient, type AdmissionBinding, type RetainedAdmissionBinding } from "./admission-client.js";
import type { AuthoritativeEventHandler, DurableSequenceStore } from "./event-applier.js";
import { EventClient, type EventChannel, type ReferenceEventTransport } from "./event-client.js";
import {
  ReferenceHttpSigner,
  responseError,
  type ReferenceAdapterRandom,
  type ReferenceHttpTransport,
} from "./http-signer.js";

export interface SkyMpBridgeClient<TTransaction = unknown> {
  admit(ticket: string, actorRef: string): Promise<AdmissionBinding>;
  prepare<TIntent>(bindingId: string, action: ActionIntent<TIntent>): Promise<PreparedActionIntent<TIntent>>;
  submit<TIntent, TResult>(
    bindingId: string,
    action: ActionIntent<TIntent> | PreparedActionIntent<TIntent>,
  ): Promise<ActionResult<TResult>>;
  connectEvents(binding: AdmissionBinding, handler: AuthoritativeEventHandler<TTransaction>): Promise<EventChannel>;
  close(bindingId: string): Promise<void>;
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
  });

  return Object.freeze({
    admit: async (ticket: string, actorRef: string) => await admission.admit(ticket, actorRef),
    prepare: async <TIntent>(bindingId: string, action: ActionIntent<TIntent>) =>
      await actions.prepare(bindingId, action),
    submit: async <TIntent, TResult>(bindingId: string, action: ActionIntent<TIntent>) =>
      await actions.submit<TIntent, TResult>(bindingId, action),
    connectEvents: async (binding: AdmissionBinding, handler: AuthoritativeEventHandler) => {
      const retained = bindings.get(binding.bindingId);
      if (!retained || retained.binding !== binding) throw new Error("binding_not_found");
      return await eventClient.connect(binding, handler);
    },
    close: async (bindingId: string) => {
      if (!bindings.has(bindingId)) throw new Error("binding_not_found");
      const response = await options.http.request(signer.sign(
        "POST", `/internal/skymp/v1/connections/${bindingId}/close`, stableJsonBytes({}),
      ));
      if (response.statusCode !== 200) throw responseError(response);
      await eventClient.closeBinding(bindingId);
      bindings.delete(bindingId);
    },
  });
}

export { ReferenceHttpSigner } from "./http-signer.js";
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
  PendingActionRecord,
  PendingActionStore,
  PreparedActionIntent,
} from "./action-client.js";
export type { AuthoritativeEventHandler, DurableSequenceStore } from "./event-applier.js";
export type { EventChannel, ReferenceEventConnection, ReferenceEventTransport } from "./event-client.js";
