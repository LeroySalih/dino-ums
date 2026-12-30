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

/**
 * The one way out of a preview, for trying a real email (Leroy, Dec 30 2026): a second copy of what UMS sends to
 * exactly one address, through Resend. The address and a sending-only key are typed on the preview server
 * (deploy/preview/real-email.sh) and are nowhere in the code, so without them nothing leaves. A server that isn't
 * a preview ignores them. Every other address, also this one spelled another way, stays in the mailbox.
 */
export const resend = { host: "smtp.resend.com", port: 465, secure: true };
export function goesOut(to, env = process.env) {
  const { UMS_PREVIEW_REAL_TO: only, UMS_PREVIEW_REAL_KEY: key, UMS_PREVIEW_REAL_FROM: from } = env;
  return Boolean(isPreview(env) && key && from && only && ONE_ADDRESS.test(only) && to === only);
}
export async function sendRealCopy(mail, env = process.env) {
  if (!goesOut(mail.to, env)) throw new Error("A preview sends real email to its one allowed address only");
  await nodemailer.createTransport({ ...resend, auth: { user: "resend", pass: env.UMS_PREVIEW_REAL_KEY } })
    .sendMail({ from: `mr-salih.org (preview) <${env.UMS_PREVIEW_REAL_FROM}>`, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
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
  // The mailbox has it, so a refused real copy is only logged, by its code: the message could hold the address.
  if (goesOut(to)) await sendRealCopy({ to, subject, text, html }).catch((e) => console.error(`[mail] the preview's real copy was not sent (${e.responseCode ?? e.code ?? "error"})`));
  return true;
}
