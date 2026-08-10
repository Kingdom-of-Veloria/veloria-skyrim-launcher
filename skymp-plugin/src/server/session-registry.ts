import type { ConnectionState } from "./connection-state.js";

export interface RetainedSession {
  readonly connectionId: string;
  readonly actorReference: string;
  readonly bindingId: string;
  readonly characterId: string;
  readonly eventStreamId: string;
  readonly worldInstance: string;
  state: ConnectionState;
}

export interface SessionResources {
  closeEventChannel(): Promise<void>;
  cancelPreparedActions(): Promise<void>;
}

interface RegistryEntry {
  readonly session: RetainedSession;
  resources?: SessionResources;
}

export class SessionRegistry {
  readonly #entries = new Map<string, RegistryEntry>();
  readonly #bindingOwners = new Map<string, string>();
  readonly #closing = new Map<string, Promise<void>>();

  get size(): number {
    return this.#entries.size;
  }

  connectionIds(): readonly string[] {
    return [...this.#entries.keys()];
  }

  get(connectionId: string): RetainedSession | undefined {
    return this.#entries.get(connectionId)?.session;
  }

  retain(session: RetainedSession, resources?: SessionResources): void {
    if (this.#entries.has(session.connectionId)) throw new Error("session_already_exists");
    if (this.#bindingOwners.has(session.bindingId)) throw new Error("binding_already_retained");
    const retained: RetainedSession = { ...session };
    this.#entries.set(session.connectionId, { session: retained, resources });
    this.#bindingOwners.set(session.bindingId, session.connectionId);
  }

  transition(connectionId: string, state: ConnectionState): void {
    const entry = this.#entries.get(connectionId);
    if (!entry) throw new Error("session_not_found");
    entry.session.state = state;
  }

  async attachResources(connectionId: string, resources: SessionResources): Promise<boolean> {
    const entry = this.#entries.get(connectionId);
    if (!entry) {
      await Promise.all([resources.cancelPreparedActions(), resources.closeEventChannel()]);
      return false;
    }
    if (entry.resources) throw new Error("session_resources_already_attached");
    entry.resources = resources;
    return true;
  }

  async close(connectionId: string): Promise<void> {
    const activeClose = this.#closing.get(connectionId);
    if (activeClose) return activeClose;
    const entry = this.#entries.get(connectionId);
    if (!entry) return;
    this.#entries.delete(connectionId);
    this.#bindingOwners.delete(entry.session.bindingId);
    const close = (async () => {
      if (entry.resources) {
        await Promise.all([
          entry.resources.cancelPreparedActions(),
          entry.resources.closeEventChannel(),
        ]);
      }
    })();
    this.#closing.set(connectionId, close);
    try {
      await close;
    } finally {
      this.#closing.delete(connectionId);
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.connectionIds().map(async (connectionId) => this.close(connectionId)));
  }
}
