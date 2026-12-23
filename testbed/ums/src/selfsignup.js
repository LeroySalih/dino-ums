// Pupil self sign-up and the school pick-list (GDPR design rules 10 and 18,
// GDPR day 7, Leroy Dec 20 2026; docs/design/15-self-sign-up.md).
//
// Only where the installation switches them on (src/installation.js):
//   UMS_SELF_SIGNUP          /signup/self exists at all (sa: off, schools only)
//   UMS_SELF_SIGNUP_MIN_AGE  how old a pupil must be to sign up alone (13 to 18)
//   UMS_SCHOOL_PICK_LIST     a self-signed-up pupil may pick their school
// With a switch off, its pages answer 404 and its rules refuse, so the Saudi
// installation behaves exactly as before.
//
//   /signup/self              age question (month and year of birth, neutral:
//                             no hint of the age needed, nothing chosen first)
//   /signup/self/account      first name, email, username, password, Terms box
//   /account/school           (signed in, src/web.js) pick, change or remove a school
//
// UMS keeps no age and no date of birth (rule 2): the answer is checked and
// forgotten. A pupil under the age is told to ask a parent or their school,
// and this browser can't try again for a day.
//
// A self-signed-up pupil gets an account and one person in a 'home' group of
// their own: no school, no class, no membership (rule 10). Apps see them as
// one capacity { r: "home_pupil" } and only if the app takes self sign-ups
// (app.self_signup, ticked in site admin).
import express from "express";
import { randomBytes } from "node:crypto";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { installation } from "./installation.js";
import { agreeBox, parseAgree, recordAcceptance } from "./legal.js";
import { EMAIL, esc, findApp, grantAppAccess, hidden, loginFree, messagePage, normaliseLogin, page, qs, safeReturnTo, tooMany, USERNAME } from "./signup.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const COOKIE = "ums_self";      // the session between the age check and the form
const NOT_YET = "ums_self_no";  // this browser answered under the age: no retry for a day
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// --- the rules, usable without HTTP -----------------------------------------

/**
 * Is someone born in this month old enough? Only the month is asked, so a
 * pupil counts as having reached the age once the whole month they turn it in
 * has passed: never too early, at most a month late.
 */
export function oldEnough({ year, month }, minAge, today = new Date()) {
  const y = Number(year), m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  const ty = today.getUTCFullYear(), tm = today.getUTCMonth() + 1;
  if (y < ty - 120 || y > ty || (y === ty && m > tm)) return null;
  const monthsOld = (ty - y) * 12 + (tm - m);
  return monthsOld > minAge * 12;
}

/**
 * The age check a pupil passes to sign up alone, as recorded on their account
 * (Leroy, Dec 21 2026: "record what it is"). Only the method, the age it
 * checked for and when: never the answer.
 */
export const AGE_CHECK_METHOD = "self_declared_month_year";
export const AGE_CHECK_TEXT = "The pupil says the month and year they were born. UMS checks it against the minimum age and forgets it. An answer under the age blocks that browser for a day.";

/**
 * The problem with the account form, or null. A first name is optional (GDPR
 * rule 2); the pupil's own email address is required (rule 10, Leroy Dec 22 2026).
 */
