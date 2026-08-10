import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { PendingActionRecord, PendingActionStore } from "@kingdoms-of-veloria/account-api/reference-skymp-adapter";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

interface StoredAction {
  readonly bindingId: string;
  readonly correlationId: string;
  readonly exactBodyBase64: string;
}

function invalid(): never { throw new Error("pending_action_store_corrupt"); }

function decode(contents: string): Map<string, StoredAction> {
  let value: unknown;
  try { value = JSON.parse(contents) as unknown; } catch { return invalid(); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  const root = value as Record<string, unknown>;
  if (Object.keys(root).length !== 2 || root.schemaVersion !== 1
    || typeof root.actions !== "object" || root.actions === null || Array.isArray(root.actions)) return invalid();
  const actions = new Map<string, StoredAction>();
  for (const [handle, candidate] of Object.entries(root.actions as Record<string, unknown>)) {
    if (!UUID_V7.test(handle) || typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return invalid();
    const action = candidate as Record<string, unknown>;
    if (Object.keys(action).length !== 3 || !UUID.test(String(action.bindingId))
      || !UUID_V7.test(String(action.correlationId)) || typeof action.exactBodyBase64 !== "string"
      || action.exactBodyBase64.length > 700_000 || !BASE64.test(action.exactBodyBase64)) return invalid();
    const bytes = Buffer.from(action.exactBodyBase64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > 512 * 1024 || bytes.toString("base64") !== action.exactBodyBase64) return invalid();
    actions.set(handle, Object.freeze({
      bindingId: String(action.bindingId), correlationId: String(action.correlationId), exactBodyBase64: action.exactBodyBase64,
    }));
  }
  return actions;
}

function encode(actions: ReadonlyMap<string, StoredAction>): string {
  return JSON.stringify({
    schemaVersion: 1,
    actions: Object.fromEntries([...actions.entries()].sort(([a], [b]) => a.localeCompare(b))),
  });
}

export class FilePendingActionStore implements PendingActionStore {
  #tail: Promise<void> = Promise.resolve();
  constructor(private readonly path: string) {}

  async save(record: PendingActionRecord): Promise<void> {
    await this.#exclusive(async (actions) => {
      if (!UUID_V7.test(record.handle) || !UUID.test(record.bindingId) || !UUID_V7.test(record.correlationId)
        || !(record.exactBody instanceof Uint8Array) || record.exactBody.byteLength === 0
        || record.exactBody.byteLength > 512 * 1024) throw new Error("pending_action_invalid");
      const stored = Object.freeze({
        bindingId: record.bindingId,
        correlationId: record.correlationId,
        exactBodyBase64: Buffer.from(record.exactBody).toString("base64"),
      });
      const existing = actions.get(record.handle);
      if (existing && JSON.stringify(existing) !== JSON.stringify(stored)) throw new Error("pending_action_conflict");
      actions.set(record.handle, stored);
      await this.#persist(actions);
    });
  }

  async load(handle: string): Promise<PendingActionRecord | undefined> {
    if (!UUID_V7.test(handle)) throw new Error("pending_action_invalid");
    return await this.#exclusive(async (actions) => {
      const stored = actions.get(handle);
      return stored ? Object.freeze({
        handle, bindingId: stored.bindingId, correlationId: stored.correlationId,
        exactBody: new Uint8Array(Buffer.from(stored.exactBodyBase64, "base64")),
      }) : undefined;
    });
  }

  async delete(handle: string): Promise<void> {
    if (!UUID_V7.test(handle)) throw new Error("pending_action_invalid");
    await this.#exclusive(async (actions) => {
      actions.delete(handle);
      await this.#persist(actions);
    });
  }

  async #exclusive<T>(operation: (actions: Map<string, StoredAction>) => Promise<T>): Promise<T> {
    const run = this.#tail.then(async () => operation(await this.#read()));
    this.#tail = run.then(() => undefined, () => undefined);
    return await run;
  }

  async #read(): Promise<Map<string, StoredAction>> {
    try { return decode(await readFile(this.path, "utf8")); }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return new Map();
      throw error;
    }
  }

  async #persist(actions: ReadonlyMap<string, StoredAction>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const next = `${this.path}.next`;
    const file = await open(next, "w", 0o600);
    try { await file.writeFile(encode(actions), "utf8"); await file.sync(); } finally { await file.close(); }
    await rename(next, this.path);
  }
}
