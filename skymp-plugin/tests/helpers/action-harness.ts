import type { PreparedActionIntent } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { ActionController, type TrustedActionSessions } from "../../src/server/action-controller.js";
import { SessionRegistry, type RetainedSession } from "../../src/server/session-registry.js";
import type { SkyMpServerPort } from "../../src/runtime/server-port.js";

const accepted = Object.freeze({ status: "accepted", result: Object.freeze({}) });

export function createActionHarness(options: {
  state?: RetainedSession["state"];
  liveWorld?: string;
  inRange?: boolean;
  holdTransferResponse?: boolean;
  loseFirstDropResponse?: boolean;
  omitSessions?: boolean;
} = {}) {
  const registry = new SessionRegistry();
  const session: RetainedSession = {
    connectionId: "connection-1",
    actorReference: "actor:7",
    bindingId: "01900000-0000-7000-8000-000000000001",
    characterId: "01900000-0000-7000-8000-000000000002",
    eventStreamId: "01900000-0000-7000-8000-000000000003",
    worldInstance: "world:tamriel",
    state: options.state ?? "ready",
  };
  registry.retain(session);
  const sent: unknown[] = [];
  const transferCommands: unknown[] = [];
  const dropCommands: unknown[] = [];
  const claimCommands: unknown[] = [];
  const transferSubmissions: PreparedActionIntent[] = [];
  const dropSubmissions: PreparedActionIntent[] = [];
  const claimSubmissions: PreparedActionIntent[] = [];
  let releaseTransfer!: () => void;
  const transferGate = new Promise<void>((resolve) => { releaseTransfer = resolve; });
  let dropAttempts = 0;

  const transferPrepared = Object.freeze({
    handle: "01900000-0000-7000-8000-000000000010",
    bindingId: session.bindingId,
  });
  const dropPrepared = Object.freeze({
    handle: "01900000-0000-7000-8000-000000000011",
    bindingId: session.bindingId,
  });
  const claimPrepared = Object.freeze({
    handle: "01900000-0000-7000-8000-000000000012",
    bindingId: session.bindingId,
  });
  const sessions: TrustedActionSessions = {
    economy: {
      createTransfer: async (command) => { transferCommands.push(command); return transferPrepared; },
      submitTransfer: async (prepared) => {
        transferSubmissions.push(prepared);
        if (options.holdTransferResponse) await transferGate;
        return accepted;
      },
    },
    inventory: {
      prepareDrop: async (command) => { dropCommands.push(command); return dropPrepared; },
      submitDrop: async (prepared) => {
        dropSubmissions.push(prepared);
        dropAttempts += 1;
        if (options.loseFirstDropResponse && dropAttempts === 1) {
          const error = new Error("response_lost") as Error & { code: string };
          error.code = "response_lost";
          throw error;
        }
        return accepted;
      },
      prepareClaimDrop: async (command) => { claimCommands.push(command); return claimPrepared; },
      submitClaimDrop: async (prepared) => { claimSubmissions.push(prepared); return accepted; },
    },
  };
  const port: SkyMpServerPort = {
    onConnection: () => undefined,
    onDisconnect: () => undefined,
    onClientMessage: () => undefined,
    sendClientMessage: async (_connectionId, payload) => { sent.push(payload); },
    disconnect: async () => undefined,
    isWithinInteractionRange: async () => options.inRange ?? true,
    getWorldInstance: async () => options.liveWorld ?? session.worldInstance,
  };
  const controller = new ActionController({
    registry,
    port,
    maxInteractionUnits: 256,
    sessions: { get: () => options.omitSessions ? undefined : sessions },
  });

  return {
    send: async (payload: unknown) => controller.handle(session.connectionId, payload),
    sendFor: async (connectionId: string, payload: unknown) => controller.handle(connectionId, payload),
    releaseTransfer: () => releaseTransfer(),
    sent: () => sent,
    walletRenders: () => sent.filter((value) =>
      typeof value === "object" && value !== null && "type" in value && value.type === "wallet.render.v1"),
    transferCommands: () => transferCommands,
    dropCommands: () => dropCommands,
    claimCommands: () => claimCommands,
    transferSubmissions: () => transferSubmissions,
    dropSubmissions: () => dropSubmissions,
    claimSubmissions: () => claimSubmissions,
  };
}
