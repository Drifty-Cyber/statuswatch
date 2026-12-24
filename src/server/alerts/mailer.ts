import "server-only";
import nodemailer from "nodemailer";
import { config } from "../config";
import { log } from "../log";

export type Mail = { to: string; subject: string; text: string };

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/**
 * SMTP when MAIL_DRIVER=smtp, otherwise a log line (without the address or body). Certificates are
 * always verified and STARTTLS is required, so credentials never cross the network in the clear.
 */
export class SmtpOrLogMailer implements Mailer {
  async send(mail: Mail): Promise<void> {
    if (config().alerts.mailDriver !== "smtp") {
      log("info", "Email alert (log driver)", { subject: mail.subject });
      return;
    }

    const host = process.env.SMTP_HOST ?? "";
    const from = process.env.MAIL_FROM ?? "";
    const port = Number(process.env.SMTP_PORT || 587);
    if (!host || !from) throw new Error("SMTP_HOST and MAIL_FROM must be set when MAIL_DRIVER=smtp.");
    const local = host === "127.0.0.1" || host === "localhost";

    const transport = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: !local,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD ?? "" } : undefined,
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    try {
      // An address object, not a string: the recipient is never parsed as a list.
      await transport.sendMail({ from, to: { name: "", address: mail.to }, subject: mail.subject.replace(/[\r\n]+/g, " "), text: mail.text });
    } finally {
      transport.close();
    }
  }
}
