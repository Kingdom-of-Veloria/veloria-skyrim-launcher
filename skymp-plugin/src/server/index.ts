import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ReferenceHttpSigner } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import type { AdmissionBinding, AuthoritativeEventHandler, SkyMpBridgeClient, WorldCellClient } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { loadServerConfig, type ServerConfig } from "../config/server-config.js";
import type { SkyMpServerPort } from "../runtime/server-port.js";
import { ActionController } from "./action-controller.js";
import { AdmissionController, type AdmissionChallengeClient } from "./admission-controller.js";
import { EventController } from "./event-controller.js";
import type { FileSequenceTransaction } from "./file-sequence-store.js";
import type { SafeLogger } from "./safe-log.js";
import { SessionRegistry } from "./session-registry.js";
import type { TrustedWorldCellCatalog } from "./world-cell-catalog.js";
import { WorldCellController } from "./world-cell-controller.js";

interface PackagedServerHandshake {
  readonly serverId: string;
  readonly keyVersion: string;
}

export interface PackagedSkyMpRuntimeDependencies {
  establishBackendHandshake?(config: ServerConfig): Promise<PackagedServerHandshake>;
  startRuntime(config: ServerConfig): Promise<VeloriaServerLifecycle>;
  now?: () => Date;
}

interface ServerKeyDocument {
  readonly schemaVersion: 1;
  readonly servers: readonly [{
    readonly serverId: string;
    readonly current: { readonly version: string; readonly secret: string };
  }];
}

async function loadLocalServerKey(config: ServerConfig): Promise<ServerKeyDocument["servers"][0]> {
  let document: unknown;
  try { document = JSON.parse(await readFile(config.hmacKeyFile, "utf8")) as unknown; }
  catch { throw new Error("skymp_runtime_config_invalid"); }
  if (!exactServerKeyDocument(document)) throw new Error("skymp_runtime_config_invalid");
  const key = document.servers[0];
  const decoded = Buffer.from(key.current.secret, "base64url");
  if (key.serverId !== config.serverId || key.current.version !== "local-v1" || decoded.byteLength !== 32) {
    throw new Error("skymp_runtime_config_invalid");
  }
  return key;
}

export async function establishPackagedBackendHandshake(
  environment: Readonly<Record<string, string | undefined>>,
  request: typeof fetch = fetch,
  runtime: { now?(): Date; nonce?(): string } = {},
): Promise<PackagedServerHandshake> {
  const config = loadServerConfig(environment);
  const key = await loadLocalServerKey(config);
  const signer = new ReferenceHttpSigner({
    serverId: config.serverId,
    keyVersion: key.current.version,
    secret: Buffer.from(key.current.secret, "base64url"),
    ...(runtime.now ? { clock: { now: runtime.now } } : {}),
    ...(runtime.nonce ? { random: { nonce: runtime.nonce } } : {}),
  });
  const signed = signer.sign("POST", "/internal/skymp/v1/channels", Buffer.from("{}", "utf8"));
  let response: Response;
  try {
    response = await request(new URL(signed.target, config.apiOrigin), {
      method: signed.method,
      headers: signed.headers,
      body: new Uint8Array(signed.body),
      signal: AbortSignal.timeout(3_000),
    });
  } catch { throw new Error("skymp_backend_handshake_invalid"); }
  if (response.status !== 201) throw new Error("skymp_backend_handshake_invalid");
  let body: unknown;
  try { body = await response.json() as unknown; }
  catch { throw new Error("skymp_backend_handshake_invalid"); }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("skymp_backend_handshake_invalid");
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || typeof value.credential !== "string"
    || !/^[A-Za-z0-9_-]{43}$/u.test(value.credential)
    || typeof value.expiresAt !== "string" || Number.isNaN(Date.parse(value.expiresAt))
    || !Array.isArray(value.scopes) || value.scopes.length !== 2
    || value.scopes[0] !== "events:read" || value.scopes[1] !== "events:ack") {
    throw new Error("skymp_backend_handshake_invalid");
  }
  return Object.freeze({ serverId: config.serverId, keyVersion: key.current.version });
}

