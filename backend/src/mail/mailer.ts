export interface VerificationMail {
  readonly to: string;
  readonly link: string;
  readonly idempotencyKey: string;
}

export interface Mailer {
  sendVerification(message: VerificationMail): Promise<void>;
  close?(): Promise<void>;
}
