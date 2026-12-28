// Sessions for UMS's own signed-in pages (/account, /school/...). Sign-in goes
// through Keycloak with the sign-up client (signup_session kind 'web'), and
// /signup/callback calls createWebSession. The cookie holds a random value;
// the database keeps only its hash. expires_at moves on each time the session is
// used, so it ends 2 hours after the last use, and 8 hours after sign-in at most.
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";

export const WEB_COOKIE = "ums_web";
const hash = (t) => createHash("sha256").update(t).digest("hex");

/** A same-site path to go back to after sign-in, or "/account". */
export function safeNext(p) {
  const s = String(p ?? "");
  return /^\/(?!\/)[\w\-./?=&%]*$/.test(s) && !s.startsWith("/signup") ? s : "/account";
}

/**
 * Where to land after signing in to UMS's own pages (Leroy, Dec 11 2026). An
 * explicit target (a join link, a school page, /admin...) is kept. With none,
 * which includes the plain "Sign in" buttons that go via /account:
 *   - unseen notices (a reset password or PIN) are shown on /account first;
 *   - site admins land on the Site admin page, /admin;
 *   - the admin of exactly one school lands on that school's page;
 *   - everyone else (and admins of several schools) on /account, which lists them.
 */
export function landingAfterSignIn(nextPath, { isPlatformAdmin = false, adminSchoolIds = [], hasNotices = false, termsDue = false } = {}) {
  const next = safeNext(nextPath);
  // A parent, or a pupil on their own, agrees to a new version of the Terms
  // first, then carries on. Closing the account needs no agreement.
  if (termsDue && !/^\/account\/(terms|close)\b/.test(next)) {
    return `/account/terms?next=${encodeURIComponent(landingAfterSignIn(nextPath, { isPlatformAdmin, adminSchoolIds, hasNotices }))}`;
  }
  if (next !== "/account" || hasNotices) return next;
  if (isPlatformAdmin) return "/admin";
  if (adminSchoolIds.length === 1) return `/school/${adminSchoolIds[0]}`;
  return next;
}

/**
 * Starts a session. `twoStep` = the sign-in used a one-time code (token amr,
 * src/adminlogin.js). `mfa` = it asked for an authenticator app code (also
 * through Keycloak client ums-export), which opening an export link needs.
 */
export async function createWebSession(db, res, { accountId, ip = null, kcSid = null, twoStep = false, mfa = false }) {
  const token = randomBytes(32).toString("base64url");
  const csrf = randomBytes(18).toString("base64url");
  await db.query(
    `insert into web_session (id_hash, account_id, csrf, expires_at, ip, kc_sid, two_step, mfa_at)
     values ($1,$2,$3, now() + make_interval(hours => least($4::int, $9::int)), $5, $6, $7, case when $8 then now() end)`,
    [hash(token), accountId, csrf, config.web.sessionHours, ip, kcSid, Boolean(twoStep), Boolean(mfa), config.web.idleHours]);
  res.cookie(WEB_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: config.publicUrl.startsWith("https:"), path: "/",
    maxAge: config.web.sessionHours * 3600_000 });
  return { token, csrf };
}

function cookieOf(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/** The signed-in account for this request, with the session's csrf, or null. Counts as using the session. */
export async function readWebSession(db, req) {
  const token = cookieOf(req, WEB_COOKIE);
  if (!token || token.length > 100) return null;
  const row = (await db.query(
    `select s.id_hash, s.csrf, s.two_step as session_two_step, s.mfa_at as session_mfa_at, a.* from web_session s join account a on a.id = s.account_id
      where s.id_hash = $1 and s.expires_at > now()`, [hash(token)])).rows[0];
  if (!row || row.status !== "active") return null;
  await db.query(
    `update web_session set expires_at = least(created_at + make_interval(hours => $2), now() + make_interval(hours => $3)) where id_hash = $1`,
    [row.id_hash, config.web.sessionHours, config.web.idleHours]);
  const { id_hash, csrf, session_two_step, session_mfa_at, ...account } = row;
  return { idHash: id_hash, csrf, twoStep: session_two_step, mfaAt: session_mfa_at, account };
}

/** Ends the UMS session. Returns the Keycloak session id to end too, or null. */
export async function endWebSession(db, req, res) {
  const token = cookieOf(req, WEB_COOKIE);
  const row = token ? (await db.query(`delete from web_session where id_hash = $1 returning kc_sid`, [hash(token)])).rows[0] : null;
  res.clearCookie(WEB_COOKIE, { path: "/" });
  return row?.kc_sid ?? null;
}

export async function sweepWebSessions(db) {
  await db.query(`delete from web_session where expires_at < now()`);
}

export const _test = { hash };
