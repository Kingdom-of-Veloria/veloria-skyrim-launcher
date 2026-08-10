export type ConnectionState =
  | "starting"
  | "connecting"
  | "admitting"
  | "synchronizing"
  | "ready"
  | "reconnecting"
  | "rejected"
  | "disconnected";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class PendingAdmissionCredential {
  readonly #bytes: Uint8Array;
  #zeroized = false;

  constructor(deviceCode: string) {
    this.#bytes = encoder.encode(deviceCode);
  }

  value(): string {
    if (this.#zeroized) throw new Error("admission_credential_unavailable");
    return decoder.decode(this.#bytes);
  }

  zeroize(): void {
    this.#bytes.fill(0);
    this.#zeroized = true;
  }

  isZeroized(): boolean {
    return this.#zeroized;
  }
}
