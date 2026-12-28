// Pupil self sign-up and the school pick-list (GDPR design rules 10 and 18,
// GDPR day 7, Leroy Dec 20 2026; docs/design/15-self-sign-up.md).
//
// Only where the installation switches them on (src/installation.js):
//   UMS_SELF_SIGNUP          pupils can sign up alone at all (sa: off, schools only)
//   UMS_SELF_SIGNUP_MIN_AGE  how old a pupil must be to sign up alone (13 to 18)
//   UMS_SCHOOL_PICK_LIST     a self-signed-up pupil may pick their school
// With a switch off, its pages answer 404 and its rules refuse, so the Saudi
// installation behaves exactly as before.
//
//   /signup/pupil      the wizard's steps for a pupil on their own (src/wizard.js)
//   /account/school    (signed in, src/web.js) pick, change or remove a school
//
// UMS keeps no age and no date of birth (rule 2): the pupil types their age,
// it is checked and forgotten. A pupil under the age is sent to a parent, and
// this browser can't try again for a day.
//
// A self-signed-up pupil gets an account and one person in a 'home' group of
// their own: no school, no class, no membership (rule 10). Apps see them as
// one capacity { r: "home_pupil" } and only if the app takes self sign-ups
// (app.self_signup, ticked in site admin).
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { installation } from "./installation.js";
import { recordAcceptance } from "./legal.js";
import { EMAIL, findApp, grantAppAccess, loginFree, normaliseLogin, USERNAME } from "./signup.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// --- the rules, usable without HTTP -----------------------------------------

/**
 * Is this age (as typed) old enough? true or false, or null when it isn't an
 * age. The pupil types a whole number of years.
 */
export function oldEnough(age, minAge) {
  const s = String(age ?? "").trim();
  if (!/^\d{1,3}$/.test(s)) return null;
  const n = Number(s);
  return n < 1 || n > 120 ? null : n >= minAge;
}

/**
 * The age check a pupil passes to sign up alone, as recorded on their account
 * (Leroy, Dec 21 2026: "record what it is"). Only the method, the age it
 * checked for and when: never the answer. Accounts made before Dec 27 2026
 * have "self_declared_month_year".
 */
export const AGE_CHECK_METHOD = "self_declared_age";

/** The problem with a username, or null. */
export const usernameProblem = (login) => (USERNAME.test(login) ? null : "Usernames are 3 to 30 letters, numbers, - or _ (no spaces, no email).");

/** The problem with an email address, or null. */
export function emailProblem(email) {
  if (!email) return "Type your email address.";
  return !EMAIL.test(email) || email.length > 254 ? "That email address doesn't look right." : null;
}

/** The problem with a password for this username and/or email address, or null. */
export function passwordProblem(password, { login = null, email = null } = {}) {
  const pw = String(password ?? "");
  if (pw.length < 8) return "The password needs at least 8 characters.";
  if (pw.length > 128) return "The password can't be longer than 128 characters.";
  if ([login, email, email?.split("@")[0]].filter(Boolean).includes(pw.toLowerCase())) return "The password can't be the username or email.";
  return null;
}

/** The app a self-signed-up pupil may use, or null (unknown app, or one that doesn't take them). */
export async function selfSignupApp(db, appParam) {
  const app = await findApp(db, appParam);
  if (!app) return null;
  const ok = (await db.query(`select 1 from app where code = $1 and self_signup and approved`, [app.code])).rowCount;
  return ok ? app : null;
}

/**
 * Makes a self-signed-up pupil: Keycloak user (username, email, password; no
 * name is asked, rule 2; the address counts as confirmed once its link is
 * opened, the wizard's or the one Keycloak sends at the first sign-in),
 * account, a 'home' group of their own and one person in it, their Terms
 * acceptance, and app access when they came from an app that takes them.
 * If anything after the Keycloak user fails, the Keycloak user is removed.
 */
