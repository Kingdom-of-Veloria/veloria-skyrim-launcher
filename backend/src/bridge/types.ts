export interface BridgeConfig {
  redisUrl: string | undefined;
  serverKeysFile: string | undefined;
  channelKeysFile: string | undefined;
  operatorKeysFile: string | undefined;
  hmacClockSkewSeconds: 30;
  nonceTtlSeconds: 120;
}

export interface BridgeClock {
  now(): Date;
}

export interface BridgeRandom {
  bytes(length: number): Uint8Array;
  uuidV7(): string;
}
