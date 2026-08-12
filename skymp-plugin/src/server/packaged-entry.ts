import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import WebSocket from "ws";
import {
  ReferenceHttpSigner,
  WorldCellClient,
  createReferenceSkyMpAdapter,
  type ChannelKeyProvider,
  type ReferenceEventConnection,
  type ReferenceEventTransport,
  type ReferenceHttpRequest,
  type ReferenceHttpTransport,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { loadServerConfig } from "../config/server-config.js";
import { createSkyMpServerPort, type PinnedScampNative } from "../runtime/skymp-server-adapter.js";
import { SignedAdmissionChallengeClient } from "./admission-controller.js";
import { FilePendingActionStore } from "./file-pending-action-store.js";
import { FileSequenceStore } from "./file-sequence-store.js";
import { startInitializedVeloriaRuntime, startPackagedSkyMpRuntime } from "./index.js";
import { createSafeLogger } from "./safe-log.js";
import { TrustedWorldCellCatalog } from "./world-cell-catalog.js";

declare global {
  // SkyMP publishes the pinned native server API before requiring the gamemode.
  // eslint-disable-next-line no-var
  var mp: PinnedScampNative | undefined;
}

interface KeyDocument {
  readonly schemaVersion: 1;
  readonly current: { readonly version: string; readonly secret: string };
}

interface ServerKeyDocument {
  readonly schemaVersion: 1;
  readonly servers: readonly [{
    readonly serverId: string;
    readonly current: { readonly version: string; readonly secret: string };
  }];
}

function exactKey(value: unknown): value is KeyDocument {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const root = value as Record<string, unknown>;
  const current = root.current;
  return Object.keys(root).length === 2 && root.schemaVersion === 1
    && typeof current === "object" && current !== null && !Array.isArray(current)
    && Object.keys(current).length === 2
    && typeof (current as Record<string, unknown>).version === "string"
    && typeof (current as Record<string, unknown>).secret === "string";
}

async function channelKeys(filePath: string): Promise<ReturnType<ChannelKeyProvider["getChannelKeys"]> extends Promise<infer T> ? T : never> {
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown; }
  catch { throw new Error("channel_key_file_invalid"); }
  if (!exactKey(parsed)) throw new Error("channel_key_file_invalid");
  const secret = Buffer.from(parsed.current.secret, "base64url");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(parsed.current.version)
    || secret.byteLength < 32 || secret.toString("base64url") !== parsed.current.secret) {
    throw new Error("channel_key_file_invalid");
  }
  return Object.freeze({ current: Object.freeze({ version: parsed.current.version, secret }) });
}

async function serverKey(filePath: string, serverId: string): Promise<{ version: string; secret: Buffer }> {
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown; }
  catch { throw new Error("skymp_runtime_config_invalid"); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("skymp_runtime_config_invalid");
  const root = parsed as ServerKeyDocument;
  const key = root.servers?.[0];
  if (root.schemaVersion !== 1 || root.servers?.length !== 1 || key?.serverId !== serverId) {
    throw new Error("skymp_runtime_config_invalid");
  }
  const secret = Buffer.from(key.current.secret, "base64url");
  if (key.current.version !== "local-v1" || secret.byteLength !== 32
    || secret.toString("base64url") !== key.current.secret) throw new Error("skymp_runtime_config_invalid");
  return { version: key.current.version, secret };
}

function httpTransport(origin: URL): ReferenceHttpTransport {
  return Object.freeze({
    request: async (request: ReferenceHttpRequest) => {
      const response = await fetch(new URL(request.target, origin), {
        method: request.method,
        headers: request.headers,
        body: request.body.byteLength === 0 ? undefined : new Uint8Array(request.body),
        signal: AbortSignal.timeout(5_000),
      });
      return Object.freeze({ statusCode: response.status, body: new Uint8Array(await response.arrayBuffer()) });
    },
  });
}