let kcClient = keycloak;
/** Tests only: a stand-in Keycloak for the pages (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

export async function createSelfSignedUpPupil({ email, login, password, legalVersions, appCode = null, ip = null, kc = kcClient }) {
  const inst = installation();
  if (!inst.selfSignup) throw fail(404, "self_signup_off", "Pupils can't sign up on their own here");
  if (!legalVersions) throw fail(400, "agree_required", "Tick the box to agree to the Terms");
  if (!(await loginFree(pool, login, kc))) throw fail(409, "login_taken", "That username is already used. Pick another, or sign in if it's yours.");
  email = normaliseLogin(email);
  if (!EMAIL.test(email)) throw fail(400, "email_required", "Type your email address.");
  if (!(await loginFree(pool, email, kc))) throw fail(409, "email_taken", "That email address already has an account. Sign in with it, or choose \"Forgot your password?\" on the sign-in page. If it belongs to someone else, use your own.");
  const problem = usernameProblem(login) ?? emailProblem(email) ?? passwordProblem(password, { login, email });
  if (problem) throw fail(400, "bad_request", problem);
  const kcId = await kc.createUser({ username: login, email, emailVerified: false, password: { value: password } });
  try {
    await kc.withoutAccountPages(kcId); // no page may let them add a name
    return await tx(async (db) => {
      const account = (await db.query(
        `insert into account (keycloak_sub, username, email, country_code, self_signed_up_at, age_check_method, age_check_min_age, age_check_at)
         values ($1,$2,$3,$4, now(), $5, $6, now()) returning *`,
        [kcId, login, email, inst.dataRegion, AGE_CHECK_METHOD, inst.minSignupAge])).rows[0];
      const group = (await db.query(
        `insert into "group" (kind, name, country_code, created_by_account) values ('home', 'Home', $1, $2) returning id`,
        [inst.dataRegion, account.id])).rows[0];
      const person = (await db.query(`insert into person (account_id, group_id) values ($1,$2) returning id`,
        [account.id, group.id])).rows[0];
      await recordAcceptance(db, { accountId: account.id, versions: legalVersions, via: appCode ?? "ums", context: "self_signup", ip });
      const access = appCode ? await grantAppAccess(db, account.id, appCode, "signup") : null;
      await audit(db, { actorAccount: account.id, capacity: "self", via: appCode ?? "ums", groupId: group.id,
        action: "signup.self", targetType: "account", targetId: account.id, after: { app: appCode, min_age: inst.minSignupAge, age_check: AGE_CHECK_METHOD } });
      return { account_id: account.id, group_id: group.id, person_id: person.id, login, app_access: access?.status ?? null };
    });
  } catch (e) {
    await kc.deleteUser(kcId).catch(() => {});
    throw e;
  }
}

/**
 * SQL to add to a "which groups can this person sign in to" filter (alias g):
 * home groups, only while this installation has self sign-up on.
 */
export const homeGroups = () => (homeAccountsOn() ? ` or g.kind = 'home'` : "");

/** Home accounts exist here: pupils who sign up alone, or children a parent sets up (GDPR day 7 and Dec 21). */
export const homeAccountsOn = () => installation().selfSignup || installation().parentHomeAccounts;

/**
 * Why this home account can't sign in to apps on this installation now, or
 * null: a self-signed-up pupil needs self sign-up on, a child a parent set up
 * needs parent home accounts on.
 */
export function homeAccountOff(account) {
  if (account?.self_signed_up_at && !installation().selfSignup) return "self_signup_off";
  if (account?.home_parent_account_id && !installation().parentHomeAccounts) return "parent_home_accounts_off";
  return null;
}

/** May a home account use this app? Only one the site admin ticked, and approved. */
export async function homeAppAllowed(db, appCode) {
  if (!homeAccountsOn()) return false;
  return (await db.query(`select 1 from app where code = $1 and self_signup and approved and status = 'active'`, [appCode])).rowCount > 0;
}

/** Is this account a self-signed-up pupil's (and so may pick a school)? */
export async function isSelfSignedUp(db, accountId) {
  return (await db.query(`select 1 from account where id = $1 and self_signed_up_at is not null`, [accountId])).rowCount > 0;
}

/** Schools on the pick-list whose name contains the words typed (at least 3 letters), open ones only. */
export async function searchDirectory(db, q, limit = 20) {
  const words = String(q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.join("").length < 3) return [];
  const conds = words.map((_, i) => `lower(name) like '%' || $${i + 2} || '%'`).join(" and ");
  return (await db.query(
    `select id, name, town from school_directory where country_code = $1 and status = 'open' and ${conds}
      order by name, town limit ${Number(limit)}`,
    [installation().dataRegion, ...words.map((w) => w.replace(/[\\%_]/g, (c) => `\\${c}`))])).rows;
}

