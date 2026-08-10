export interface SkyrimInventoryStackView {
  readonly stackId: string;
  readonly itemDefinitionId: string;
  readonly quantity: string;
}

export interface SkyrimWorldDropView {
  readonly dropId: string;
  readonly itemDefinitionId: string;
  readonly quantity: string;
  readonly state: "available" | "claimed";
  readonly dropVersion: string;
}

export interface SkyrimClientPort {
  onServerMessage(handler: (payload: unknown) => void): void;
  sendServerMessage(payload: unknown): void;
  showNotification(message: string): void;
  setDurableInputEnabled(enabled: boolean): void;
  renderWallet(balanceMinor: string): void;
  renderInventory(stacks: readonly SkyrimInventoryStackView[]): void;
  renderDrop(drop: SkyrimWorldDropView): void;
  openApprovalPage(url: string): void;
}
