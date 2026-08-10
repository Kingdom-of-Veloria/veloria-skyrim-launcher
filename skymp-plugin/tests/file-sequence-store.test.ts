import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileSequenceStore } from "../src/server/file-sequence-store.js";

const streamA = "01900000-0000-7000-8000-000000000101";
const streamB = "01900000-0000-7000-8000-000000000102";
const identity = "a".repeat(64);
const directories: string[] = [];

async function storePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "veloria-sequence-"));
  directories.push(directory);
  return join(directory, "sequences.json");
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(async (directory) => rm(directory, { recursive: true, force: true })));
});

describe("FileSequenceStore", () => {
  it("persists an applied position before running after-commit work", async () => {
    const path = await storePath();
    const store = new FileSequenceStore(path);
    let persistedAtCallback = false;

    await store.transact(streamA, async (transaction, current) => {
      expect(current).toEqual({ sequence: "0" });
      transaction.afterCommit(async () => {
        persistedAtCallback = (await readFile(path, "utf8")).includes('"sequence":"1"');
      });
      return { result: undefined, appliedPosition: { sequence: "1", identitySha256: identity } };
    });

    expect(persistedAtCallback).toBe(true);
    expect(await new FileSequenceStore(path).load(streamA)).toEqual({ sequence: "1", identitySha256: identity });
  });

  it("rolls back both the position and after-commit work", async () => {
    const path = await storePath();
    const store = new FileSequenceStore(path);
    let callbackRan = false;

    await expect(store.transact(streamA, async (transaction) => {
      transaction.afterCommit(() => { callbackRan = true; });
      throw new Error("apply_failed");
    })).rejects.toThrow("apply_failed");

    expect(callbackRan).toBe(false);
    expect(await store.load(streamA)).toBeUndefined();
  });

  it("preserves concurrent updates to different streams", async () => {
    const path = await storePath();
    const store = new FileSequenceStore(path);
    await Promise.all([streamA, streamB].map(async (streamId) => store.transact(streamId, async () => ({
      result: undefined,
      appliedPosition: { sequence: "1", identitySha256: identity },
    }))));

    expect(await store.load(streamA)).toEqual({ sequence: "1", identitySha256: identity });
    expect(await store.load(streamB)).toEqual({ sequence: "1", identitySha256: identity });
  });

  it.each([
    "not-json",
    '{"schemaVersion":1,"streams":{"01900000-0000-7000-8000-000000000101":{"sequence":"01"}}}',
    '{"schemaVersion":1,"streams":{},"extra":true}',
  ])("fails closed instead of resetting corrupt state", async (contents) => {
    const path = await storePath();
    await writeFile(path, contents, "utf8");
    await expect(new FileSequenceStore(path).load(streamA)).rejects.toThrow("sequence_store_corrupt");
    expect(await readFile(path, "utf8")).toBe(contents);
  });
});
