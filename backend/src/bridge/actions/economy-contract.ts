import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const positiveSignedBigIntPattern = "^[1-9][0-9]{0,18}$";
const nonNegativeSignedBigIntPattern = "^(0|[1-9][0-9]{0,18})$";
const positiveUnsignedBigIntPattern = "^[1-9][0-9]{0,19}$";
const maximumSignedBigInt = 9_223_372_036_854_775_807n;
const maximumUnsignedBigInt = 18_446_744_073_709_551_615n;

export const EconomyTransferIntentV1Schema = Type.Object({
  amountMinor: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
}, { additionalProperties: false });

export const EconomyTransferAcceptedResultV1Schema = Type.Object({
  transactionId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  amountMinor: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
  balanceMinor: Type.String({ minLength: 1, maxLength: 19, pattern: nonNegativeSignedBigIntPattern }),
  walletVersion: Type.String({ minLength: 1, maxLength: 20, pattern: positiveUnsignedBigIntPattern }),
}, { additionalProperties: false });

export const EconomyTransferRejectedResultV1Schema = Type.Object({
  amountMinor: Type.String({ minLength: 1, maxLength: 19, pattern: positiveSignedBigIntPattern }),
}, { additionalProperties: false });

export type EconomyTransferIntentV1 = Static<typeof EconomyTransferIntentV1Schema>;
export type EconomyTransferAcceptedResultV1 = Static<typeof EconomyTransferAcceptedResultV1Schema>;
export type EconomyTransferRejectedResultV1 = Static<typeof EconomyTransferRejectedResultV1Schema>;

export class EconomyContractError extends Error {
  constructor(readonly code: "request_invalid") {
    super(code);
    this.name = "EconomyContractError";
  }
}

export function parsePositiveSignedBigInt(value: string): bigint {
  if (!new RegExp(positiveSignedBigIntPattern, "u").test(value)) throw new EconomyContractError("request_invalid");
  const amount = BigInt(value);
  if (amount > maximumSignedBigInt) throw new EconomyContractError("request_invalid");
  return amount;
}

function parseNonNegativeSignedBigInt(value: string): bigint {
  if (!new RegExp(nonNegativeSignedBigIntPattern, "u").test(value)) throw new EconomyContractError("request_invalid");
  const amount = BigInt(value);
  if (amount > maximumSignedBigInt) throw new EconomyContractError("request_invalid");
  return amount;
}

function parsePositiveUnsignedBigInt(value: string): bigint {
  if (!new RegExp(positiveUnsignedBigIntPattern, "u").test(value)) throw new EconomyContractError("request_invalid");
  const version = BigInt(value);
  if (version > maximumUnsignedBigInt) throw new EconomyContractError("request_invalid");
  return version;
}

export function isEconomyTransferIntentV1(value: unknown): value is EconomyTransferIntentV1 {
  if (!Value.Check(EconomyTransferIntentV1Schema, value)) return false;
  try {
    parsePositiveSignedBigInt(value.amountMinor);
    return true;
  } catch {
    return false;
  }
}

export function isEconomyTransferAcceptedResultV1(value: unknown): value is EconomyTransferAcceptedResultV1 {
  if (!Value.Check(EconomyTransferAcceptedResultV1Schema, value)) return false;
  try {
    parsePositiveSignedBigInt(value.amountMinor);
    parseNonNegativeSignedBigInt(value.balanceMinor);
    parsePositiveUnsignedBigInt(value.walletVersion);
    return true;
  } catch {
    return false;
  }
}

export function isEconomyTransferRejectedResultV1(value: unknown): value is EconomyTransferRejectedResultV1 {
  return isEconomyTransferIntentV1(value);
}
