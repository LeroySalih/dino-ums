// Which UMS app a Keycloak client is (Dec 5 2026; order changed Dec 9 2026).
// The app table's keycloak_client_id wins: an app the site admin adds at
// /admin/apps works without changing .env or the code, and a stale or mistyped
// UMS_APPS entry can't send its client to the wrong app. UMS_APPS in .env is
// only for clients the table doesn't name (e.g. prod DINO's "dino=dino", since
// the table's DINO client is the testbed's dino-lite).
import { config } from "./config.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The app code for a Keycloak client id, or null when UMS doesn't know the client. */
export async function appForClient(db, clientId) {
  if (!clientId || typeof clientId !== "string") return null;
  const r = await db.query(
    `select code from app where keycloak_client_id = $1 and status = 'active' and code not in ('ums','ums-admin') order by code limit 1`, [clientId]);
  return r.rows[0]?.code ?? config.apps[clientId] ?? null;
}

/**
 * UMS_APPS entries that can't work as written, for a warning at start-up:
 * a client mapped to an app code UMS doesn't have, or one the app table
 * already maps to another app (the table wins).
 */
export async function checkAppsConfig(db, apps = config.apps) {
  const problems = [];
  for (const [client, code] of Object.entries(apps)) {
    if (!code) { problems.push(`UMS_APPS: "${client}" has no app code (write client=appcode)`); continue; }
    const known = (await db.query(`select 1 from app where code = $1`, [code])).rowCount > 0;
    if (!known) problems.push(`UMS_APPS: client "${client}" -> "${code}", but there is no app "${code}"`);
    const t = (await db.query(`select code from app where keycloak_client_id = $1 and status = 'active' order by code limit 1`, [client])).rows[0];
    if (t && t.code !== code) problems.push(`UMS_APPS: client "${client}" -> "${code}" is ignored; the app table maps it to "${t.code}"`);
  }
  return problems;
}

const CODE = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * Rule 7 (Leroy, Dec 20 2026): each app decides whether pupils sign up for
 * free or must have it paid for. Paid means a parent or the school buys it:
 * a pupil's account can never start a payment (src/parents.js isPupilAccount).
 */
export const PUPIL_SIGNUP = ["free", "paid"];
export function pupilSignupValue(v, fallback) {
  if (v === undefined || v === null || v === "") return fallback;
  if (!PUPIL_SIGNUP.includes(v)) throw fail(400, "bad_request", "pupil_signup must be free or paid");
  return v;
}

/** A return URL prefix: https (http only for localhost), host ends with /. */
export function cleanReturnUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw fail(400, "bad_request", "The return URL is not a web address"); }
  const local = ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw fail(400, "bad_request", "The return URL must start with https://");
  if (u.search || u.hash) throw fail(400, "bad_request", "The return URL must not have ? or #");
  return u.href.endsWith("/") ? u.href : `${u.href}/`;
}

/** Where UMS asks an app for a school's work (src/appexports.js), or null. The exact address: nothing is added to it. */
export function cleanExportUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw fail(400, "bad_request", "The export address is not a web address"); }
  const local = ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw fail(400, "bad_request", "The export address must start with https://");
  if (u.search || u.hash || u.username || u.password) throw fail(400, "bad_request", "The export address must not have ?, # or a password");
  return u.href;
}

/**
 * Adds an app that signs people in through UMS (a school agreement app).
 * Not approved unless asked, and then it needs a purpose and data_used.
 */
export async function createApp(db, b) {
  const code = String(b.code ?? "").trim().toLowerCase();
  if (!CODE.test(code)) throw fail(400, "bad_request", "The app code is 2 to 40 lower-case letters, digits or -, starting with a letter (e.g. db-sim)");
  if (["ums", "ums-admin", "ums-signup"].includes(code)) throw fail(400, "bad_request", "That app code is reserved");
  const name = String(b.name ?? "").trim().slice(0, 80);
  if (!name) throw fail(400, "bad_request", "The app needs a name");
  const clientId = String(b.keycloak_client_id ?? "").trim() || code;
  if (!/^[A-Za-z0-9._-]{2,80}$/.test(clientId)) throw fail(400, "bad_request", "The Keycloak client id has letters, digits, ., _ or - only");
  if ((await db.query(`select 1 from app where code = $1`, [code])).rowCount) throw fail(409, "app_exists", `There is already an app ${code}`);
  if ((await db.query(`select 1 from app where keycloak_client_id = $1`, [clientId])).rowCount)
    throw fail(409, "client_in_use", `Another app already uses the Keycloak client ${clientId}`);
  const returnUrl = cleanReturnUrl(b.return_url);
  const purpose = String(b.purpose ?? "").trim().slice(0, 500) || null;
  const dataUsed = String(b.data_used ?? "").trim().slice(0, 1000) || null;
  const approved = b.approved === true;
  if (approved && (!purpose || !dataUsed)) throw fail(400, "bad_request", "An approved app needs a purpose and data_used (the school's list shows them)");
  const accessPolicy = b.access_policy === "approval" ? "approval" : "open";
  const pupilSignup = pupilSignupValue(b.pupil_signup, "free");
  return (await db.query(
    `insert into app (code, name, keycloak_client_id, data_mode, approved, access_policy, return_urls, purpose, data_used, pupil_signup)
     values ($1,$2,$3,'school_agreement',$4,$5,$6,$7,$8,$9)
     returning code, name, keycloak_client_id, approved, access_policy, return_urls, purpose, data_used, pupil_signup`,
    [code, name, clientId, approved, accessPolicy, returnUrl ? [returnUrl] : [], purpose, dataUsed, pupilSignup])).rows[0];
}
