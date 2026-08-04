import { beforeEach, describe, expect, it, vi } from "vitest";

const sendMail = vi.fn(async () => undefined);
const close = vi.fn();
vi.mock("nodemailer", () => ({
  default: { createTransport: vi.fn(() => ({ sendMail, close })) },
}));

import { createSmtpMailer } from "../src/mail/smtp-mailer.js";

const base = {
  to: "Player@example.com",
  idempotencyKey: "01987056-0000-7000-8000-000000000901",
};

describe("transactional SMTP templates", () => {
  beforeEach(() => { sendMail.mockClear(); close.mockClear(); });

  it.each([
    ["password_reset" as const, "/account/password/reset", "Reset your Kingdoms of Veloria password", "30 minutes"],
    ["email_change" as const, "/account/email/verify", "Verify your new Kingdoms of Veloria email", "30 minutes"],
  ])("renders the %s mail purpose without verification-account wording", async (kind, path, subject, expiry) => {
    const mailer = createSmtpMailer("smtps://smtp.example.test", "no-reply@kingdomsofveloria.com");
    const link = `https://kingdomsofveloria.com${path}?token=${"A".repeat(43)}`;
    await mailer.sendVerification({ ...base, link }, kind);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      subject,
      text: expect.stringContaining(expiry),
      messageId: `<${base.idempotencyKey}@kingdomsofveloria.com>`,
    }));
    expect(sendMail.mock.calls[0]?.[0].text).toContain(link);
    expect(sendMail.mock.calls[0]?.[0].text).not.toContain("Verify your account");
  });
});
