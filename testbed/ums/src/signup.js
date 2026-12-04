// Central sign-up (docs/design/08-sign-up.md).
//
// Apps send people to GET /signup?app=<client id or app code>&return_to=<url>.
// UMS asks who they are (teacher or pupil, country, and for a pupil the birth
// month) and runs the age gate BEFORE any account exists. Then Keycloak's own
// registration form (DINO look) takes name, email and password and checks the
// email. Keycloak sends the person back to /signup/callback, where UMS makes
// the account, the teacher's or pupil's own group and the app access, and
// returns them to the app, already signed in at Keycloak.
//
// Passwords are only ever typed into Keycloak. UMS never sees them.
import express from "express";
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { ensureSoloGroup } from "./licences.js";
import { acceptInvitation, findInvitation } from "./invitations.js";

const kc = config.keycloak;
const kcIssuer = `${kc.publicUrl}/realms/${kc.realm}`;
const kcJwks = createRemoteJWKSet(new URL(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`));
const callbackUrl = () => `${config.publicUrl}/signup/callback`;
const COOKIE = "ums_signup";
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// Countries offered on the form. The age gate only lets pupils through for a
// country with a row in country_consent_rule; teachers may pick any.
export const COUNTRIES = [
  ["SA", "Saudi Arabia"], ["AE", "United Arab Emirates"], ["BH", "Bahrain"], ["KW", "Kuwait"], ["OM", "Oman"],
  ["QA", "Qatar"], ["EG", "Egypt"], ["JO", "Jordan"], ["GB", "United Kingdom"], ["IE", "Ireland"], ["US", "United States"],
  ["ZZ", "Somewhere else"],
];
const COUNTRY_CODES = new Set(COUNTRIES.map(([c]) => c));

// --- the rules, usable without HTTP (tests call these) ----------------------

/**
 * Whole years of age today, for someone born in that month. Assumes the last
 * day of the month, so nobody is ever counted older than they are.
 */
export function ageFrom(birthYearMonth, now = new Date()) {
  const d = new Date(birthYearMonth);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const lastDay = new Date(Date.UTC(y, m + 1, 0));
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() < m || (now.getUTCMonth() === m && now.getUTCDate() < lastDay.getUTCDate())) age -= 1;
  return age;
}

/**
 * The age gate for a pupil signing up on their own.
 *   ok             go ahead
 *   too_young      below the country's minimum: no self-signup at all
 *   needs_school   below the consent age where the country says school only
 *   needs_parent   below the consent age where a parent must agree by email
 *   no_rule        no rule for the country: treated as the strictest case
 */
export async function ageGate(db, { country, birthYearMonth, now = new Date() }) {
  const age = ageFrom(birthYearMonth, now);
  if (!(age >= 3 && age <= 100)) throw fail(400, "bad_birth_month", "That birth month does not look right");
  const rule = (await db.query(`select * from country_consent_rule where country_code = $1`, [country])).rows[0];
  if (!rule) return { outcome: "no_rule", age };
  if (age < rule.min_signup_age) return { outcome: "too_young", age, rule };
  if (age < rule.consent_age) {
    if (rule.consent_method === "none") return { outcome: "ok", age, rule };
    return { outcome: rule.consent_method === "parent_email" ? "needs_parent" : "needs_school", age, rule };
  }
  return { outcome: "ok", age, rule };
}

/** The app a sign-up is for, from a Keycloak client id or an app code. Null if unknown. */
export async function findApp(db, appParam) {
  if (!appParam || typeof appParam !== "string") return null;
  const code = config.apps[appParam] ?? appParam;
  return (await db.query(
    `select code, name, access_policy, return_urls from app where code = $1 and status = 'active' and code not in ('ums','ums-admin')`,
    [code])).rows[0] ?? null;
}

/** return_to if it starts with one of the app's allowed URL prefixes, else null. */
export function safeReturnTo(app, returnTo) {
  if (!app || typeof returnTo !== "string" || !returnTo) return null;
  let url;
  try { url = new URL(returnTo); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol)) return null;
  for (const raw of app.return_urls ?? []) {
    const prefix = raw.endsWith("/") ? raw : `${raw}/`;
    if (url.href.startsWith(prefix) || `${url.href}/` === prefix) return url.href;
  }
  return null;
}

/**
 * Records that an account uses an app. Open apps are active at once; apps
 * that need a yes start pending. Returns the row (status tells the caller).
 * Unknown app codes are ignored (null).
 */
export async function grantAppAccess(db, accountId, appCode, source) {
  if (!appCode) return null;
  const app = (await db.query(`select code, access_policy from app where code = $1`, [appCode])).rows[0];
  if (!app) return null;
  const status = app.access_policy === "open" ? "active" : "pending";
  const ins = await db.query(
    `insert into app_access (account_id, app_code, status, source) values ($1,$2,$3,$4)
     on conflict (account_id, app_code) do nothing returning *`, [accountId, app.code, status, source]);
  if (ins.rowCount) {
    await audit(db, { actorAccount: accountId, capacity: "self", via: app.code, action: "app_access.grant",
      targetType: "account", targetId: accountId, after: { app: app.code, status, source } });
    return ins.rows[0];
  }
  return (await db.query(`select * from app_access where account_id = $1 and app_code = $2`, [accountId, app.code])).rows[0];
}

async function makePersonalGroup(db, accountId, { given, family, country }) {
  const g = (await db.query(
    `insert into "group" (kind, name, country_code, created_by_account) values ('personal', 'Personal', $1, $2) returning id`,
    [country, accountId])).rows[0].id;
  const pe = (await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`,
    [accountId, g, given ?? null, family ?? null])).rows[0].id;
  await db.query(`insert into group_role (person_id, role) values ($1, 'owner')`, [pe]);
  await db.query(`insert into subscription (group_id, plan_code, status, source)
                  select $1, code, 'active', 'default' from plan where is_default and active and app_code is null limit 1`, [g]);
  return { groupId: g, personId: pe };
}

