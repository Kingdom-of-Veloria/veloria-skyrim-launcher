const canonicalUuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class UuidConversionError extends Error {
  constructor() {
    super("uuid_invalid");
    this.name = "UuidConversionError";
  }
}

export function uuidToBuffer(value: string): Buffer {
  if (!canonicalUuidPattern.test(value)) {
    throw new UuidConversionError();
  }
  return Buffer.from(value.replaceAll("-", ""), "hex");
}

export function bufferToUuid(value: Uint8Array): string {
  if (!(value instanceof Uint8Array) || value.byteLength !== 16) {
    throw new UuidConversionError();
  }
  const hex = Buffer.from(value).toString("hex");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!canonicalUuidPattern.test(uuid)) {
    throw new UuidConversionError();
  }
  return uuid;
}

export function requireUuidBuffer(value: Uint8Array): Buffer {
  bufferToUuid(value);
  return Buffer.from(value);
}
