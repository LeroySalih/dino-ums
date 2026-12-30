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

/**
 * The preview's own mailbox (Mailpit, deploy/preview.compose.yml). People type real-looking addresses there, so
 * UMS on a preview hands its email to nothing else, whatever UMS_SMTP_HOST says (Leroy's preview, Dec 30 2026).
 */
const PREVIEW_MAILBOX = "mailpit";
export const isPreview = (env = process.env) => env.NODE_ENV === "preview";
export function requirePreviewMailbox(host = config.smtp.host, env = process.env) {
  if (isPreview(env) && host !== PREVIEW_MAILBOX) throw new Error("A preview sends email only to its own mailbox, so nothing was sent");
}

// One address and nothing else: no list, no "Name <address>", nothing a mail program could read as two.
const ONE_ADDRESS = /^[^\s@,;:<>()[\]"\\]+@[^\s@,;:<>()[\]"\\]+$/;

/**
 * Sends one email to one person. Every email from UMS goes through here, and it refuses a list of
 * people, Cc and Bcc, so nobody ever sees someone else's address (Leroy, Dec 30 2026: "Emails are
 * never sent as groups, always individuals"). To write to several people, call it once for each.
 */
export async function send({ to, subject, text, html, ...more }) {
  if (Object.keys(more).length) throw new Error(`An email takes to, subject, text and html only, not ${Object.keys(more).join(", ")}`);
  if (typeof to !== "string" || !ONE_ADDRESS.test(to)) throw Object.assign(new Error("That email address does not look right. An email goes to one address at a time"), { status: 400, code: "bad_email" });
  if (testSender) return testSender({ to, subject, text, html });
  if (!mailConfigured()) return false;
  requirePreviewMailbox();
  transport ??= nodemailer.createTransport({
    host: config.smtp.host, port: config.smtp.port, secure: config.smtp.port === 465,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.password } : undefined,
  });
  await transport.sendMail({ from: config.smtp.from, to, subject, text, html });
  return true;
}
