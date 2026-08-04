import nodemailer from "nodemailer";
import type { Mailer, TransactionalMailKind, VerificationMail } from "./mailer.js";

const templates: Readonly<Record<TransactionalMailKind, { subject: string; action: string; expiry: string }>> = Object.freeze({
  verification: {
    subject: "Verify your Kingdoms of Veloria account",
    action: "Verify your account",
    expiry: "24 hours",
  },
  password_reset: {
    subject: "Reset your Kingdoms of Veloria password",
    action: "Reset your password",
    expiry: "30 minutes",
  },
  email_change: {
    subject: "Verify your new Kingdoms of Veloria email",
    action: "Verify your new email address",
    expiry: "30 minutes",
  },
});

export function createSmtpMailer(smtpUrl: string, from: string): Mailer {
  let parsed: URL;
  try {
    parsed = new URL(smtpUrl);
  } catch {
    throw new Error("mail_configuration_invalid");
  }
  const port = parsed.port ? Number(parsed.port) : 465;
  if (parsed.protocol !== "smtps:" || !parsed.hostname || !from
    || !Number.isInteger(port) || port < 1 || port > 65_535
    || (parsed.pathname !== "" && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("mail_configuration_invalid");
  }
  const transport = nodemailer.createTransport({
    host: parsed.hostname,
    port,
    secure: true,
    ...(parsed.username ? { auth: {
      user: decodeURIComponent(parsed.username),
      pass: decodeURIComponent(parsed.password),
    } } : {}),
    pool: true,
    maxConnections: 2,
    maxMessages: 50,
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000,
  });
  return Object.freeze({
    async sendVerification(message: VerificationMail, kind: TransactionalMailKind = "verification"): Promise<void> {
      const template = templates[kind];
      if (!template) throw new Error("mail_delivery_failed");
      try {
        await transport.sendMail({
          from,
          to: message.to,
          subject: template.subject,
          text: `${template.action} using this link:\n\n${message.link}\n\nThis link expires in ${template.expiry}.`,
          messageId: `<${message.idempotencyKey}@kingdomsofveloria.com>`,
        });
      } catch {
        throw new Error("mail_delivery_failed");
      }
    },
    async close(): Promise<void> {
      transport.close();
    },
  });
}