function exactServerKeyDocument(value: unknown): value is ServerKeyDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>;
  if (Object.keys(root).length !== 2 || root.schemaVersion !== 1 || !Array.isArray(root.servers) || root.servers.length !== 1) return false;
  const server = root.servers[0];
  if (typeof server !== "object" || server === null || Array.isArray(server)) return false;
  const record = server as Record<string, unknown>;
  const current = record.current;
  return Object.keys(record).length === 2 && typeof record.serverId === "string"
    && typeof current === "object" && current !== null && !Array.isArray(current)
    && Object.keys(current).length === 2
    && typeof (current as Record<string, unknown>).version === "string"
    && typeof (current as Record<string, unknown>).secret === "string";
}

async function writeReadinessReceipt(
  config: ServerConfig,
  environment: Readonly<Record<string, string | undefined>>,
  handshake: PackagedServerHandshake,
  now: Date,
): Promise<string> {
  const nonce = environment.SKYMP_LOCAL_INSTANCE_NONCE?.trim();
  if (!nonce || !/^[A-Za-z0-9_-]{43,128}$/u.test(nonce)) throw new Error("skymp_runtime_config_invalid");
  const key = await loadLocalServerKey(config);
  const decoded = Buffer.from(key.current.secret, "base64url");
  if (handshake.serverId !== config.serverId || handshake.keyVersion !== key.current.version) {
    throw new Error("skymp_backend_handshake_invalid");
  }
  const expiresAtUnix = Math.floor(now.getTime() / 1_000) + 60;
  const canonical = `veloria:local-skymp-ready:v1\n${config.serverId}\n${key.current.version}\n${nonce}\n7777\n${process.pid}\n${expiresAtUnix}`;
  const receipt = {
    schemaVersion: 1,
    serverId: config.serverId,
    keyVersion: key.current.version,
    instanceNonce: nonce,
    port: 7777,
    pid: process.pid,
    expiresAtUnix,
    mac: createHmac("sha256", decoded).update(canonical).digest("base64url"),
  } as const;
  await mkdir(config.stateDirectory, { recursive: true });
  const destination = path.join(config.stateDirectory, "skymp-readiness.json");
  const temporary = `${destination}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(receipt)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(temporary, destination);
  return destination;
}

export async function startPackagedSkyMpRuntime(
  environment: Readonly<Record<string, string | undefined>>,
  dependencies: PackagedSkyMpRuntimeDependencies,
): Promise<VeloriaServerLifecycle> {
  const config = loadServerConfig(environment);
  if (config.environment !== "local" || config.apiOrigin.href !== "http://127.0.0.1:33080/") {
    throw new Error("skymp_runtime_config_invalid");
  }
  const handshake = dependencies.establishBackendHandshake
    ? await dependencies.establishBackendHandshake(config)
    : await establishPackagedBackendHandshake(environment);
  if (handshake.serverId !== config.serverId || handshake.keyVersion !== "local-v1") {
    throw new Error("skymp_backend_handshake_invalid");
  }
  const runtime = await dependencies.startRuntime(config);
  let receiptPath: string;
  try {
    receiptPath = await writeReadinessReceipt(config, environment, handshake, (dependencies.now ?? (() => new Date()))());
  } catch (error) {
    await runtime.stop().catch(() => undefined);
    throw error;
  }
  let stopped = false;
  let refresh: NodeJS.Timeout | undefined;
  const scheduleRefresh = (): void => {
    refresh = setTimeout(async () => {
      if (stopped) return;
      try {
        await writeReadinessReceipt(config, environment, handshake, (dependencies.now ?? (() => new Date()))());
      } catch {
        // The old receipt expires quickly, so launcher readiness fails closed.
      } finally {
        if (!stopped) scheduleRefresh();
      }
    }, 20_000);
    refresh.unref();
  };
  scheduleRefresh();
  return Object.freeze({
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (refresh) clearTimeout(refresh);
      try { await runtime.stop(); }
      finally { await rm(receiptPath, { force: true }); }
    },
  });
}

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