/**
 * Finishes a sign-up once Keycloak has the account.
 *   session: the signup_session row (kind teacher | pupil | existing, country, birth month, app)
 *   user:    from Keycloak's id token: { sub, email, email_verified, given_name, family_name }
 * Returns { status: 'done', account_id, group_id, existing, app_access } or
 * { status: 'choose_kind' } when someone who only signed in has no UMS account yet.
 */
export async function completeSignup(db, { session, user }) {
  const found = (await db.query(`select * from account where keycloak_sub = $1`, [user.sub])).rows[0];
  if (found) {
    if (found.status !== "active") throw fail(403, "account_not_active", `This account is ${found.status}`);
    const access = await grantAppAccess(db, found.id, session.app_code, "first_sign_in");
    const joined = session.invitation_id ? await acceptInvitation(db, { invitationId: session.invitation_id, account: found, via: session.app_code ?? "ums" }) : null;
    return { status: "done", existing: true, account_id: found.id, group_id: joined?.group_id ?? null, app_access: access?.status ?? null, joined };
  }
  if (session.kind === "existing") return { status: "choose_kind" };
  if (!user.email) throw fail(400, "no_email", "Keycloak returned no email for this account");
  if (user.email_verified === false && config.signup.requireVerifiedEmail) throw fail(403, "email_not_verified", "Check your email first");
  const taken = (await db.query(`select 1 from account where email = $1`, [user.email])).rowCount;
  if (taken) throw fail(409, "email_in_use", "An account with this email already exists");

  const given = user.given_name ?? null, family = user.family_name ?? null;
  const country = session.country_code ?? "SA";
  let groupId;
  let account;
  if (session.kind === "teacher") {
    account = (await db.query(
      `insert into account (keycloak_sub, email, display_name, country_code) values ($1,$2,$3,$4) returning *`,
      [user.sub, user.email, [given, family].filter(Boolean).join(" ") || null, country])).rows[0];
    // Invited teachers belong to the school; everyone else gets their own free space.
    if (!session.invitation_id) groupId = await ensureSoloGroup(db, account.id, { given, family, country });
  } else if (session.kind === "pupil") {
    // The gate ran before Keycloak's form; run it again in case the rule changed meanwhile.
    const gate = await ageGate(db, { country, birthYearMonth: session.birth_year_month });
    if (gate.outcome !== "ok") throw fail(403, `pupil_${gate.outcome}`, "This pupil cannot sign up on their own");
    account = (await db.query(
      `insert into account (keycloak_sub, email, display_name, country_code, birth_year_month) values ($1,$2,$3,$4,$5) returning *`,
      [user.sub, user.email, [given, family].filter(Boolean).join(" ") || null, country, session.birth_year_month])).rows[0];
    ({ groupId } = await makePersonalGroup(db, account.id, { given, family, country }));
  } else {
    throw fail(400, "bad_kind", "Unknown sign-up kind");
  }
  const access = await grantAppAccess(db, account.id, session.app_code, "signup");
  const joined = session.invitation_id ? await acceptInvitation(db, { invitationId: session.invitation_id, account, via: session.app_code ?? "ums" }) : null;
  groupId ??= joined?.group_id ?? null;
  await audit(db, { actorAccount: account.id, capacity: "self", via: session.app_code ?? "ums", groupId,
    action: `signup.${session.kind}`, targetType: "account", targetId: account.id,
    after: { kind: session.kind, country, app: session.app_code ?? null } });
  return { status: "done", existing: false, account_id: account.id, group_id: groupId, app_access: access?.status ?? null, joined };
}

