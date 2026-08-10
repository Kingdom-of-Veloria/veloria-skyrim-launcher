import { Debug, mpClientPlugin, on, win32 } from "@skyrim-platform/skyrim-platform";
import { createVeloriaClient, type VeloriaClient } from "../client/veloria-client.js";
import type { SkyrimClientPort, SkyrimInventoryStackView, SkyrimWorldDropView } from "./client-port.js";

export function createSkyrimPlatformClientPort(): SkyrimClientPort {
  let durableInputEnabled = false;
  const port: SkyrimClientPort = {
    onServerMessage: (handler) => {
      on("tick", () => {
        mpClientPlugin.tick((packetType, jsonContent) => {
          if (packetType !== "message" || jsonContent.length > 65_536) return;
          try { handler(JSON.parse(jsonContent) as unknown); } catch { /* invalid packets are ignored */ }
        });
      });
    },
    sendServerMessage: (payload) => {
      if (!durableInputEnabled) return;
      mpClientPlugin.send(JSON.stringify(payload), true);
    },
    showNotification: (message) => { Debug.notification(message); },
    setDurableInputEnabled: (enabled) => { durableInputEnabled = enabled; },
    renderWallet: (balanceMinor) => { Debug.notification(`Gold: ${balanceMinor}`); },
    renderInventory: (stacks: readonly SkyrimInventoryStackView[]) => {
      Debug.notification(`Inventory synchronized: ${stacks.length} stacks`);
    },
    renderDrop: (drop: SkyrimWorldDropView) => {
      Debug.notification(`World drop ${drop.state}: ${drop.quantity}`);
    },
    openApprovalPage: (url) => { win32.loadUrl(url); },
  };
  return Object.freeze(port);
}

export function startVeloriaBridgeClient(): VeloriaClient {
  const client = createVeloriaClient(createSkyrimPlatformClientPort());
  client.start();
  return client;
}
