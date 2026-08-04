export interface VerificationMail {
  readonly to: string;
  readonly link: string;
  readonly idempotencyKey: string;
}

export type TransactionalMailKind = "verification" | "password_reset" | "email_change";

export interface Mailer {
  sendVerification(message: VerificationMail, kind?: TransactionalMailKind): Promise<void>;
  close?(): Promise<void>;
}
