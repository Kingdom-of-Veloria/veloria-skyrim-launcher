import type { SkyrimInventoryStackView, SkyrimWorldDropView } from "../runtime/client-port.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DECIMAL = /^(0|[1-9][0-9]{0,18})$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,18}$/u;
const VERSION = /^[1-9][0-9]{0,19}$/u;
const MAX_SIGNED = 9_223_372_036_854_775_807n;
const MAX_UNSIGNED = 18_446_744_073_709_551_615n;
const APPROVAL_URL = "https://account.kingdomsofveloria.com/link-game";

export type ServerMessageV1 =
  | Readonly<{ type: "veloria.durable-input.v1"; enabled: boolean }>
  | Readonly<{
      type: "veloria.account-link.prompt.v1";
      schemaVersion: 1;
      userCode: string;
      verificationUri: typeof APPROVAL_URL;
      expiresAt: string;
    }>
  | Readonly<{ type: "wallet.confirmed.v1"; balanceMinor: string; walletVersion: string }>
  | Readonly<{ type: "inventory.confirmed.v1"; inventoryVersion: string; stacks: readonly SkyrimInventoryStackView[] }>
  | Readonly<{ type: "drop.confirmed.v1"; drop: SkyrimWorldDropView }>;

function invalid(): never { throw new Error("server_message_invalid"); }

function exact(value: unknown, keys: readonly string[]): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => actual.includes(key))) invalid();
  return value as Readonly<Record<string, unknown>>;
}

function decimal(value: unknown, positive: boolean, maximum: bigint): value is string {
  const pattern = positive ? POSITIVE_DECIMAL : DECIMAL;
  if (typeof value !== "string" || !pattern.test(value)) return false;
  try { return BigInt(value) <= maximum; } catch { return false; }
}

function version(value: unknown): value is string {
  if (typeof value !== "string" || !VERSION.test(value)) return false;
  try { return BigInt(value) <= MAX_UNSIGNED; } catch { return false; }
}

function stack(value: unknown): SkyrimInventoryStackView {
  const record = exact(value, ["stackId", "itemDefinitionId", "quantity"]);
  if (typeof record.stackId !== "string" || !UUID.test(record.stackId)
    || typeof record.itemDefinitionId !== "string" || !UUID.test(record.itemDefinitionId)
    || !decimal(record.quantity, true, MAX_SIGNED)) invalid();
  return Object.freeze({ stackId: record.stackId, itemDefinitionId: record.itemDefinitionId, quantity: record.quantity });
}

function worldDrop(value: unknown): SkyrimWorldDropView {
  const record = exact(value, ["dropId", "itemDefinitionId", "quantity", "state", "dropVersion"]);
  if (typeof record.dropId !== "string" || !UUID.test(record.dropId)
    || typeof record.itemDefinitionId !== "string" || !UUID.test(record.itemDefinitionId)
    || !decimal(record.quantity, true, MAX_SIGNED)
    || (record.state !== "available" && record.state !== "claimed") || !version(record.dropVersion)) invalid();
  return Object.freeze({
    dropId: record.dropId, itemDefinitionId: record.itemDefinitionId, quantity: record.quantity,
    state: record.state, dropVersion: record.dropVersion,
  });
}

function canonicalExpiry(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

export function decodeServerMessageV1(value: unknown): ServerMessageV1 {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("type" in value)) invalid();
  if (value.type === "veloria.durable-input.v1") {
    const record = exact(value, ["type", "enabled"]);
    if (typeof record.enabled !== "boolean") invalid();
    return Object.freeze({ type: value.type, enabled: record.enabled });
  }
  if (value.type === "veloria.account-link.prompt.v1") {
    const record = exact(value, ["type", "schemaVersion", "userCode", "verificationUri", "expiresAt"]);
    if (record.schemaVersion !== 1 || typeof record.userCode !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(record.userCode)
      || record.verificationUri !== APPROVAL_URL || !canonicalExpiry(record.expiresAt)) invalid();
    return Object.freeze({ type: value.type, schemaVersion: 1, userCode: record.userCode,
      verificationUri: APPROVAL_URL, expiresAt: record.expiresAt });
  }
  if (value.type === "wallet.confirmed.v1") {
    const record = exact(value, ["type", "balanceMinor", "walletVersion"]);
    if (!decimal(record.balanceMinor, false, MAX_SIGNED) || !version(record.walletVersion)) invalid();
    return Object.freeze({ type: value.type, balanceMinor: record.balanceMinor, walletVersion: record.walletVersion });
  }
  if (value.type === "inventory.confirmed.v1") {
    const record = exact(value, ["type", "inventoryVersion", "stacks"]);
    if (!version(record.inventoryVersion) || !Array.isArray(record.stacks) || record.stacks.length > 2_048) invalid();
    const stacks = record.stacks.map(stack);
    if (new Set(stacks.map((entry) => entry.stackId)).size !== stacks.length) invalid();
    return Object.freeze({ type: value.type, inventoryVersion: record.inventoryVersion, stacks: Object.freeze(stacks) });
  }
  if (value.type === "drop.confirmed.v1") {
    const record = exact(value, ["type", "drop"]);
    return Object.freeze({ type: value.type, drop: worldDrop(record.drop) });
  }
  return invalid();
}
