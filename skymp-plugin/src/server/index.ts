import type { AdmissionBinding, AuthoritativeEventHandler, SkyMpBridgeClient, WorldCellClient } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { SkyMpServerPort } from "../runtime/server-port.js";
import { ActionController } from "./action-controller.js";
import { AdmissionController, type AdmissionChallengeClient } from "./admission-controller.js";
import { EventController } from "./event-controller.js";
import type { FileSequenceTransaction } from "./file-sequence-store.js";
import type { SafeLogger } from "./safe-log.js";
import { SessionRegistry } from "./session-registry.js";
import type { TrustedWorldCellCatalog } from "./world-cell-catalog.js";
import { WorldCellController } from "./world-cell-controller.js";

export interface VeloriaServerLifecycleDependencies {
  initialize(): Promise<void>;
  startAdmission(): void;
  stopAdmission(): Promise<void>;
  closeSessions(): Promise<void>;
  flushState(): Promise<void>;
  releaseRuntime(): Promise<void>;
}

export interface VeloriaServerLifecycle {
  stop(): Promise<void>;
}

interface CompositionPort {
  onClientMessage(handler: (connectionId: string, payload: unknown) => Promise<void>): void;
  sendClientMessage(connectionId: string, payload: unknown): Promise<void>;
}

export interface PlayableVeloriaServerDependencies {
  validateRuntime(): Promise<void>;
  initializeState(): Promise<void>;
  port: CompositionPort;
  admission: { start(): void; stop(): Promise<void> };
  registry: { closeAll(): Promise<void> };
  actions: { handle(connectionId: string, payload: unknown): Promise<unknown> };
  worldCells: { handleClientMessage(payload: unknown): Promise<boolean> };
  flushState(): Promise<void>;
  releaseRuntime(): Promise<void>;
  onError(error: unknown): void;
}

function isWorldInteraction(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
    && "type" in payload && payload.type === "world.interact.request.v1";
}

export async function composePlayableVeloriaServer(
  dependencies: PlayableVeloriaServerDependencies,
): Promise<VeloriaServerLifecycle> {
  await dependencies.validateRuntime();
  await dependencies.initializeState();
  dependencies.port.onClientMessage(async (connectionId, payload) => {
    try {
      if (isWorldInteraction(payload)) {
        const accepted = await dependencies.worldCells.handleClientMessage(payload);
        await dependencies.port.sendClientMessage(connectionId, {
          type: "veloria.world.result.v1", accepted,
        });
        return;
      }
      const result = await dependencies.actions.handle(connectionId, payload);
      await dependencies.port.sendClientMessage(connectionId, {
        type: "veloria.action.result.v1", result,
      });
    } catch (error) {
      dependencies.onError(error);
    }
  });
  dependencies.admission.start();
  let stopped = false;
  return Object.freeze({
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await dependencies.admission.stop();
      await dependencies.registry.closeAll();
      await dependencies.flushState();
      await dependencies.releaseRuntime();
    },
  });
}

export interface InitializedVeloriaRuntimeDependencies {
  port: SkyMpServerPort;
  adapter: SkyMpBridgeClient<FileSequenceTransaction>;
  challenges: AdmissionChallengeClient;
  worldCellClient: Pick<WorldCellClient, "acquireLease" | "renewLease" | "mutateObjectState">;
  worldCellCatalog: TrustedWorldCellCatalog;
  logger: SafeLogger;
  maxInteractionUnits: number;
  reconnectTimeoutMs: number;
  validateRuntime(): Promise<void>;
  initializeState(): Promise<void>;
  flushState(): Promise<void>;
  releaseRuntime(): Promise<void>;
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
  onError(error: unknown): void;
}

/**
 * Owns the single construction point for the playable runtime after the
 * server-only config, key material, and transports have been validated.
 */
export async function startInitializedVeloriaRuntime(
  dependencies: InitializedVeloriaRuntimeDependencies,
): Promise<VeloriaServerLifecycle> {
  const registry = new SessionRegistry();
  const bindings = new Map<string, AdmissionBinding>();
  const actions = new ActionController({
    registry,
    port: dependencies.port,
    maxInteractionUnits: dependencies.maxInteractionUnits,
    sessions: {
      get: (bindingId) => {
        const binding = bindings.get(bindingId);
        return binding ? Object.freeze({
          economy: dependencies.adapter.economy(binding),
          inventory: dependencies.adapter.inventory(binding),
        }) : undefined;
      },
    },
  });
  const events = new EventController({
    port: dependencies.port,
    timeoutMs: dependencies.reconnectTimeoutMs,
    sessions: {
      get: (bindingId) => {
        const binding = bindings.get(bindingId);
        if (!binding) return undefined;
        return Object.freeze({
          connect: async (handler: AuthoritativeEventHandler<FileSequenceTransaction>) =>
            dependencies.adapter.connectEvents(binding, handler),
          walletState: () => dependencies.adapter.walletState(bindingId),
          inventoryState: () => dependencies.adapter.inventoryState(bindingId),
        });
      },
    },
  });
  const worldCells = new WorldCellController({
    catalog: dependencies.worldCellCatalog,
    client: dependencies.worldCellClient,
  });
  const admission = new AdmissionController({
    port: dependencies.port,
    challenges: dependencies.challenges,
    registry,
    logger: dependencies.logger,
    adoptBinding: (binding, actorReference) => {
      const adopted = dependencies.adapter.adoptAdmission(binding, actorReference);
      bindings.set(adopted.bindingId, adopted);
      return adopted;
    },
    synchronize: async (session, signal) => {
      const resources = await events.synchronize(session, signal);
      return Object.freeze({
        closeEventChannel: resources.closeEventChannel,
        cancelPreparedActions: async () => {
          try { await dependencies.adapter.close(session.bindingId); }
          finally { bindings.delete(session.bindingId); }
        },
      });
    },
    wait: dependencies.wait,
  });
  return await composePlayableVeloriaServer({
    validateRuntime: dependencies.validateRuntime,
    initializeState: dependencies.initializeState,
    port: dependencies.port,
    admission,
    registry,
    actions,
    worldCells,
    flushState: dependencies.flushState,
    releaseRuntime: dependencies.releaseRuntime,
    onError: dependencies.onError,
  });
}

export async function composeVeloriaServer(
  dependencies: VeloriaServerLifecycleDependencies,
): Promise<VeloriaServerLifecycle> {
  await dependencies.initialize();
  dependencies.startAdmission();
  let stopped = false;
  return Object.freeze({
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await dependencies.stopAdmission();
      await dependencies.closeSessions();
      await dependencies.flushState();
      await dependencies.releaseRuntime();
    },
  });
}
