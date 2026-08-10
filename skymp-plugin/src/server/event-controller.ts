import type {
  AuthoritativeEventHandler,
  AuthoritativeInventoryState,
  AuthoritativeWalletState,
  EventChannel,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";
import { AuthoritativeState } from "./authoritative-state.js";
import type { FileSequenceTransaction } from "./file-sequence-store.js";
import type { RetainedSession, SessionResources } from "./session-registry.js";

interface BindingEventSession {
  connect(handler: AuthoritativeEventHandler<FileSequenceTransaction>): Promise<EventChannel>;
  walletState?(): AuthoritativeWalletState | undefined;
  inventoryState?(): AuthoritativeInventoryState | undefined;
}

export interface BindingEventSessionProvider {
  get(bindingId: string): BindingEventSession | undefined;
}

export class EventController {
  constructor(private readonly options: {
    port: { sendClientMessage(connectionId: string, payload: unknown): Promise<void> };
    sessions: BindingEventSessionProvider;
    timeoutMs?: number;
  }) {
    const timeout = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) {
      throw new Error("authority_recovery_timeout_invalid");
    }
  }

  async synchronize(session: RetainedSession, signal: AbortSignal): Promise<SessionResources> {
    if (session.state !== "synchronizing" && session.state !== "reconnecting") {
      throw new Error("session_not_synchronizing");
    }
    const eventSession = this.options.sessions.get(session.bindingId);
    if (!eventSession) throw new Error("event_session_missing");
    const state = new AuthoritativeState({
      connectionId: session.connectionId,
      characterId: session.characterId,
      send: async (connectionId, payload) => this.options.port.sendClientMessage(connectionId, payload),
      wallet: eventSession.walletState?.(),
      inventory: eventSession.inventoryState?.(),
    });
    const timeoutMs = this.options.timeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let acquired: EventChannel | undefined;
    let abortHandler: (() => void) | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("authority_recovery_timeout"));
      }, timeoutMs);
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(new Error("authority_recovery_aborted"));
      else {
        abortHandler = () => reject(new Error("authority_recovery_aborted"));
        signal.addEventListener("abort", abortHandler, { once: true });
      }
    });
    const connecting = eventSession.connect(state);
    void connecting.then(async (channel) => {
      if (timedOut || signal.aborted) await channel.close();
    }).catch(() => undefined);
    try {
      acquired = await Promise.race([connecting, timeout, aborted]);
      if (signal.aborted) throw new Error("authority_recovery_aborted");
      await state.publishCurrent();
      let closed = false;
      return Object.freeze({
        closeEventChannel: async () => {
          if (closed) return;
          closed = true;
          await acquired!.close();
        },
        cancelPreparedActions: async () => undefined,
      });
    } catch (error) {
      if (acquired) await acquired.close();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (abortHandler) signal.removeEventListener("abort", abortHandler);
    }
  }
}
