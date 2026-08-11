import type { AccountSession } from "./types";

export interface SessionRestoreBridge {
  restoreSession(): Promise<AccountSession | null>;
}

export class SessionBootstrap {
  #attempt: Promise<AccountSession | null> | null = null;
  #completed = false;

  restore(bridge: SessionRestoreBridge, backendReady: boolean): Promise<AccountSession | null> {
    if (!backendReady || this.#completed) return Promise.resolve(null);
    if (this.#attempt) return this.#attempt;
    const attempt = bridge.restoreSession().then((session) => {
      this.#completed = true;
      return session;
    }).finally(() => {
      if (this.#attempt === attempt) this.#attempt = null;
    });
    this.#attempt = attempt;
    return attempt;
  }
}
