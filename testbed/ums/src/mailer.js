// Email that UMS sends itself. Keycloak sends its own (email checks, password
// resets) with the realm's SMTP settings; UMS uses the same provider, set in
// UMS_SMTP_* (deploy/.env). Without UMS_SMTP_HOST, send() returns false.
import nodemailer from "nodemailer";
import { config } from "./config.js";

let transport = null;
let testSender = null;

export const mailConfigured = () => Boolean(testSender || config.smtp.host);

/** Tests only: catch every email UMS sends (null puts the real sender back). */
export function _setSender(fn) { testSender = fn; }

export async function send({ to, subject, text, html }) {
  if (testSender) return testSender({ to, subject, text, html });
  if (!mailConfigured()) return false;
  transport ??= nodemailer.createTransport({
    host: config.smtp.host, port: config.smtp.port, secure: config.smtp.port === 465,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.password } : undefined,
  });
  await transport.sendMail({ from: config.smtp.from, to, subject, text, html });
  return true;
}
