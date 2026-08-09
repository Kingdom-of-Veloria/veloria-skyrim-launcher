export interface BridgeReadinessOptions {
  mysql: { probe(): Promise<boolean> };
  redis?: { probe(): Promise<boolean> };
  workerSample(): { sampledAtMs: number; failed: boolean } | undefined;
  shutdownStarted(): boolean;
  clock?: { nowMs(): number };
  timeoutMs?: number;
  cacheMs?: number;
  maximumWorkerSampleAgeMs?: number;
}

export class BridgeReadiness {
  readonly #timeoutMs: number;
  readonly #cacheMs: number;
  readonly #maximumWorkerSampleAgeMs: number;
  #inFlight: Promise<boolean> | undefined;
  #cached: { value: boolean; expiresAtMs: number } | undefined;

  constructor(private readonly options: BridgeReadinessOptions) {
    this.#timeoutMs = options.timeoutMs ?? 1_000;
    this.#cacheMs = options.cacheMs ?? 250;
    this.#maximumWorkerSampleAgeMs = options.maximumWorkerSampleAgeMs ?? 10_000;
    if (![this.#timeoutMs, this.#cacheMs, this.#maximumWorkerSampleAgeMs].every((value) =>
      Number.isSafeInteger(value) && value >= 1 && value <= 60_000)) {
      throw new Error("bridge_readiness_invalid");
    }
  }

  check(): Promise<boolean> {
    if (this.options.shutdownStarted()) return Promise.resolve(false);
    const now = this.nowMs();
    if (this.#cached && now <= this.#cached.expiresAtMs) return Promise.resolve(this.#cached.value);
    if (this.#inFlight) return this.#inFlight;
    const probe = this.probe().then((value) => {
      this.#cached = { value, expiresAtMs: this.nowMs() + this.#cacheMs };
      return value;
    }, () => false).finally(() => {
      if (this.#inFlight === probe) this.#inFlight = undefined;
    });
    this.#inFlight = probe;
    return probe;
  }

  private async probe(): Promise<boolean> {
    if (this.options.shutdownStarted()) return false;
    const dependencies = [this.options.mysql.probe(), ...(this.options.redis ? [this.options.redis.probe()] : [])];
    const healthy = await this.withTimeout(Promise.all(dependencies));
    if (!healthy || healthy.some((value) => value !== true) || this.options.shutdownStarted()) return false;
    const sample = this.options.workerSample();
    const now = this.nowMs();
    return sample !== undefined && !sample.failed && Number.isFinite(sample.sampledAtMs) &&
      sample.sampledAtMs <= now && now - sample.sampledAtMs <= this.#maximumWorkerSampleAgeMs;
  }

  private nowMs(): number {
    return this.options.clock?.nowMs() ?? Date.now();
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work.catch(() => undefined),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.#timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
