import type { FastifyPluginAsync } from "fastify";
import type { WorkerSupervisor } from "../workers/worker-supervisor.js";

export interface BridgeLifecycleController {
  readonly closing: boolean;
  readonly workerFailed: boolean;
  beginShutdown(): Promise<void>;
}

declare module "fastify" {
  interface FastifyInstance { bridgeLifecycle?: BridgeLifecycleController; }
}

function isBridgeMutation(method: string, target: string): boolean {
  if (method !== "POST") return false;
  const path = target.split("?", 1)[0];
  return path === "/internal/skymp/v1/actions"
    || path === "/internal/skymp/v1/admissions/consume"
    || path === "/internal/skymp/v1/channels"
    || path === "/internal/skymp/v1/events/recovery/ack"
    || /^\/internal\/skymp\/v1\/connections\/[^/]+\/close$/u.test(path ?? "");
}

export function createBridgeLifecyclePlugin(supervisor: WorkerSupervisor): {
  plugin: FastifyPluginAsync;
  controller: BridgeLifecycleController;
} {
  const controller: BridgeLifecycleController = {
    get closing() { return supervisor.closing; },
    get workerFailed() { return supervisor.workerFailed; },
    beginShutdown: () => supervisor.shutdown(),
  };
  const plugin: FastifyPluginAsync = async (app) => {
    app.decorate("bridgeLifecycle", controller);
    app.addHook("onRequest", async (request, reply) => {
      if (supervisor.closing && isBridgeMutation(request.method, request.raw.url ?? request.url)) {
        return reply.code(503).header("Cache-Control", "no-store").send({ code: "temporarily_unavailable" });
      }
    });
    app.addHook("onClose", async () => { await supervisor.shutdown(); });
    supervisor.start();
  };
  Object.defineProperty(plugin, Symbol.for("skip-override"), { value: true });
  return { plugin, controller };
}

export function installBridgeSignalHandlers(options: {
  signals: {
    on?(signal: "SIGTERM" | "SIGINT", handler: () => void): unknown;
    once?(signal: "SIGTERM" | "SIGINT", handler: () => void): unknown;
  };
  close(): Promise<void>;
  exit(code: number): void;
  beginShutdown?(): Promise<void>;
  shutdownTimeoutMs?: number;
}): void {
  const timeout = options.shutdownTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 15_000) {
    throw new Error("bridge_signal_handler_invalid");
  }
  let signalled = false;
  const handle = () => {
    if (signalled) {
      options.exit(1);
      return;
    }
    signalled = true;
    const timer = setTimeout(() => options.exit(1), timeout);
    timer.unref();
    const draining = Promise.resolve(options.beginShutdown?.());
    const closing = options.close();
    void Promise.all([draining, closing]).then(() => clearTimeout(timer), () => {
      clearTimeout(timer);
      options.exit(1);
    });
  };
  const subscribe = options.signals.on?.bind(options.signals) ?? options.signals.once?.bind(options.signals);
  if (!subscribe) throw new Error("bridge_signal_handler_invalid");
  subscribe("SIGTERM", handle);
  subscribe("SIGINT", handle);
}
