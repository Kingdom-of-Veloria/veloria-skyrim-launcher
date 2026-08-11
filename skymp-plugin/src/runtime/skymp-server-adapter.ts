import type { SkyMpConnectionContext, SkyMpServerPort } from "./server-port.js";

type ConnectionHandler = Parameters<SkyMpServerPort["onConnection"]>[0];
type DisconnectHandler = Parameters<SkyMpServerPort["onDisconnect"]>[0];
type MessageHandler = Parameters<SkyMpServerPort["onClientMessage"]>[0];

type ScampEvent = "connect" | "disconnect" | "customPacket";

export interface PinnedScampNative {
  on(event: "connect", handler: (userId: number) => void): void;
  on(event: "disconnect", handler: (userId: number) => void): void;
  on(event: "customPacket", handler: (userId: number, content: string) => void): void;
  getUserGuid(userId: number): string;
  isConnected(userId: number): boolean;
  getUserActor(userId: number): number;
  getActorPos(actorId: number): number[];
  getActorCellOrWorld(actorId: number): number;
  sendCustomPacket(userId: number, jsonContent: string): void;
  kick(userId: number): void;
}

function userId(value: string): number {
  if (!/^(0|[1-9][0-9]{0,9})$/u.test(value)) throw new Error("connection_id_invalid");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("connection_id_invalid");
  return parsed;
}

function actorId(value: string): number {
  if (!/^(0|[1-9][0-9]{0,9})$/u.test(value)) throw new Error("actor_reference_invalid");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error("actor_reference_invalid");
  return parsed;
}

function finitePosition(value: number[]): readonly [number, number, number] {
  if (value.length < 3 || !value.slice(0, 3).every(Number.isFinite)) throw new Error("position_unavailable");
  return [value[0]!, value[1]!, value[2]!];
}

export function createSkyMpServerPort(
  scamp: PinnedScampNative,
  options: { onError(error: unknown): void },
): SkyMpServerPort {
  const guard = (operation: () => void | Promise<void>): void => {
    try { void Promise.resolve(operation()).catch(options.onError); } catch (error) { options.onError(error); }
  };
  return Object.freeze({
    onConnection: (handler: ConnectionHandler) => {
      scamp.on("connect", (id) => guard(async () => {
        if (!scamp.isConnected(id)) return;
        const context: SkyMpConnectionContext = Object.freeze({
          connectionId: String(id),
          connectionGuid: scamp.getUserGuid(id),
          actorReference: String(scamp.getUserActor(id)),
          worldInstance: String(scamp.getActorCellOrWorld(scamp.getUserActor(id))),
        });
        await handler(context);
      }));
    },
    onDisconnect: (handler: DisconnectHandler) => { scamp.on("disconnect", (id) => guard(async () => handler(String(id)))); },
    onClientMessage: (handler: MessageHandler) => {
      scamp.on("customPacket", (id, content) => guard(async () => {
        if (content.length > 65_536) throw new Error("client_packet_invalid");
        let payload: unknown;
        try { payload = JSON.parse(content) as unknown; } catch { throw new Error("client_packet_invalid"); }
        await handler(String(id), payload);
      }));
    },
    sendClientMessage: async (connectionId: string, payload: unknown) => {
      const id = userId(connectionId);
      if (!scamp.isConnected(id)) throw new Error("connection_unavailable");
      scamp.sendCustomPacket(id, JSON.stringify(payload));
    },
    disconnect: async (connectionId: string) => { scamp.kick(userId(connectionId)); },
    getWorldInstance: async (connectionId: string) => {
      const id = userId(connectionId);
      if (!scamp.isConnected(id)) return undefined;
      return String(scamp.getActorCellOrWorld(scamp.getUserActor(id)));
    },
    isWithinInteractionRange: async (connectionId: string, targetReference: string, maxUnits: number) => {
      if (!Number.isFinite(maxUnits) || maxUnits < 0) throw new Error("interaction_range_invalid");
      const id = userId(connectionId);
      if (!scamp.isConnected(id)) return false;
      const source = finitePosition(scamp.getActorPos(scamp.getUserActor(id)));
      const target = finitePosition(scamp.getActorPos(actorId(targetReference)));
      const squared = source.reduce((total, coordinate, index) => {
        const difference = coordinate - target[index]!;
        return total + difference * difference;
      }, 0);
      return squared <= maxUnits * maxUnits;
    },
  });
}
