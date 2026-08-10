import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const uuidV7Pattern = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const isoTimestampPattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const verificationUri = "https://account.kingdomsofveloria.com/link-game" as const;

export const CreateAdmissionChallengeV1Schema = Type.Object({
  schemaVersion: Type.Literal(1),
  connectionGuid: Type.String({ minLength: 1, maxLength: 20, pattern: "^[0-9]{1,20}$" }),
}, { additionalProperties: false });

export const AdmissionChallengeCreatedV1Schema = Type.Object({
  schemaVersion: Type.Literal(1),
  challengeId: Type.String({ minLength: 36, maxLength: 36, pattern: uuidV7Pattern }),
  deviceCode: Type.String({ minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" }),
  userCode: Type.String({ minLength: 9, maxLength: 9, pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
  verificationUri: Type.Literal(verificationUri),
  expiresAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoTimestampPattern }),
}, { additionalProperties: false });

export const PublicAdmissionPromptV1Schema = Type.Object({
  schemaVersion: Type.Literal(1),
  userCode: Type.String({ minLength: 9, maxLength: 9, pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
  verificationUri: Type.Literal(verificationUri),
  expiresAt: Type.String({ minLength: 24, maxLength: 24, pattern: isoTimestampPattern }),
}, { additionalProperties: false });

export type CreateAdmissionChallengeV1 = Static<typeof CreateAdmissionChallengeV1Schema>;
export type AdmissionChallengeCreatedV1 = Static<typeof AdmissionChallengeCreatedV1Schema>;
export type PublicAdmissionPromptV1 = Static<typeof PublicAdmissionPromptV1Schema>;

export class AccountLinkContractError extends Error {
  constructor(readonly code: "challenge_request_invalid" | "challenge_response_invalid") {
    super(code);
    this.name = "AccountLinkContractError";
  }
}

function plainDataObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function decodeCreateAdmissionChallenge(value: unknown): CreateAdmissionChallengeV1 {
  if (!plainDataObject(value) || !Value.Check(CreateAdmissionChallengeV1Schema, value)) {
    throw new AccountLinkContractError("challenge_request_invalid");
  }
  return Object.freeze({ schemaVersion: 1, connectionGuid: value.connectionGuid as string });
}

export function decodeAdmissionChallengeCreated(value: unknown): AdmissionChallengeCreatedV1 {
  if (!plainDataObject(value) || !Value.Check(AdmissionChallengeCreatedV1Schema, value)) {
    throw new AccountLinkContractError("challenge_response_invalid");
  }
  const decoded = value as AdmissionChallengeCreatedV1;
  if (Number.isNaN(Date.parse(decoded.expiresAt))) {
    throw new AccountLinkContractError("challenge_response_invalid");
  }
  return Object.freeze({ ...decoded });
}

export function toPublicAdmissionPrompt(value: AdmissionChallengeCreatedV1): PublicAdmissionPromptV1 {
  const prompt = {
    schemaVersion: 1 as const,
    userCode: value.userCode,
    verificationUri: value.verificationUri,
    expiresAt: value.expiresAt,
  };
  if (!Value.Check(PublicAdmissionPromptV1Schema, prompt)) {
    throw new AccountLinkContractError("challenge_response_invalid");
  }
  return Object.freeze(prompt);
}
