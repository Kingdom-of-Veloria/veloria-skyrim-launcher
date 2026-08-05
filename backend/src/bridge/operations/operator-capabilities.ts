import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface OperatorCapabilityProvider {
  authenticate(capability: string): Promise<{ operatorId: string } | null>;
}

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const repositoryRoot = path.resolve(backendRoot, "..");
const operatorPattern = /^operator:[A-Za-z0-9._-]{1,119}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;
const capabilityPattern = /^[A-Za-z0-9_-]{43,128}$/u;

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function parse(document: unknown): readonly { operatorId: string; digest: Buffer }[] {
  if (typeof document !== "object" || document === null || Array.isArray(document)
    || Object.keys(document).sort().join(",") !== "operators,schemaVersion"
    || (document as { schemaVersion?: unknown }).schemaVersion !== 1
    || !Array.isArray((document as { operators?: unknown }).operators)) throw new Error("operator_capability_file_invalid");
  const operators = (document as { operators: unknown[] }).operators;
  if (operators.length < 1 || operators.length > 64) throw new Error("operator_capability_file_invalid");
  const result = operators.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)
      || Object.keys(entry).sort().join(",") !== "capabilitySha256,operatorId,status") throw new Error("operator_capability_file_invalid");
    const value = entry as Record<string, unknown>;
    if (typeof value.operatorId !== "string" || !operatorPattern.test(value.operatorId)
      || value.status !== "active" || typeof value.capabilitySha256 !== "string"
      || !digestPattern.test(value.capabilitySha256)) throw new Error("operator_capability_file_invalid");
    return { operatorId: value.operatorId, digest: Buffer.from(value.capabilitySha256, "hex") };
  });
  if (new Set(result.map(({ operatorId }) => operatorId)).size !== result.length) throw new Error("operator_capability_file_invalid");
  return result;
}

export class FileOperatorCapabilityProvider implements OperatorCapabilityProvider {
  constructor(private readonly filePath: string) {}

  async authenticate(capability: string): Promise<{ operatorId: string } | null> {
    try {
      if (!path.isAbsolute(this.filePath) || inside(repositoryRoot, this.filePath) || inside(backendRoot, this.filePath)
        || !capabilityPattern.test(capability)) throw new Error();
      const supplied = createHash("sha256").update(capability, "utf8").digest();
      let matched: string | null = null;
      for (const operator of parse(JSON.parse(await readFile(this.filePath, "utf8")))) {
        if (timingSafeEqual(supplied, operator.digest)) matched = operator.operatorId;
      }
      return matched ? Object.freeze({ operatorId: matched }) : null;
    } catch {
      if (capabilityPattern.test(capability)) throw new Error("operator_capability_file_invalid");
      return null;
    }
  }
}
