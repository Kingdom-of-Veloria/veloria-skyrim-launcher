import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FilePendingActionStore } from "../src/server/file-pending-action-store.js";

const record = Object.freeze({
  handle: "018f1f45-7c6b-7abc-8def-0123456789ab",
  bindingId: "018f1f45-7c6b-4abc-8def-0123456789ab",
  correlationId: "018f1f45-7c6b-7abc-8def-1123456789ab",
  exactBody: new TextEncoder().encode('{"safe":true}'),
});

describe("FilePendingActionStore", () => {
  it("persists exact bytes across store instances and deletes atomically", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veloria-pending-"));
    const path = join(directory, "pending-actions.json");
    await new FilePendingActionStore(path).save(record);
    const loaded = await new FilePendingActionStore(path).load(record.handle);
    expect(loaded).toEqual(record);
    await new FilePendingActionStore(path).delete(record.handle);
    expect(await new FilePendingActionStore(path).load(record.handle)).toBeUndefined();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ schemaVersion: 1, actions: {} });
  });

  it("fails closed on corrupt state and conflicting handles", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veloria-pending-"));
    const path = join(directory, "pending-actions.json");
    const store = new FilePendingActionStore(path);
    await store.save(record);
    await expect(store.save({ ...record, bindingId: "018f1f45-7c6b-4abc-8def-1123456789ab" }))
      .rejects.toThrow("pending_action_conflict");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(path, "{}", "utf8"));
    await expect(new FilePendingActionStore(path).load(record.handle)).rejects.toThrow("pending_action_store_corrupt");
  });
});