/** The pupil's chosen school, or null. */
export async function myPick(db, accountId) {
  return (await db.query(
    `select d.id, d.name, d.town, p.picked_at from school_pick p join school_directory d on d.id = p.directory_id where p.account_id = $1`,
    [accountId])).rows[0] ?? null;
}

async function pickAllowed(db, accountId) {
  if (!installation().schoolPickList) throw fail(404, "pick_list_off", "There is no school pick-list here");
  if (!(await isSelfSignedUp(db, accountId))) throw fail(403, "not_self_signed_up", "Only pupils who signed up on their own pick a school here");
}

/** Sets (or changes) the pupil's school. Only from the list, never typed. */
export async function pickSchool(db, accountId, directoryId) {
  await pickAllowed(db, accountId);
  const d = (await db.query(`select id from school_directory where id = $1 and status = 'open' and country_code = $2`,
    [directoryId, installation().dataRegion])).rows[0];
  if (!d) throw fail(404, "no_such_school", "That school is not on the list");
  await db.query(`insert into school_pick (account_id, directory_id) values ($1,$2)
                  on conflict (account_id) do update set directory_id = excluded.directory_id, picked_at = now()`, [accountId, d.id]);
  await audit(db, { actorAccount: accountId, capacity: "self", via: "ums", action: "school_pick.set", targetType: "account", targetId: accountId });
}

/** Removes the pupil's school (rule 18: at any time). */
export async function removePick(db, accountId) {
  await pickAllowed(db, accountId);
  const r = await db.query(`delete from school_pick where account_id = $1`, [accountId]);
  if (r.rowCount) await audit(db, { actorAccount: accountId, capacity: "self", via: "ums", action: "school_pick.remove", targetType: "account", targetId: accountId });
  return r.rowCount > 0;
}

/** Rule 18: counts per school, only for schools with at least this many pupils. Nothing about who. */
export const PICK_REPORT_MIN = 10;
export async function pickReport(db) {
  const rows = (await db.query(
    `select d.name, d.town, d.ref, count(*)::int as pupils from school_pick p join school_directory d on d.id = p.directory_id
      group by d.id having count(*) >= $1 order by count(*) desc, d.name`, [PICK_REPORT_MIN])).rows;
  return { min: PICK_REPORT_MIN, schools: rows };
}

/**
 * Adds or updates pick-list schools (scripts/load-school-directory.js).
 * rows: [{ ref, name, town?, status? }]. Returns { added, updated }.
 */
export async function loadDirectory(db, rows, countryCode) {
  let added = 0, updated = 0;
  for (const r of rows) {
    const ref = String(r.ref ?? "").trim(), name = String(r.name ?? "").trim();
    if (!ref || !name) continue;
    const status = r.status === "closed" ? "closed" : "open";
    const x = await db.query(
      `insert into school_directory (country_code, ref, name, town, status) values ($1,$2,$3,$4,$5)
       on conflict (country_code, ref) do update set name = excluded.name, town = excluded.town, status = excluded.status
       returning (xmax = 0) as inserted`, [countryCode, ref, name.slice(0, 200), String(r.town ?? "").trim().slice(0, 100) || null, status]);
    if (x.rows[0].inserted) added++; else updated++;
  }
  return { added, updated };
}

/** One CSV line into cells (quotes and doubled quotes allowed). */
function csvCells(line) {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
    } else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/**
 * Pick-list rows from a CSV: either our own columns (ref, name, town, status)
 * or the UK's Get Information About Schools download (URN, EstablishmentName,
 * Town, "EstablishmentStatus (name)"). Schools that are closed stay off the list.
 */
export function parseDirectoryCsv(text) {
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const head = csvCells(lines[0]).map((h) => h.toLowerCase());
  const col = (...names) => names.map((n) => head.indexOf(n.toLowerCase())).find((i) => i >= 0) ?? -1;
  const iRef = col("ref", "urn"), iName = col("name", "establishmentname"), iTown = col("town"), iStatus = col("status", "establishmentstatus (name)");
  if (iRef < 0 || iName < 0) throw new Error("The CSV needs ref (or URN) and name (or EstablishmentName) columns");
  return lines.slice(1).map((l) => {
    const c = csvCells(l);
    const st = iStatus >= 0 ? String(c[iStatus] ?? "").toLowerCase() : "open";
    return { ref: c[iRef], name: c[iName], town: iTown >= 0 ? c[iTown] : null, status: st.startsWith("closed") ? "closed" : "open" };
  }).filter((r) => r.ref && r.name);
}