function eventTransport(origin: URL): ReferenceEventTransport {
  type ConnectInput = Parameters<ReferenceEventTransport["connect"]>[0];
  return Object.freeze({
    connect: async ({ target, headers, onFrame }: ConnectInput): Promise<ReferenceEventConnection> => await new Promise<ReferenceEventConnection>((resolve, reject) => {
      const socketOrigin = new URL(origin);
      socketOrigin.protocol = socketOrigin.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(new URL(target, socketOrigin), { headers: { ...headers } });
      let opened = false;
      socket.once("open", () => {
        opened = true;
        resolve(Object.freeze({
          send: async (frame: string) => await new Promise<void>((sent, failed) => socket.send(frame, (error) => error ? failed(error) : sent())),
          close: async (code = 1000, reason = "channel_closed") => await new Promise<void>((closed) => {
            if (socket.readyState === WebSocket.CLOSED) return closed();
            socket.once("close", () => closed());
            socket.close(code, reason);
          }),
        }));
      });
      socket.on("message", (data) => { void Promise.resolve(onFrame(data.toString())).catch(() => socket.close(1008, "authoritative_event_invalid")); });
      socket.once("error", () => { if (!opened) reject(new Error("event_transport_failed")); });
      socket.once("close", () => { if (!opened) reject(new Error("event_transport_failed")); });
    }),
  });
}

function uuidV7(): string {
  const bytes = randomBytes(16);
  const milliseconds = BigInt(Date.now());
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number((milliseconds >> BigInt((5 - index) * 8)) & 0xffn);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function boot(): Promise<void> {
  console.log("veloria_boot_stage:config");
  const environment = process.env;
  const config = loadServerConfig(environment);
  const native = globalThis.mp;
  if (!native) throw new Error("skymp_runtime_unavailable");
  console.log("veloria_boot_stage:keys");
  const key = await serverKey(config.hmacKeyFile, config.serverId);
  const channelKeyFile = environment.SKYMP_CHANNEL_KEYS_FILE?.trim();
  if (!channelKeyFile || !path.isAbsolute(channelKeyFile)) throw new Error("skymp_runtime_config_invalid");
  console.log("veloria_boot_stage:adapter");
  const transport = httpTransport(config.apiOrigin);
  const signer = new ReferenceHttpSigner({ serverId: config.serverId, keyVersion: key.version, secret: key.secret });
  const stateDirectory = config.stateDirectory;
  const adapter = createReferenceSkyMpAdapter({
    serverId: config.serverId,
    keyVersion: key.version,
    requestSecret: key.secret,
    channelKeys: Object.freeze({ getChannelKeys: async () => await channelKeys(channelKeyFile) }),
    http: transport,
    events: eventTransport(config.apiOrigin),
    durableStore: new FileSequenceStore(path.join(stateDirectory, "event-sequences.json")),
    pendingActions: new FilePendingActionStore(path.join(stateDirectory, "pending-actions.json")),
  });
  const worldCells = new WorldCellClient({
    signer,
    random: { uuidV7 },
    transport: async (request) => await transport.request(request),
    applySnapshot: async () => undefined,
    applyObjectState: async () => undefined,
  });
  const port = createSkyMpServerPort(native, { onError: () => undefined });
  console.log("veloria_boot_stage:runtime");
  const lifecycle = await startPackagedSkyMpRuntime(environment, {
    startRuntime: async () => await startInitializedVeloriaRuntime({
      port,
      adapter,
      challenges: new SignedAdmissionChallengeClient({ signer, http: transport }),
      worldCellClient: worldCells,
      worldCellCatalog: new TrustedWorldCellCatalog([]),
      logger: createSafeLogger((line) => console.log(line)),
      maxInteractionUnits: config.maxInteractionUnits,
      reconnectTimeoutMs: config.reconnectTimeoutMs,
      validateRuntime: async () => { if (globalThis.mp !== native) throw new Error("skymp_runtime_unavailable"); },
      initializeState: async () => { await channelKeys(channelKeyFile); },
      flushState: async () => undefined,
      releaseRuntime: async () => undefined,
      wait: async (milliseconds, signal) => await new Promise<void>((resolve, reject) => {
        const finish = () => { signal.removeEventListener("abort", abort); resolve(); };
        const timer = setTimeout(finish, milliseconds);
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(new Error("admission_aborted")); };
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
      }),
      onError: () => undefined,
    }),
  });
  console.log("veloria_packaged_runtime_started");
  const stop = async () => { await lifecycle.stop(); };
  process.once("SIGINT", () => { void stop().finally(() => process.exit(0)); });
  process.once("SIGTERM", () => { void stop().finally(() => process.exit(0)); });
}

void boot().catch((error: unknown) => {
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Z0-9_]{1,64}$/u.test(error.code)
    ? error.code
    : "CONTROLLED_FAILURE";
  console.error(`veloria_runtime_failed:${code}`);
  process.exitCode = 1;
});
