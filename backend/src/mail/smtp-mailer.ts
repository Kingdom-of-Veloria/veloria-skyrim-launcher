import nodemailer from "nodemailer";
import type { Mailer, VerificationMail } from "./mailer.js";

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
    async sendVerification(message: VerificationMail): Promise<void> {
      try {
        await transport.sendMail({
          from,
          to: message.to,
          subject: "Verify your Kingdoms of Veloria account",
          text: `Verify your account using this link:\n\n${message.link}\n\nThis link expires in 24 hours.`,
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
