import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  DurableSequenceStore,
  DurableStreamPosition,
} from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SEQUENCE = /^(0|[1-9][0-9]{0,19})$/u;
const IDENTITY = /^[0-9a-f]{64}$/u;
const MAX_SEQUENCE = 18_446_744_073_709_551_615n;

export interface SequenceFileV1 {
  readonly schemaVersion: 1;
  readonly streams: Readonly<Record<string, DurableStreamPosition>>;
}

export class FileSequenceTransaction {
  readonly #callbacks: Array<() => void | Promise<void>> = [];

  afterCommit(callback: () => void | Promise<void>): void {
    this.#callbacks.push(callback);
  }

  async committed(): Promise<void> {
    for (const callback of this.#callbacks) await callback();
  }
}

function corrupt(): never {
  throw new Error("sequence_store_corrupt");
}

function exactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function validSequence(value: unknown): value is string {
  if (typeof value !== "string" || !SEQUENCE.test(value)) return false;
  try { return BigInt(value) <= MAX_SEQUENCE; } catch { return false; }
}

function decode(contents: string): Map<string, DurableStreamPosition> {
  let value: unknown;
  try { value = JSON.parse(contents) as unknown; } catch { return corrupt(); }
  if (!exactRecord(value, ["schemaVersion", "streams"]) || value.schemaVersion !== 1
    || typeof value.streams !== "object" || value.streams === null || Array.isArray(value.streams)) return corrupt();
  const streams = new Map<string, DurableStreamPosition>();
  for (const [streamId, candidate] of Object.entries(value.streams)) {
    if (!UUID.test(streamId) || !exactRecord(candidate, ["sequence"])
      && !exactRecord(candidate, ["sequence", "identitySha256"])) return corrupt();
    if (!validSequence(candidate.sequence)
      || (candidate.identitySha256 !== undefined
        && (typeof candidate.identitySha256 !== "string" || !IDENTITY.test(candidate.identitySha256)))) return corrupt();
    streams.set(streamId, Object.freeze({
      sequence: candidate.sequence,
      ...(candidate.identitySha256 === undefined ? {} : { identitySha256: candidate.identitySha256 }),
    }));
  }
  return streams;
}

function encode(streams: ReadonlyMap<string, DurableStreamPosition>): string {
  const ordered = [...streams.entries()].sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify({
    schemaVersion: 1,
    streams: Object.fromEntries(ordered.map(([streamId, position]) => [streamId, {
      sequence: position.sequence,
      ...(position.identitySha256 === undefined ? {} : { identitySha256: position.identitySha256 }),
    }])),
  });
}

export class FileSequenceStore implements DurableSequenceStore<FileSequenceTransaction> {
  #streams: Map<string, DurableStreamPosition> | undefined;
  #initialization: Promise<void> | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async #initialize(): Promise<void> {
    if (this.#streams) return;
    this.#initialization ??= (async () => {
      try {
        this.#streams = decode(await readFile(this.path, "utf8"));
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
          this.#streams = new Map();
          return;
        }
        throw error;
      }
    })();
    await this.#initialization;
  }

  async load(streamId: string): Promise<DurableStreamPosition | undefined> {
    if (!UUID.test(streamId)) throw new Error("sequence_stream_invalid");
    await this.#initialize();
    const position = this.#streams!.get(streamId);
    return position ? Object.freeze({ ...position }) : undefined;
  }

  async transact<TResult>(
    streamId: string,
    operation: (
      transaction: FileSequenceTransaction,
      currentPosition: DurableStreamPosition,
    ) => Promise<{ result: TResult; appliedPosition?: DurableStreamPosition }>,
  ): Promise<TResult> {
    if (!UUID.test(streamId)) throw new Error("sequence_stream_invalid");
    const run = this.#tail.then(async () => {
      await this.#initialize();
      const current = this.#streams!.get(streamId) ?? Object.freeze({ sequence: "0" });
      const transaction = new FileSequenceTransaction();
      const completed = await operation(transaction, Object.freeze({ ...current }));
      if (!completed.appliedPosition) return completed.result;
      if (!validSequence(completed.appliedPosition.sequence)
        || (completed.appliedPosition.identitySha256 !== undefined
          && !IDENTITY.test(completed.appliedPosition.identitySha256))) throw new Error("sequence_position_invalid");
      const nextStreams = new Map(this.#streams);
      nextStreams.set(streamId, Object.freeze({ ...completed.appliedPosition }));
      await this.#persist(nextStreams);
      this.#streams = nextStreams;
      await transaction.committed();
      return completed.result;
    });
    this.#tail = run.then(() => undefined, () => undefined);
    return await run;
  }

  async #persist(streams: ReadonlyMap<string, DurableStreamPosition>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const nextPath = `${this.path}.next`;
    const file = await open(nextPath, "w", 0o600);
    try {
      await file.writeFile(encode(streams), "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(nextPath, this.path);
  }
}
