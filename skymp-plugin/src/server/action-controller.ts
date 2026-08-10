import type {
  EconomyTransferCommand,
  InventoryClaimDropCommand,
  InventoryDropCommand,
  PreparedActionIntent,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { SkyMpServerPort } from "../runtime/server-port.js";
import { decodeClientIntentV1 } from "./client-message-contract.js";
import { ProximityPolicy } from "./proximity-policy.js";
import type { SessionRegistry } from "./session-registry.js";

interface TrustedEconomySession {
  createTransfer(command: EconomyTransferCommand): Promise<PreparedActionIntent<EconomyTransferCommand>>;
  submitTransfer(prepared: PreparedActionIntent<EconomyTransferCommand>): Promise<unknown>;
}

interface TrustedInventorySession {
  prepareDrop(command: InventoryDropCommand): Promise<PreparedActionIntent<InventoryDropCommand>>;
  submitDrop(prepared: PreparedActionIntent<InventoryDropCommand>): Promise<unknown>;
  prepareClaimDrop(command: InventoryClaimDropCommand): Promise<PreparedActionIntent<InventoryClaimDropCommand>>;
  submitClaimDrop(prepared: PreparedActionIntent<InventoryClaimDropCommand>): Promise<unknown>;
}

export interface TrustedActionSessions {
  readonly economy: TrustedEconomySession;
  readonly inventory: TrustedInventorySession;
}

export interface TrustedActionSessionProvider {
  get(bindingId: string): TrustedActionSessions | undefined;
}

function isResponseLoss(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "response_lost";
}

async function submitWithResponseLossReplay<T>(submit: () => Promise<T>): Promise<T> {
  try {
    return await submit();
  } catch (error) {
    if (!isResponseLoss(error)) throw error;
    return await submit();
  }
}

export class ActionController {
  readonly #proximity: ProximityPolicy;

  constructor(private readonly options: {
    registry: SessionRegistry;
    port: SkyMpServerPort;
    maxInteractionUnits: number;
    sessions: TrustedActionSessionProvider;
  }) {
    this.#proximity = new ProximityPolicy(options.port, options.maxInteractionUnits);
  }

  async handle(connectionId: string, payload: unknown): Promise<unknown> {
    const session = this.options.registry.get(connectionId);
    if (!session) throw new Error("session_missing");
    if (session.state !== "ready") throw new Error("session_not_ready");
    await this.#proximity.assertCurrentWorld(session);

    const sessions = this.options.sessions.get(session.bindingId);
    if (!sessions) throw new Error("action_session_missing");
    const intent = decodeClientIntentV1(payload);

    if (intent.type === "economy.transfer.request.v1") {
      if (intent.targetReference === session.actorReference) throw new Error("self_transfer");
      await this.#proximity.assertTarget(session, intent.targetReference);
      const prepared = await sessions.economy.createTransfer({
        targetActorReference: intent.targetReference,
        worldInstance: session.worldInstance,
        amountMinor: intent.amountMinor,
      });
      return await submitWithResponseLossReplay(async () => sessions.economy.submitTransfer(prepared));
    }

    if (intent.type === "inventory.drop.request.v1") {
      const prepared = await sessions.inventory.prepareDrop({
        stackId: intent.stackId,
        worldInstance: session.worldInstance,
        quantity: intent.quantity,
      });
      return await submitWithResponseLossReplay(async () => sessions.inventory.submitDrop(prepared));
    }

    await this.#proximity.assertTarget(session, intent.dropId);
    const prepared = await sessions.inventory.prepareClaimDrop({
      dropId: intent.dropId,
      worldInstance: session.worldInstance,
    });
    return await submitWithResponseLossReplay(async () => sessions.inventory.submitClaimDrop(prepared));
  }
}
