import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const ClientConfigSchema = Type.Object({
  displayName: Type.Literal("Kingdoms of Veloria"),
  showWallet: Type.Boolean(),
  showInventory: Type.Boolean(),
}, { additionalProperties: false });

export interface ClientConfig {
  readonly displayName: "Kingdoms of Veloria";
  readonly showWallet: boolean;
  readonly showInventory: boolean;
}

export function decodeClientConfig(value: unknown): ClientConfig {
  if (!Value.Check(ClientConfigSchema, value)) throw new Error("client_config_invalid");
  return Object.freeze({
    displayName: value.displayName,
    showWallet: value.showWallet,
    showInventory: value.showInventory,
  });
}
