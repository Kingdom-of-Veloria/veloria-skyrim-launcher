import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeServerPackage } from "./write-package.mjs";

test("writes a deterministic server-only Veloria plugin package", async () => {
  const root = await mkdtemp(join(tmpdir(), "veloria-server-package-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    const one = await writeServerPackage({ outputDirectory: first, sourceDateEpoch: 1_723_168_800 });
    const two = await writeServerPackage({ outputDirectory: second, sourceDateEpoch: 1_723_168_800 });
    assert.deepEqual(one.files.map((file) => file.path), ["server/VeloriaBridgeServer.js"]);
    assert.equal(one.packageSha256, two.packageSha256);
    assert.deepEqual(
      await readFile(join(first, "server", "VeloriaBridgeServer.js")),
      await readFile(join(second, "server", "VeloriaBridgeServer.js")),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
