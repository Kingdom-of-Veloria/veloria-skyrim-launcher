export interface SupervisedWorker {
  start(signal: AbortSignal): Promise<void> | void;
  drain(deadline: Date): Promise<boolean>;
}

export interface ShutdownSocket {
  close(code: number, reason: string): void | Promise<void>;
}

export class ActiveSocketRegistry {
  readonly #sockets = new Set<ShutdownSocket>();

  track(socket: ShutdownSocket): () => void {
    this.#sockets.add(socket);
    let tracked = true;
    return () => {
      if (!tracked) return;
      tracked = false;
      this.#sockets.delete(socket);
    };
  }

  async closeAll(code: number, reason: string): Promise<void> {
    const sockets = [...this.#sockets];
    this.#sockets.clear();
    await Promise.allSettled(sockets.map(async (socket) => await socket.close(code, reason)));
  }
}

export class WorkerSupervisor {
  readonly #abort = new AbortController();
  #started = false;
  #closing = false;
  #workerFailed = false;
  #shutdown: Promise<void> | undefined;

  constructor(private readonly options: {
    workers: readonly SupervisedWorker[];
    sockets: { closeAll(code: number, reason: string): void | Promise<void> };
    redis: { close(): Promise<void> };
    pool?: { end(): Promise<void> };
    clock?: { now(): Date };
    drainTimeoutMs?: number;
  }) {
    const timeout = options.drainTimeoutMs ?? 15_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 15_000) {
      throw new Error("worker_supervisor_invalid");
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    for (const worker of this.options.workers) {
      Promise.resolve(worker.start(this.#abort.signal)).catch(() => { this.#workerFailed = true; });
    }
  }

  assertMutationAllowed(): void {
    if (this.#closing) throw new Error("temporarily_unavailable");
  }

  get closing(): boolean { return this.#closing; }
  get workerFailed(): boolean { return this.#workerFailed; }

  shutdown(): Promise<void> {
    this.#shutdown ??= this.performShutdown();
    return this.#shutdown;
  }

  private async performShutdown(): Promise<void> {
    this.#closing = true;
    this.#abort.abort();
    const clock = this.options.clock ?? { now: () => new Date() };
    const timeout = this.options.drainTimeoutMs ?? 15_000;
    const deadline = new Date(clock.now().getTime() + timeout);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadlineReached = false;
    const timeoutReached = new Promise<void>((resolve) => { timer = setTimeout(() => {
      deadlineReached = true;
      resolve();
    }, timeout); });
    const settleWithinDeadline = async (work: Promise<unknown>): Promise<boolean> => await Promise.race([
      work.then(() => true as const, () => true as const),
      deadlineReached
        ? new Promise<false>((resolve) => { setTimeout(() => resolve(false), 0); })
        : timeoutReached.then(() => false as const),
    ]);
    const drainsSettled = Promise.allSettled(this.options.workers.map(async (worker) => await worker.drain(deadline)))
      .then(() => {});
    await settleWithinDeadline(drainsSettled);
    const socketsSettled = await settleWithinDeadline(Promise.resolve()
      .then(async () => await this.options.sockets.closeAll(1013, "temporarily_unavailable")));
    if (socketsSettled) {
      const resourcesSettled = Promise.allSettled([
        this.options.redis.close(),
        this.options.pool?.end() ?? Promise.resolve(),
      ]).then(() => {});
      await settleWithinDeadline(resourcesSettled);
    }
    if (timer) clearTimeout(timer);
  }
}