// --- pages ----------------------------------------------------------------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function page({ title, app, body, status = 200 }, res) {
  res.status(status).type("html").set("Cache-Control", "no-store").set("X-Frame-Options", "DENY")
    .set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; form-action 'self' " + kc.publicUrl)
    .send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · mr-salih.org</title>
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css">
<link rel="stylesheet" href="/signup/assets/css/signup.css"></head>
<body class="dino-body"><div class="dino-page">
<header class="dino-bar"><div class="dino-bar-inner"><span class="dino-brand"><img src="/signup/assets/img/dino-mark.png" alt="" width="44" height="35"><span class="dino-word">Dino</span></span></div></header>
<main class="dino-main"><div class="dino-grid">
<section class="dino-hero" aria-hidden="true"><p class="dino-eyebrow">One account for every app</p>
<p class="dino-hero-title">Sign up once — <em>use it everywhere.</em></p>
<p class="dino-hero-text">Your mr-salih.org account works in Dino, the Materials Shop and the other mr-salih.org apps.</p>
<img class="dino-hero-img" src="/signup/assets/img/hero-pupils.webp" alt="" width="360" height="360"></section>
<div class="dino-cardwrap"><div class="kp">
<header class="kp-head">${app ? `<p class="kp-app"><span class="kp-app-dot" aria-hidden="true"></span>Creating an account for ${esc(app.name)}</p>` : ""}
<h1 class="kp-title">${esc(title)}</h1></header>
<div class="kp-content">${body}</div>
</div></div></div></main>
<footer class="dino-foot"><div class="dino-foot-inner"><span>Dino by mr-salih.org</span></div></footer>
</div></body></html>`);
}

const hidden = (app, returnTo, extra = {}) =>
  [["app", app?.code], ["return_to", returnTo], ...Object.entries(extra)]
    .filter(([, v]) => v).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");

const qs = (app, returnTo, extra = {}) => {
  const p = new URLSearchParams();
  if (app) p.set("app", app.code);
  if (returnTo) p.set("return_to", returnTo);
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

const countrySelect = (selected = "SA") => `<div class="kp-field"><label class="kp-label" for="country">Country you live in</label>
<select class="kp-input" id="country" name="country" required>${COUNTRIES.map(([c, n]) =>
  `<option value="${c}"${c === selected ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></div>`;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function startPage(res, { app, returnTo, via, note }) {
  const signedIn = via === "signin";
  page({ title: signedIn ? "Finish setting up" : "Create your account", app, body: `
${note ? `<p class="kp-alert kp-alert-warning" role="status">${esc(note)}</p>` : ""}
<p class="kp-lead">${signedIn ? "One more step. Who are you?" : "One account for every mr-salih.org app. Who are you?"}</p>
<ul class="kp-list">
<li><a class="kp-sso" href="/signup/teacher${qs(app, returnTo, { via })}"><span class="kp-choice-body kp-choice-fill"><span class="kp-choice-title">I'm a teacher</span><span class="kp-choice-text">Make classes and add your pupils.</span></span><span class="kp-choice-arrow" aria-hidden="true"></span></a></li>
<li><a class="kp-sso" href="/signup/pupil${qs(app, returnTo, { via })}"><span class="kp-choice-body kp-choice-fill"><span class="kp-choice-title">I'm a pupil</span><span class="kp-choice-text">Sign up with your own email.</span></span><span class="kp-choice-arrow" aria-hidden="true"></span></a></li>
</ul>
<p class="kp-hint">Got a pupil card from your teacher? You don't need to sign up. Use <strong>Pupil card sign-in</strong> in the app.</p>
${signedIn ? "" : `<p class="kp-info">Already have an account (for example from Dino)? <a class="kp-textlink" href="/signup/existing${qs(app, returnTo)}">Sign in instead</a></p>`}` }, res);
}

function teacherPage(res, { app, returnTo, via, error }) {
  page({ title: "Teacher sign-up", app, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<form class="kp-form" method="post" action="/signup">${hidden(app, returnTo, { kind: "teacher", via })}
${countrySelect()}
<p class="kp-hint">Next you choose your email and password. You get your own free space for classes straight away. Joining a school comes later and needs the school's yes.</p>
<button class="kp-btn kp-primary" type="submit">Continue</button></form>
<a class="kp-textlink" href="/signup${qs(app, returnTo, { via })}">« Back</a>` }, res);
}

function pupilPage(res, { app, returnTo, via, error }) {
  const year = new Date().getUTCFullYear();
  page({ title: "Pupil sign-up", app, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<form class="kp-form" method="post" action="/signup">${hidden(app, returnTo, { kind: "pupil", via })}
${countrySelect()}
<div class="kp-field"><span class="kp-label" id="dob">When were you born?</span>
<div class="kp-inputgroup" role="group" aria-labelledby="dob">
<select class="kp-input" name="birth_month" aria-label="Month" required><option value="">Month</option>${MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join("")}</select>
<select class="kp-input" name="birth_year" aria-label="Year" required><option value="">Year</option>${Array.from({ length: 80 }, (_, i) => year - 4 - i).map((y) => `<option value="${y}">${y}</option>`).join("")}</select>
</div></div>
<p class="kp-hint">We only keep the month and year, to check you are old enough to sign up on your own.</p>
<button class="kp-btn kp-primary" type="submit">Continue</button></form>
<a class="kp-textlink" href="/signup${qs(app, returnTo, { via })}">« Back</a>` }, res);
}

function refusedPage(res, { app, outcome }) {
  const why = {
    too_young: "You're not old enough to make an account on your own.",
    needs_school: "In your country, pupils your age get their account from their school.",
    needs_parent: "In your country, a parent needs to agree before pupils your age can sign up.",
    no_rule: "We can't take pupil sign-ups from your country yet.",
  }[outcome] ?? "You can't sign up on your own.";
  page({ title: "Ask your teacher", app, body: `
<p class="kp-lead">${esc(why)}</p>
<div class="kp-card-panel"><p><strong>Ask your teacher for a pupil card.</strong> It has a school code, a pupil ID and a PIN, and you sign in with <strong>Pupil card sign-in</strong>.</p></div>
<p class="kp-hint">Nothing you typed here has been saved.</p>` }, res);
}

function messagePage(res, { app, title, text, link, status = 200 }) {
  page({ title, app, status, body: `<p class="kp-lead">${esc(text)}</p>${link ? `<a class="kp-btn kp-primary kp-linkbtn" href="${esc(link.href)}">${esc(link.label)}</a>` : ""}` }, res);
}

// --- Keycloak hand-off ------------------------------------------------------

const b64url = (buf) => buf.toString("base64url");

async function startKeycloak(res, { kind, app, returnTo, country, birthYearMonth, via, invitation }) {
  const verifier = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(16));
  const s = (await pool.query(
    `insert into signup_session (kind, app_code, return_to, country_code, birth_year_month, pkce_verifier, nonce, invitation_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [kind, app?.code ?? null, returnTo, country ?? null, birthYearMonth ?? null, verifier, nonce, invitation?.id ?? null])).rows[0];
  // Sign-ups use Keycloak's registration page; "sign in instead" (and finishing
  // for someone already signed in) uses the normal sign-in page.
  const endpoint = kind === "existing" || via === "signin" ? "auth" : "registrations";
  const p = new URLSearchParams({
    client_id: kc.signupClientId, response_type: "code", scope: "openid email profile",
    redirect_uri: callbackUrl(), state: s.id, nonce,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
    ...(invitation ? { login_hint: invitation.email } : {}),
  });
  res.cookie(COOKIE, s.id, { httpOnly: true, sameSite: "lax", secure: config.publicUrl.startsWith("https:"), path: "/signup", maxAge: 3600_000 });
  res.redirect(303, `${kc.publicUrl}/realms/${kc.realm}/protocol/openid-connect/${endpoint}?${p}`);
}

async function exchangeCode(code, verifier) {
  const r = await fetch(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callbackUrl(), code_verifier: verifier,
      client_id: kc.signupClientId, client_secret: kc.signupClientSecret }),
  });
  if (!r.ok) throw fail(502, "keycloak_exchange", `Keycloak code exchange: ${r.status} ${await r.text()}`);
  return r.json();
}

function cookieOf(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

async function where(app, returnTo) {
  return returnTo ?? (app?.return_urls?.[0] || null);
}

// --- routes -----------------------------------------------------------------

export const signup = express.Router();
signup.use("/assets", express.static(new URL("../public/", import.meta.url).pathname, { maxAge: "1d", fallthrough: false }));
signup.use(express.urlencoded({ extended: false, limit: "8kb" }));

async function ctx(req) {
  const src = req.method === "POST" ? req.body ?? {} : req.query;
  const app = await findApp(pool, src.app);
  const found = src.invite ? await findInvitation(pool, String(src.invite)) : null;
  return { app, returnTo: safeReturnTo(app, src.return_to), via: src.via === "signin" ? "signin" : null,
    invite: found?.invitation && !found.error ? { token: String(src.invite), invitation: found.invitation } : null };
}

signup.get("/", async (req, res) => startPage(res, await ctx(req)));
signup.get("/teacher", async (req, res) => teacherPage(res, await ctx(req)));
signup.get("/pupil", async (req, res) => pupilPage(res, await ctx(req)));
signup.get("/existing", async (req, res) => {
  const { app, returnTo, invite } = await ctx(req);
  await startKeycloak(res, { kind: "existing", app, returnTo, invitation: invite?.invitation });
});

// The link in a school invitation email.
signup.get("/invite/:token", async (req, res) => {
  const found = await findInvitation(pool, req.params.token);
  if (found.error) {
    const text = { accepted: "This invitation has already been used. Sign in to the app as usual.",
      expired: "This invitation has expired. Ask the school for a new one.",
      revoked: "This invitation was withdrawn. Ask the school for a new one." }[found.error] ?? "This invitation link is not right. Check you copied all of it.";
    return messagePage(res, { title: "Invitation can't be used", text, status: found.error === "not_found" ? 404 : 410 });
  }
  const inv = found.invitation;
  const role = { teacher: "a teacher", school_admin: "a school admin", technician: "a technician" }[inv.role] ?? inv.role;
  const t = encodeURIComponent(req.params.token);
  page({ title: `Join ${inv.school_name}`, body: `
<p class="kp-lead">You're invited to join <strong>${esc(inv.school_name)}</strong> as ${esc(role)}. Use <strong>${esc(inv.email)}</strong>, the address the invitation went to.</p>
<form class="kp-form" method="post" action="/signup">${hidden(null, null, { kind: "teacher", invite: req.params.token })}
<input type="hidden" name="country" value="SA">
<button class="kp-btn kp-primary" type="submit">Create my account</button></form>
<a class="kp-btn kp-secondary kp-linkbtn-alt" href="/signup/existing?invite=${t}">I already have an account</a>
<p class="kp-hint">Already use Dino or another mr-salih.org app with this email? Choose "I already have an account".</p>` }, res);
});

signup.post("/", async (req, res) => {
  const c = await ctx(req);
  const b = req.body ?? {};
  const kind = b.kind;
  const country = COUNTRY_CODES.has(b.country) ? b.country : null;
  if (kind === "teacher") {
    if (!country) return teacherPage(res, { ...c, error: "Choose your country." });
    return startKeycloak(res, { kind, country, ...c, invitation: c.invite?.invitation });
  }
  if (kind === "pupil") {
    const m = Number(b.birth_month), y = Number(b.birth_year);
    if (!country || !(m >= 1 && m <= 12) || !(y >= 1900 && y <= 2100)) return pupilPage(res, { ...c, error: "Choose your country and the month and year you were born." });
    const birthYearMonth = `${y}-${String(m).padStart(2, "0")}-01`;
    let gate;
    try {
      gate = await ageGate(pool, { country, birthYearMonth });
    } catch (e) {
      if (e.status === 400) return pupilPage(res, { ...c, error: e.message });
      throw e;
    }
    // Refusals are not stored anywhere, not even in the audit log: nothing identifies the child.
    if (gate.outcome !== "ok") return refusedPage(res, { app: c.app, outcome: gate.outcome });
    return startKeycloak(res, { kind, country, birthYearMonth, ...c });
  }
  return startPage(res, c);
});

signup.get("/callback", async (req, res) => {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const session = /^[0-9a-f-]{36}$/.test(state)
    ? (await pool.query(`select * from signup_session where id = $1`, [state])).rows[0] : null;
  const app = session?.app_code ? await findApp(pool, session.app_code) : null;
  const startAgain = { href: `/signup${qs(app, session?.return_to)}`, label: "Start again" };
  if (!session || session.completed_at || new Date(session.expires_at) < new Date() || cookieOf(req, COOKIE) !== session.id) {
    return messagePage(res, { app, status: 400, title: "That link has expired", text: "Sign-up links only work once, in the browser that started them.", link: startAgain });
  }
  if (req.query.error) {
    return messagePage(res, { app, title: "Sign-up stopped", text: "Nothing was set up. You can start again whenever you like.", link: startAgain });
  }
  const tokens = await exchangeCode(String(req.query.code ?? ""), session.pkce_verifier);
  const { payload } = await jwtVerify(tokens.id_token, kcJwks, { issuer: kcIssuer, audience: kc.signupClientId });
  if (payload.nonce !== session.nonce) throw fail(400, "bad_nonce", "Sign-up check failed");
  await pool.query(`update signup_session set completed_at = now() where id = $1`, [session.id]);
  res.clearCookie(COOKIE, { path: "/signup" });

  let result;
  try {
    result = await tx((db) => completeSignup(db, { session, user: payload }));
  } catch (e) {
    if (e.code?.startsWith("pupil_")) {
      // The rule changed between the two steps: remove the Keycloak account
      // the form just made, since UMS will not take this child.
      await keycloak.deleteUser(payload.sub).catch((err) => console.error("[signup] delete refused pupil:", err.message));
      return refusedPage(res, { app, outcome: e.code.slice("pupil_".length) });
    }
    if (e.code === "email_in_use") return messagePage(res, { app, status: 409, title: "You already have an account",
      text: "That email already has an mr-salih.org account. Sign in with it instead.", link: { href: `/signup/existing${qs(app, session.return_to)}`, label: "Sign in" } });
    if (e.code === "invitation_email_mismatch") return messagePage(res, { app, status: 403, title: "Different email",
      text: "This invitation is for another email address. Sign up or sign in with the address the invitation was sent to." });
    if (e.code === "invitation_gone") return messagePage(res, { app, status: 410, title: "Invitation can't be used",
      text: "This invitation has expired, was withdrawn or was already used. Ask the school for a new one." });
    if (e.code === "account_not_active") return messagePage(res, { app, status: 403, title: "Account not active",
      text: "This account can't be used right now. Ask your teacher or school, or contact mr-salih.org." });
    throw e;
  }

  if (result.status === "choose_kind") return startPage(res, { app, returnTo: session.return_to, via: "signin",
    note: "You're signed in, but your account isn't set up for the apps yet." });

  if (result.joined) {
    const school = (await pool.query(`select name from school where id = $1`, [result.joined.school_id])).rows[0];
    return messagePage(res, { app, title: "You're in", text: `You're now ${result.joined.role === "teacher" ? "a teacher" : "staff"} at ${school?.name ?? "the school"}. Open Dino or another mr-salih.org app and sign in with this email.` });
  }
  const target = await where(app, session.return_to);
  if (result.app_access === "pending") {
    return messagePage(res, { app, title: "Waiting for a yes", text: `Your account is ready. ${app?.name ?? "This app"} needs to approve new users first; we'll let you know.` });
  }
  if (target) return res.redirect(303, target);
  messagePage(res, { app, title: "You're all set", text: "Your account is ready. Go back to the app and sign in." });
});

/** Drops sign-up sessions older than a day (server.js runs this hourly). */
export async function sweepSignupSessions(db) {
  await db.query(`delete from signup_session where created_at < now() - interval '1 day'`);
}

