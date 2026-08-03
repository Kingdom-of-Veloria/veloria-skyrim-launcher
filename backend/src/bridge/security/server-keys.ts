import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerKeyVersion {
  version: string;
  secret: Uint8Array;
}

export interface ServerKeys {
  serverId: string;
  current: ServerKeyVersion;
  next?: ServerKeyVersion;
}

export interface ServerKeyProvider {
  getServerKeys(serverId: string): Promise<ServerKeys | null>;
}

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const repositoryRoot = path.resolve(backendRoot, "..");
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;

function invalidKeyFile(): never {
  throw new Error("server_key_file_invalid");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key));
}

function parseKey(value: unknown): ServerKeyVersion {
  if (!isRecord(value) || !hasExactKeys(value, ["version", "secret"])) return invalidKeyFile();
  if (typeof value.version !== "string" || !versionPattern.test(value.version)) return invalidKeyFile();
  if (typeof value.secret !== "string" || !base64UrlPattern.test(value.secret)) return invalidKeyFile();
  const secret = Buffer.from(value.secret, "base64url");
  if (secret.length < 32 || secret.toString("base64url") !== value.secret) return invalidKeyFile();
  return { version: value.version, secret };
}

export function parseServerKeyDocument(document: unknown): ReadonlyMap<string, ServerKeys> {
  if (!isRecord(document) || !hasExactKeys(document, ["schemaVersion", "servers"])) return invalidKeyFile();
  if (document.schemaVersion !== 1 || !Array.isArray(document.servers)) return invalidKeyFile();

  const result = new Map<string, ServerKeys>();
  for (const value of document.servers) {
    if (!isRecord(value) || !hasExactKeys(value, ["serverId", "current"], ["next"])) return invalidKeyFile();
    if (typeof value.serverId !== "string" || !uuidPattern.test(value.serverId) || result.has(value.serverId)) {
      return invalidKeyFile();
    }
    const current = parseKey(value.current);
    const next = value.next === undefined ? undefined : parseKey(value.next);
    if (next?.version === current.version) return invalidKeyFile();
    result.set(value.serverId, next ? { serverId: value.serverId, current, next } : {
      serverId: value.serverId,
      current,
    });
  }
  return result;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.normalize(root), path.normalize(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export class FileServerKeyProvider implements ServerKeyProvider {
  constructor(private readonly filePath: string) {}

  async getServerKeys(serverId: string): Promise<ServerKeys | null> {
    try {
      if (!path.isAbsolute(this.filePath) || isInside(repositoryRoot, this.filePath) || isInside(backendRoot, this.filePath)) {
        return invalidKeyFile();
      }
      const parsed = parseServerKeyDocument(JSON.parse(await readFile(this.filePath, "utf8")));
      const keys = parsed.get(serverId);
      if (!keys) return null;
      return {
        serverId: keys.serverId,
        current: { version: keys.current.version, secret: Buffer.from(keys.current.secret) },
        ...(keys.next ? { next: { version: keys.next.version, secret: Buffer.from(keys.next.secret) } } : {}),
      };
    } catch {
      return invalidKeyFile();
    }
  }
}