export function checkSelfForm({ given, email, login, password, password2 }) {
  if (given && given.trim().length > 60) return "That first name is too long.";
  if (!email) return "Type your email address.";
  if (!EMAIL.test(email) || email.length > 254) return "That email address doesn't look right.";
  if (!USERNAME.test(login)) return "Usernames are 3 to 30 letters, numbers, - or _ (no spaces, no email).";
  if (String(password ?? "").length < 8) return "Your password needs at least 8 characters.";
  if (password !== password2) return "The two passwords are different.";
  if ([login, email, email.split("@")[0]].includes(password.toLowerCase())) return "Your password can't be your username or email.";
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
 * Makes a self-signed-up pupil: Keycloak user (username, email, first name,
 * password; Keycloak checks the address with a link at the first sign-in),
 * account, a 'home' group of their own and one person in it, their Terms
 * acceptance, and app access when they came from an app that takes them.
 * If anything after the Keycloak user fails, the Keycloak user is removed.
 */
let kcClient = keycloak;
/** Tests only: a stand-in Keycloak for the pages (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

export async function createSelfSignedUpPupil({ given, email, login, password, legalVersions, appCode = null, ip = null, kc = kcClient }) {
  const inst = installation();
  if (!inst.selfSignup) throw fail(404, "self_signup_off", "Pupils can't sign up on their own here");
  if (!legalVersions) throw fail(400, "agree_required", "Tick the box to agree to the Terms");
  if (!(await loginFree(pool, login, kc))) throw fail(409, "login_taken", "That username is already used. Pick another, or sign in if it's yours.");
  email = normaliseLogin(email);
  if (!EMAIL.test(email)) throw fail(400, "email_required", "Type your email address.");
  if (!(await loginFree(pool, email, kc))) throw fail(409, "email_taken", "That email address already has an account. Sign in with it, or choose \"Forgot your password?\" on the sign-in page. If it belongs to someone else, use your own.");
  given = String(given ?? "").trim() || null;
  const kcId = await kc.createUser({ username: login, email, emailVerified: false, firstName: given ?? undefined, password: { value: password } });
  try {
    return await tx(async (db) => {
      const account = (await db.query(
        `insert into account (keycloak_sub, username, email, display_name, country_code, self_signed_up_at, age_check_method, age_check_min_age, age_check_at)
         values ($1,$2,$3,$4,$5, now(), $6, $7, now()) returning *`,
        [kcId, login, email, given, inst.dataRegion, AGE_CHECK_METHOD, inst.minSignupAge])).rows[0];
      const group = (await db.query(
        `insert into "group" (kind, name, country_code, created_by_account) values ('home', 'Home', $1, $2) returning id`,
        [inst.dataRegion, account.id])).rows[0];
      const person = (await db.query(`insert into person (account_id, group_id, given_name) values ($1,$2,$3) returning id`,
        [account.id, group.id, given])).rows[0];
      await recordAcceptance(db, { accountId: account.id, versions: legalVersions, via: appCode ?? "ums", context: "self_signup", ip });
      const access = appCode ? await grantAppAccess(db, account.id, appCode, "signup") : null;
      await audit(db, { actorAccount: account.id, capacity: "self", via: appCode ?? "ums", groupId: group.id,
        action: "signup.self", targetType: "account", targetId: account.id, after: { app: appCode, min_age: inst.minSignupAge, age_check: AGE_CHECK_METHOD } });
      await db.query(`insert into home_settings (group_id) values ($1)`, [group.id]);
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

// --- pages ------------------------------------------------------------------

export const selfSignup = express.Router();
selfSignup.use(express.urlencoded({ extended: false, limit: "8kb" }));

// Every page here is only for an installation that has self sign-up on.
selfSignup.use((req, res, next) => {
  if (!installation().selfSignup) return messagePage(res, { status: 404, title: "Not here", text: "Accounts here come from your school. Ask your teacher for a class link or code.", link: { href: "/signup/join", label: "I have a class code" } });
  next();
});

const secure = () => config.publicUrl.startsWith("https:");
function cookieOf(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

async function ctx(req) {
  const src = req.method === "POST" ? req.body ?? {} : req.query;
  const app = await selfSignupApp(pool, src.app);
  return { app, returnTo: safeReturnTo(app, src.return_to) };
}

function notYetPage(res) {
  // Under-13s at home join through a parent's account (GDPR rule 10), where this installation has that on.
  messagePage(res, { status: 403, title: "You can't make an account on your own yet",
    text: installation().parentHomeAccounts
      ? "Ask a parent or carer: they can make an account for you from their own account. Or ask your teacher if your school uses these apps. You can still use the apps as a guest: nothing about you is kept."
      : "Ask a parent or carer to help you, or ask your teacher if your school uses these apps. You can still use the apps as a guest: nothing about you is kept.",
    link: installation().parentHomeAccounts ? { href: "/signup/parent", label: "For parents: make a parent account" } : null });
}

function agePage(res, { app, returnTo, error }) {
  const thisYear = new Date().getUTCFullYear();
  const years = Array.from({ length: 100 }, (_, i) => thisYear - i);
  page({ title: "Make your own account", app, status: error ? 400 : 200, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p class="kp-lead">First, when were you born? We use it once to check you can make an account on your own. We don't keep it.</p>
<form class="kp-form" method="post" action="/signup/self">${hidden(app, returnTo)}
<div class="kp-field"><label class="kp-label" for="month">Month</label><select class="kp-input" id="month" name="month" required>
<option value="" selected disabled>Choose</option>${MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join("")}</select></div>
<div class="kp-field"><label class="kp-label" for="year">Year</label><select class="kp-input" id="year" name="year" required>
<option value="" selected disabled>Choose</option>${years.map((y) => `<option value="${y}">${y}</option>`).join("")}</select></div>
<button class="kp-btn kp-primary" type="submit">Continue</button></form>
<p class="kp-info">In a school that uses these apps? Your teacher gives you a class link or code instead. <a class="kp-textlink" href="/signup/join">I have a class code</a></p>` }, res);
}

function accountPage(res, { app, returnTo, error, form = {} }) {
  page({ title: "Make your own account", app, status: error ? 400 : 200, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p class="kp-lead">Your account is just for you. It is not linked to a school or a class.</p>
<form class="kp-form" method="post" action="/signup/self/account">${hidden(app, returnTo)}
<div class="kp-field"><label class="kp-label" for="given">First name (you don't have to)</label><input class="kp-input" id="given" name="given_name" maxlength="60" autocomplete="given-name" value="${esc(form.given_name)}">
<span class="kp-hint">Only your first name, if you want apps to show it to you.</span></div>
<div class="kp-field"><label class="kp-label" for="email">Your email</label><input class="kp-input kp-email" id="email" name="email" type="email" required maxlength="254" autocapitalize="none" spellcheck="false" autocomplete="email" value="${esc(form.email)}">
<span class="kp-hint">We send a link to check it is yours. We use it only for your account: to choose a new password, or to tell you something important about your account. No adverts.</span></div>
<div class="kp-field"><label class="kp-label" for="login">Username</label><input class="kp-input" id="login" name="login" required maxlength="30" autocapitalize="none" spellcheck="false" autocomplete="username" value="${esc(form.login)}">
<span class="kp-hint">3 to 30 letters, numbers, - or _. Don't use your real name or your email.</span></div>
<div class="kp-field"><label class="kp-label" for="pw">Password</label><input class="kp-input" id="pw" name="password" type="password" required minlength="8" autocomplete="new-password"></div>
<div class="kp-field"><label class="kp-label" for="pw2">Type it again</label><input class="kp-input" id="pw2" name="password2" type="password" required minlength="8" autocomplete="new-password">
<span class="kp-hint">If you forget it, we can email you a link to choose a new one.</span></div>
${agreeBox()}
<button class="kp-btn kp-primary" type="submit">Make my account</button></form>
<p class="kp-hint">Your account starts private: nothing you do is shown to other people.</p>` }, res);
}

async function liveSession(req) {
  const id = cookieOf(req, COOKIE);
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return null;
  return (await pool.query(
    `select * from signup_session where id = $1 and kind = 'self' and completed_at is null and expires_at > now()`, [id])).rows[0] ?? null;
}

selfSignup.get("/", async (req, res) => {
  if (cookieOf(req, NOT_YET)) return notYetPage(res);
  agePage(res, await ctx(req));
});

selfSignup.post("/", async (req, res) => {
  if (cookieOf(req, NOT_YET)) return notYetPage(res);
  const c = await ctx(req);
  const ok = oldEnough({ year: req.body?.year, month: req.body?.month }, installation().minSignupAge);
  if (ok === null) return agePage(res, { ...c, error: "Choose the month and the year you were born." });
  if (!ok) {
    // Nothing about the answer is kept, on the server or in this cookie.
    res.cookie(NOT_YET, "1", { httpOnly: true, sameSite: "lax", secure: secure(req), path: "/signup/self", maxAge: 24 * 3600_000 });
    return notYetPage(res);
  }
  const s = (await pool.query(
    `insert into signup_session (kind, app_code, return_to, pkce_verifier, nonce, client_ip) values ('self',$1,$2,$3,$4,$5) returning id`,
    [c.app?.code ?? null, c.returnTo, randomBytes(16).toString("base64url"), randomBytes(16).toString("base64url"), req.ip ?? null])).rows[0];
  res.cookie(COOKIE, s.id, { httpOnly: true, sameSite: "lax", secure: secure(req), path: "/signup/self", maxAge: 3600_000 });
  res.redirect(303, `/signup/self/account${qs(c.app, c.returnTo)}`);
});

selfSignup.get("/account", async (req, res) => {
  if (cookieOf(req, NOT_YET)) return notYetPage(res);
  const c = await ctx(req);
  if (!(await liveSession(req))) return res.redirect(303, `/signup/self${qs(c.app, c.returnTo)}`);
  accountPage(res, c);
});

selfSignup.post("/account", async (req, res) => {
  if (cookieOf(req, NOT_YET)) return notYetPage(res);
  const s = await liveSession(req);
  const c = await ctx(req);
  if (!s) return res.redirect(303, `/signup/self${qs(c.app, c.returnTo)}`);
  const app = s.app_code ? await selfSignupApp(pool, s.app_code) : null;
  const returnTo = s.return_to;
  const b = req.body ?? {};
  const form = { given_name: String(b.given_name ?? "").trim().slice(0, 60), email: normaliseLogin(b.email), login: normaliseLogin(b.login) };
  const problem = checkSelfForm({ given: form.given_name, email: form.email, login: form.login, password: b.password, password2: b.password2 });
  if (problem) return accountPage(res, { app, returnTo, error: problem, form });
  const legalVersions = parseAgree(b.agree);
  if (!legalVersions) return accountPage(res, { app, returnTo, error: "Tick the box to agree to the Terms and Conditions and the Privacy Statement.", form });
  if (tooMany(req.ip)) return accountPage(res, { app, returnTo, error: "Too many new accounts from here just now. Try again in a while.", form });
  let made;
  try {
    made = await createSelfSignedUpPupil({ given: form.given_name, email: form.email, login: form.login, password: b.password, legalVersions, appCode: app?.code ?? null, ip: req.ip ?? null });
  } catch (e) {
    if (["login_taken", "email_taken", "password_refused"].includes(e.code)) return accountPage(res, { app, returnTo, error: e.message, form });
    if (/keycloak create user .*: 400/.test(e.message)) return accountPage(res, { app, returnTo, error: "That password isn't allowed. Try a longer one.", form });
    throw e;
  }
  await pool.query(`update signup_session set completed_at = now() where id = $1`, [s.id]);
  res.clearCookie(COOKIE, { path: "/signup/self" });
  const target = returnTo ?? app?.return_urls?.[0] ?? null;
  // The pick-list is mentioned once, plainly optional, with why (rule 18). No nudging.
  const pick = installation().schoolPickList
    ? `<p class="kp-hint">If you like, you can tell us your school, so we can tell your school about the apps. It's up to you, and you can remove it any time: <a class="kp-textlink" href="/account/school">My school (optional)</a></p>` : "";
  page({ title: "Your account is ready", app, body: `<p class="kp-lead">Sign in with the username <strong>${esc(made.login)}</strong> and your password.</p>
<p>The first time, we send a link to <strong>${esc(form.email)}</strong>. Open it to show the address is yours.</p>
${target ? `<a class="kp-btn kp-primary kp-linkbtn" href="${esc(target)}">Go to ${esc(app?.name ?? "the app")}</a>` : ""}
${pick}` }, res);
});

export const _test = { COOKIE, NOT_YET };
