import type { SkyrimClientPort } from "../runtime/client-port.js";
import { decodeServerMessageV1 } from "./message-contract.js";

export interface VeloriaClient {
  start(): void;
  handle(payload: unknown): boolean;
}

export function createVeloriaClient(port: SkyrimClientPort): VeloriaClient {
  let started = false;
  const handle = (payload: unknown): boolean => {
    let message;
    try { message = decodeServerMessageV1(payload); } catch { return false; }
    if (message.type === "veloria.durable-input.v1") port.setDurableInputEnabled(message.enabled);
    else if (message.type === "veloria.account-link.prompt.v1") {
      port.showNotification(`Link account with code ${message.userCode}`);
      port.openApprovalPage(message.verificationUri);
    } else if (message.type === "wallet.confirmed.v1") port.renderWallet(message.balanceMinor);
    else if (message.type === "inventory.confirmed.v1") port.renderInventory(message.stacks);
    else port.renderDrop(message.drop);
    return true;
  };
  return Object.freeze({
    start: () => {
      if (started) return;
      started = true;
      port.setDurableInputEnabled(false);
      port.onServerMessage(handle);
    },
    handle,
  });
}
