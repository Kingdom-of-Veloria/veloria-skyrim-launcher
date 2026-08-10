export interface SkyMpConnectionContext {
  readonly connectionId: string;
  readonly connectionGuid: string;
  readonly actorReference: string;
  readonly worldInstance: string;
}

export interface SkyMpServerPort {
  onConnection(handler: (context: SkyMpConnectionContext) => Promise<void>): void;
  onDisconnect(handler: (connectionId: string) => Promise<void>): void;
  onClientMessage(handler: (connectionId: string, payload: unknown) => Promise<void>): void;
  sendClientMessage(connectionId: string, payload: unknown): Promise<void>;
  disconnect(connectionId: string, reasonCode: string): Promise<void>;
  getWorldInstance(connectionId: string): Promise<string | undefined>;
  isWithinInteractionRange(
    connectionId: string,
    targetReference: string,
    maxUnits: number,
  ): Promise<boolean>;
}
