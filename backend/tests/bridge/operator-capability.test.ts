import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileOperatorCapabilityProvider } from "../../src/bridge/operations/operator-capabilities.js";

describe("operator capability provider", () => {
  it("loads only external hash-only capabilities and fails closed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "veloria-operator-"));
    const file = path.join(directory, "operator-capabilities.json");
    const capability = Buffer.alloc(32, 9).toString("base64url");
    await writeFile(file, JSON.stringify({ schemaVersion: 1, operators: [{
      operatorId: "operator:synthetic-one", status: "active",
      capabilitySha256: createHash("sha256").update(capability).digest("hex"),
    }] }));
    const provider = new FileOperatorCapabilityProvider(file);
    await expect(provider.authenticate(capability)).resolves.toEqual({ operatorId: "operator:synthetic-one" });
    await expect(provider.authenticate(Buffer.alloc(32, 8).toString("base64url"))).resolves.toBeNull();
    expect(await provider.authenticate(capability)).not.toHaveProperty("capability");
  });
});
