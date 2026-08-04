export interface VerificationMail {
  readonly to: string;
  readonly link: string;
}

export interface Mailer {
  sendVerification(message: VerificationMail): Promise<void>;
}
