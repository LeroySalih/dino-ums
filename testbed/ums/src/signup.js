// Central sign-up (docs/design/08-sign-up.md).
//
// Schools only (Leroy, Dec 5, 2026): UMS keeps no personal data outside
// schools. There is no public teacher sign-up and no solo teacher space.
//
// Apps send people to GET /signup?app=<client id or app code>&return_to=<url>,
// which explains that accounts come from schools and offers "Sign in".
// Staff: a verified school's invitation email links to /signup/invite/<token>,
// which opens Keycloak's own registration form (DINO look) for that email, or
// the sign-in page for someone who already has an account. Keycloak sends the
// person back to /signup/callback, where UMS makes the account and puts them
// in the school, and returns them to the app, already signed in at Keycloak.
//
// Pupils: only in a verified school's class. A class link or join code opens
// the join page below (/signup/join/<code>): username or email, and a
// password, no email check; the teacher lets each one in.
//
// Teachers' passwords are only typed into Keycloak. Pupils' join page posts the
// chosen password to UMS, which sets it in Keycloak and keeps nothing.
import express from "express";
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { acceptInvitation, findInvitation, invitationClasses } from "./invitations.js";
import { joinClass, mayJoinAsPupil } from "./classes.js";
import { agreeBox, footer, homeTermsDue, parseAgree, recordAcceptance, DINO_CSS_V, SIGNUP_CSS_V } from "./legal.js";
import { createWebSession, landingAfterSignIn, readWebSession, safeNext } from "./websession.js";
import { requirePupilData } from "./agreements.js";
import { schoolOpen } from "./pilot.js";
import { appForClient } from "./apps.js";
import { withArticle } from "./schoolroles.js";
import { checkLogin } from "./canary.js";
import { usedTwoStep } from "./adminlogin.js";
import { SIGN_IN_FLOWS, appFlows, appRefuses, installation, requireAppFlow, requireFlow } from "./installation.js";
import { checkSchoolForm, createSignedUpSchool } from "./schoolsignup.js";
import { currentAgreementVersion } from "./agreements.js";
import { isPupilAccount } from "./parents.js";
import { askParentForPassword } from "./pupilemail.js";
import { continueParentWizard } from "./wizard.js";
import { codesStopped } from "./parentway.js";
import { why } from "./why.js";

const kc = config.keycloak;
const kcIssuer = `${kc.publicUrl}/realms/${kc.realm}`;
const kcJwks = createRemoteJWKSet(new URL(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`));
const callbackUrl = () => `${config.publicUrl}/signup/callback`;
const COOKIE = "ums_signup";
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// --- the rules, usable without HTTP (tests call these) ----------------------

/** The app a sign-up is for, from a Keycloak client id or an app code. Null if unknown. */
export async function findApp(db, appParam) {
  if (!appParam || typeof appParam !== "string") return null;
  const code = (await appForClient(db, appParam)) ?? appParam;
  return (await db.query(
    `select code, name, access_policy, return_urls from app
      where code = $1 and status = 'active' and data_mode = 'school_agreement' and code not in ('ums','ums-admin')`,
    [code])).rows[0] ?? null;
}

/**
 * The app a page was opened from, also one that is switched off or not approved,
 * so that its sign-ups are refused (signupRefused) and don't carry on without it.
 */
export async function cameFrom(db, appParam) {
  if (!appParam || typeof appParam !== "string") return null;
  const code = (await appForClient(db, appParam)) ?? appParam;
  return (await db.query(`select code, name, access_policy, return_urls from app where code = $1 and code not in ('ums','ums-admin')`, [code])).rows[0] ?? null;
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

/**
 * A school pupil's address is marked confirmed in Keycloak without a check
 * (createJoiningPupil, src/pupilemail.js), so Keycloak's word doesn't count for
 * them. It does for everyone else, and for a pupil who signed up alone.
 */
const emailWasChecked = async (db, account) => Boolean(account.self_signed_up_at) || !(await isPupilAccount(db, account.id));

/**
 * Finishes a sign-up once Keycloak has the account. A new account is made only
 * for a school invitation (kind teacher, with invitation_id).
 *   session: the signup_session row (kind teacher | existing, country, app, invitation, join code)
 *   user:    from Keycloak's id token: { sub, email, email_verified, given_name, family_name }
 * Returns { status: 'done', account_id, group_id, existing, app_access } or
 * { status: 'not_in_school' } when someone who only signed in has no UMS account.
 */
export async function completeSignup(db, { session, user }) {
  const found = (await db.query(`select * from account where keycloak_sub = $1`, [user.sub])).rows[0];
  if (["parent", "school", "class_teacher"].includes(session.kind)) return completeAdultSignup(db, { session, user, found });
  if (found) {
    if (user.email_verified === true && found.email && !found.email_verified_at && await emailWasChecked(db, found)) await db.query(`update account set email_verified_at = now() where id = $1`, [found.id]);
    if (found.status !== "active") throw fail(403, "account_not_active", `This account is ${found.status}`);
    await recordSessionAcceptance(db, session, found.id);
    const access = await grantAppAccess(db, found.id, session.app_code, "first_sign_in");
    const joined = session.invitation_id ? await acceptInvitation(db, { invitationId: session.invitation_id, account: found, via: session.app_code ?? "ums" }) : null;
    const classJoin = session.join_code ? await joinClass(db, { account: found, joinCode: session.join_code, via: session.app_code ?? "ums" }) : null;
    return { status: "done", existing: true, account_id: found.id, group_id: joined?.group_id ?? classJoin?.group_id ?? null,
      app_access: access?.status ?? null, joined, classJoin };
  }
  if (session.kind === "existing") return { status: session.join_code ? "no_account" : "not_in_school" };
  if (session.kind !== "teacher") throw fail(400, "bad_kind", "Unknown sign-up kind");
  if (!session.invitation_id) throw fail(403, "invitation_required", "Teacher accounts come from a school's invitation");
  if (!user.email) throw fail(400, "no_email", "Keycloak returned no email for this account");
  if (user.email_verified === false && config.signup.requireVerifiedEmail) throw fail(403, "email_not_verified", "Check your email first");
  const taken = (await db.query(`select 1 from account where email = $1`, [user.email])).rowCount;
  if (taken) throw fail(409, "email_in_use", "An account with this email already exists");

  const given = user.given_name ?? null, family = user.family_name ?? null;
  const country = session.country_code ?? installation().dataRegion;
  const account = (await db.query(
    `insert into account (keycloak_sub, email, display_name, country_code, email_verified_at) values ($1,$2,$3,$4, case when $5 then now() end) returning *`,
    [user.sub, user.email, [given, family].filter(Boolean).join(" ") || null, country, user.email_verified === true])).rows[0];
  await recordSessionAcceptance(db, session, account.id);
  const access = await grantAppAccess(db, account.id, session.app_code, "signup");
  const joined = await acceptInvitation(db, { invitationId: session.invitation_id, account, via: session.app_code ?? "ums" });
  const groupId = joined.group_id;
  await audit(db, { actorAccount: account.id, capacity: "self", via: session.app_code ?? "ums", groupId,
    action: `signup.${session.kind}`, targetType: "account", targetId: account.id,
    after: { kind: session.kind, country, app: session.app_code ?? null } });
  return { status: "done", existing: false, account_id: account.id, group_id: groupId, app_access: access?.status ?? null, joined };
}

/**
 * A parent's own account (/signup/parent), a teacher signing up a new school
 * (/signup/school) or a teacher without a school (/signup/class). All need an email address Keycloak has verified, always
 * (Leroy, Dec 21 2026). Someone who already has an account signs in instead
 * and carries on with it, unless it is a pupil's.
 */
async function completeAdultSignup(db, { session, user, found }) {
  if (found && found.status !== "active") throw fail(403, "account_not_active", `This account is ${found.status}`);
  if (!user.email && !found?.email) throw fail(400, "no_email", "Sign up with an email address");
  if (user.email_verified !== true) throw fail(403, "email_not_verified", "Check your email first: open the link we sent, then sign in");
  if (session.kind === "school") await requireAppFlow(db, "school", session.app_code);
  let account = found;
  if (!account) {
    if (session.kind === "class_teacher") await requireAppFlow(db, "teacherNoSchool", session.app_code);
    if (session.kind === "parent" && !parentsWelcome()) throw fail(403, "school_flow_off", "New parent accounts are switched off for now.");
    const refused = session.kind === "parent" ? await appRefuses(db, PARENT_FLOWS, session.app_code) : null;
    if (refused) throw Object.assign(fail(403, "school_flow_off", `${refused.text}.`), { refused });
    const taken = (await db.query(`select 1 from account where email = $1`, [user.email])).rowCount;
    if (taken) throw fail(409, "email_in_use", "An account with this email already exists");
    account = (await db.query(
      `insert into account (keycloak_sub, email, display_name, country_code, email_verified_at, parent_signed_up_at)
       values ($1,$2,$3,$4, now(), case when $5 then now() end) returning *`,
      [user.sub, user.email, [user.given_name, user.family_name].filter(Boolean).join(" ") || null, installation().dataRegion, session.kind === "parent"])).rows[0];
    await audit(db, { actorAccount: account.id, capacity: "self", via: session.app_code ?? "ums", action: `signup.${session.kind === "school" ? "school_admin" : session.kind}`,
      targetType: "account", targetId: account.id, after: { email_verified: true } });
  } else if (!account.email_verified_at && account.email) {
    account = (await db.query(`update account set email_verified_at = now() where id = $1 returning *`, [account.id])).rows[0];
  }
  if (session.kind === "parent") {
    await recordAcceptance(db, { accountId: account.id, versions: session.legal_versions, via: session.app_code ?? "ums", context: "parent_signup", ip: session.client_ip ?? null });
    return { status: "done", existing: Boolean(found), account_id: account.id, parent: true };
  }
  if (session.kind === "class_teacher") {
    await recordAcceptance(db, { accountId: account.id, versions: session.legal_versions, via: session.app_code ?? "ums", context: "class_teacher_signup", ip: session.client_ip ?? null });
    return { status: "done", existing: Boolean(found), account_id: account.id, classTeacher: true };
  }
  const school = await createSignedUpSchool(db, { account, form: session.school_form ?? {}, versions: session.legal_versions, ip: session.client_ip ?? null });
  return { status: "done", existing: Boolean(found), account_id: account.id, school };
}

/** Records the Terms and Privacy versions ticked on the form that started this sign-up, if any. */
async function recordSessionAcceptance(db, session, accountId) {
  if (!session.legal_versions) return;
  await recordAcceptance(db, { accountId, versions: session.legal_versions, via: session.app_code ?? "ums",
    context: session.invitation_id ? "school_invitation" : "teacher_signup", ip: session.client_ip ?? null });
}

// --- pages ----------------------------------------------------------------

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function page({ title, app, body, status = 200 }, res) {
  res.status(status).type("html").set("Cache-Control", "no-store").set("X-Frame-Options", "DENY")
    .set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; form-action 'self' " + kc.publicUrl)
    .send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · mr-salih.org</title>
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css?v=${DINO_CSS_V}">
<link rel="stylesheet" href="/signup/assets/css/signup.css?v=${SIGNUP_CSS_V}"></head>
<body class="dino-body"><div class="dino-page">
<header class="dino-bar"><div class="dino-bar-inner"><a class="dino-brand lg-brand" href="/" aria-label="Dino: home"><img src="/signup/assets/img/dino-mark.png" alt="" width="44" height="35"><span class="dino-word">Dino</span></a></div></header>
<main class="dino-main"><div class="dino-grid">
<section class="dino-hero" aria-hidden="true"><p class="dino-eyebrow">One account for every app</p>
<p class="dino-hero-title">One school account — <em>every app.</em></p>
<p class="dino-hero-text">Your school's mr-salih.org account works in Dino, the Materials Shop and the other mr-salih.org apps.</p>
<img class="dino-hero-img dino-hero-logo" src="/signup/assets/img/dino-mark.png" alt="" width="160" height="128"></section>
<div class="dino-cardwrap"><div class="kp">
<header class="kp-head">${app ? `<p class="kp-app"><span class="kp-app-dot" aria-hidden="true"></span>Creating an account for ${esc(app.name)}</p>` : ""}
<h1 class="kp-title">${esc(title)}</h1></header>
<div class="kp-content">${body}</div>
</div></div></div></main>
${footer()}
</div></body></html>`);
}

export const hidden = (app, returnTo, extra = {}) =>
  [["app", app?.code], ["return_to", returnTo], ...Object.entries(extra)]
    .filter(([, v]) => v).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");

export const qs = (app, returnTo, extra = {}) => {
  const p = new URLSearchParams();
  if (app) p.set("app", app.code);
  if (returnTo) p.set("return_to", returnTo);
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

/** Parents link to a child at school or set one up at home, so a new parent account needs one of those ways in. */
// Parents of a school's pupils come under School, with no switch of their own (rule 37, Leroy, Dec 30 2026).
const PARENT_FLOWS = ["school", "parentHomeAccounts"];
export const parentsWelcome = () => PARENT_FLOWS.some((f) => installation()[f]);
/** No home accounts here, and no codes any more: a parent makes an account only through the school's email. */
const onlyByEmail = () => codesStopped() && !installation().parentHomeAccounts;

/**
 * The page for a sign-up that came from an app where its flow is off: UMS makes no
 * account (Leroy, Dec 30 2026). `refused` is from appRefuses() (src/installation.js).
 */
export function signupRefused(res, refused, { app = null, returnTo = null, text = "No account was made. If you already have an account, you can still sign in to it here." } = {}) {
  messagePage(res, { status: 403, title: refused.text, text,
    link: refused.other ? { href: `/signup${qs(app, returnTo)}`, label: "Other ways to sign up" } : { href: "/account", label: "Sign in to my account" } });
}

// No public teacher sign-up (Leroy, Dec 5, 2026): accounts come from schools.
// Where home accounts are on, /signup opens the wizard instead (src/wizard.js)
// and only someone who signed in with no school lands here.
// Shows only the ways in that are switched on (src/installation.js).
async function startPage(res, { app, returnTo, via, note }) {
  const inst = installation(), its = app ? await appFlows(pool, app.code) : null;
  const on = Object.fromEntries(SIGN_IN_FLOWS.map((f) => [f.key, its ? its[f.api] : inst[f.key]]));
  const signedIn = via === "signin";
  const refused = app && !signedIn ? await appRefuses(pool, SIGN_IN_FLOWS.filter((f) => f.key !== "guest").map((f) => f.key), app.code) : null;
  if (refused) return signupRefused(res, refused, { app, returnTo });
  page({ title: signedIn ? "Not part of a school yet" : on.school || on.teacher || on.teacherNoSchool ? "Accounts come from your school" : "New accounts are switched off", app, body: `
${note ? `<p class="kp-alert kp-alert-warning" role="status">${esc(note)}</p>` : ""}
${on.school || on.teacher || on.teacherNoSchool ? "" : `<p class="kp-lead">Nobody can make a new account here for now. If you already have one, you can still sign in to it here.</p>`}
${on.school ? `<p class="kp-lead"><strong>Teachers:</strong> your school invites you. Ask your school's admin to send an invitation to your school email address, then use the link in that email.</p>` : ""}
${on.teacherNoSchool ? `<p class="kp-lead"><strong>Teachers without a school here:</strong> make a class of your own. Your pupils get made-up names and PINs.</p>
<a class="kp-btn kp-secondary kp-linkbtn-alt" href="${signedIn ? "/account/classes" : "/signup/class"}${esc(qs(app, returnTo))}">Make a class of my own</a>` : ""}
${on.teacher ? `<p class="kp-lead"><strong>Pupils:</strong> your teacher gives you a class link or a class code.</p>
<a class="kp-btn kp-secondary kp-linkbtn-alt" href="/signup/join${esc(qs(app, null))}">I have a class code</a>` : ""}
${on.guest ? `<p class="kp-hint">Without an account you can still use the apps as a guest. Nothing about you is kept.</p>` : ""}
${on.school && codesStopped() ? `<p class="kp-lead"><strong>Parents:</strong> your child's school sends you an email. Use the link in it to see your child's progress. If you didn't get one, ask the school.</p>`
    : PARENT_FLOWS.some((f) => on[f]) ? `<p class="kp-lead"><strong>Parents:</strong> make your own parent account, then link to your child with the code from their school.</p>
<a class="kp-btn kp-secondary kp-linkbtn-alt" href="/signup/parent${qs(app, returnTo)}">Make a parent account</a>` : ""}
${on.school ? `<p class="kp-hint">Is your school new to mr-salih.org? A teacher who may sign for the school can <a class="kp-textlink" href="/signup/school${esc(qs(app, null))}">sign up the school</a>. We check every school by hand before it can invite teachers or take pupils.</p>` : ""}
${signedIn ? "" : `<a class="kp-btn kp-primary kp-linkbtn" href="/signup/existing${qs(app, returnTo)}">Sign in</a>`}` }, res);
}

export function messagePage(res, { app, title, text, link, status = 200, signOut = false, pupilNotice = false }) {
  page({ title, app, status, body: `<p class="kp-lead">${esc(text)}</p>${pupilNotice
    ? `<p class="kp-hint">Before you start, read <a href="/legal/pupils" target="_blank" rel="noopener">how we look after your data</a>. You will see it again the first time you sign in.</p>` : ""}${link ? `<a class="kp-btn kp-primary kp-linkbtn" href="${esc(link.href)}">${esc(link.label)}</a>` : ""}${signOut
    ? `<p class="kp-hint">Signed in with the wrong account? Sign out, then open the link again.</p><a class="kp-btn kp-secondary kp-linkbtn" href="/account/sign-out">Sign out</a>` : ""}` }, res);
}

/**
 * The sign-in worked but what it was for didn't (e.g. staff opening a class
 * link). The person is still signed in to Keycloak, so a "Sign out" button
 * must end that too: give them a UMS web session tied to this Keycloak sign-in,
 * which /account/sign-out ends along with it (Leroy, Dec 6 2026). Without a
 * UMS account there is nothing to tie it to, so no button.
 */
export async function signedInProblem(req, res, payload, page) {
  const acc = (await pool.query(`select id from account where keycloak_sub = $1 and status = 'active'`, [payload.sub])).rows[0];
  if (acc && payload.sid) await createWebSession(pool, res, { accountId: acc.id, ip: req.ip, kcSid: payload.sid });
  return messagePage(res, { ...page, signOut: Boolean(acc && payload.sid) });
}

/**
 * A sign-up refused after Keycloak's registration page: Keycloak made the login
 * already, so it goes again. Only one made since this sign-up started that has no UMS
 * account. Returns true if the person has no account left.
 */
export async function dropNewLogin(sub, since, k = keycloak) {
  if ((await pool.query(`select 1 from account where keycloak_sub = $1`, [sub])).rowCount) return false;
  try {
    const user = await k.getUser(sub);
    if (user && !(user.createdTimestamp >= new Date(since).getTime())) return false;
    if (user) await k.deleteUser(sub);
    return true;
  } catch (e) {
    console.error("[signup] login of a refused sign-up:", why(e));
    return false;
  }
}

// --- Keycloak hand-off ------------------------------------------------------

const b64url = (buf) => buf.toString("base64url");

export async function startKeycloak(res, { kind, app, returnTo, country, via, invitation, joinCode, loginHint, legalVersions = null, ip = null, nextPath = null, schoolForm = null, wizard = false }) {
  const verifier = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(16));
  const s = (await pool.query(
    `insert into signup_session (kind, app_code, return_to, country_code, pkce_verifier, nonce, invitation_id, join_code, legal_versions, client_ip, next_path, school_form)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
    [kind, app?.code ?? null, returnTo ?? null, country ?? null, verifier, nonce, invitation?.id ?? null, joinCode ?? null,
     legalVersions ? JSON.stringify(legalVersions) : null, ip, kind === "web" || kind === "web_mfa" ? safeNext(nextPath) : wizard ? "wizard" : null, schoolForm ? JSON.stringify(schoolForm) : null])).rows[0];
  // Sign-ups use Keycloak's registration page; "sign in instead" (and finishing
  // for someone already signed in) uses the normal sign-in page.
  const endpoint = kind === "existing" || kind === "web" || kind === "web_mfa" || via === "signin" ? "auth" : "registrations";
  const p = new URLSearchParams({
    // web_mfa: before an export link opens (GDPR day 4). Keycloak's ums-export
    // client always asks for the password and an authenticator app code.
    client_id: kind === "web_mfa" ? kc.exportClientId : kc.signupClientId, response_type: "code", scope: "openid email profile",
    redirect_uri: callbackUrl(), state: s.id, nonce,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
    // UMS's own pages (exports, signing the data agreement) always ask for the
    // password, even if a sign-in session is still alive in the browser
    // (Leroy, Dec 5 2026: signed out, then straight back in).
    ...(kind === "web" || kind === "web_mfa" ? { prompt: "login" } : {}),
    ...(kind === "web_mfa" ? { max_age: "0" } : {}),
    ...(invitation ? { login_hint: invitation.email } : loginHint ? { login_hint: loginHint } : {}),
  });
  res.cookie(COOKIE, s.id, { httpOnly: true, sameSite: "lax", secure: config.publicUrl.startsWith("https:"), path: "/signup", maxAge: 3600_000 });
  res.redirect(303, `${kc.publicUrl}/realms/${kc.realm}/protocol/openid-connect/${endpoint}?${p}`);
}

async function exchangeCode(code, verifier, clientId = kc.signupClientId) {
  const r = await fetch(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callbackUrl(), code_verifier: verifier,
      // ums-export is a public client (PKCE only): no secret.
      client_id: clientId, ...(clientId === kc.signupClientId ? { client_secret: kc.signupClientSecret } : {}) }),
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
  const app = await cameFrom(pool, src.app);
  const found = src.invite ? await findInvitation(pool, String(src.invite)) : null;
  return { app, returnTo: safeReturnTo(app, src.return_to), via: src.via === "signin" ? "signin" : null,
    invite: found?.invitation && !found.error ? { token: String(src.invite), invitation: found.invitation } : null };
}

// A way in that is switched off (src/installation.js): say so before anyone types
// anything, also where only the app they came from has it off. The same check runs
// again where the account is made.
const flowOn = (flow, title) => async (req, res, go) => {
  try { requireFlow(flow); } catch (e) { return messagePage(res, { status: 403, title, text: e.message, link: { href: "/signup/existing", label: "Sign in" } }); }
  const c = await ctx(req);
  const refused = await appRefuses(pool, flow, c.app?.code);
  if (refused) return signupRefused(res, refused, c);
  go();
};
signup.use("/join", flowOn("teacher", "Class links are switched off"));
signup.use("/invite", flowOn("school", "Invitations are switched off"));
signup.use("/school", flowOn("school", "School sign-up is switched off"));
signup.use("/class", flowOn("teacherNoSchool", "Classes without a school are switched off"));
signup.use("/parent", async (req, res, go) => {
  if (!parentsWelcome()) return messagePage(res, { status: 403, title: "Parent accounts are switched off", text: "New parent accounts are switched off for now. If you already have one, you can still sign in to it here.", link: { href: "/signup/existing", label: "Sign in" } });
  if (onlyByEmail()) return messagePage(res, { status: 403, title: "Your child's school sends you an email", text: "Use the link in that email to make your account. If you didn't get one, ask the school. If you already have an account, you can sign in to it here.", link: { href: "/signup/existing", label: "Sign in" } });
  const c = await ctx(req);
  const refused = await appRefuses(pool, PARENT_FLOWS, c.app?.code);
  if (refused) return signupRefused(res, refused, c);
  go();
});

signup.get("/", async (req, res) => startPage(res, await ctx(req)));
// The old teacher sign-up page: there is none now.
signup.get("/teacher", async (req, res) => startPage(res, await ctx(req)));
signup.get("/existing", async (req, res) => {
  const { app, returnTo, invite } = await ctx(req);
  // School staff tick the Terms box on the invitation page first.
  if (invite) return res.redirect(303, `/signup/invite/${encodeURIComponent(invite.token)}`);
  if (req.query.join && !installation().teacher) return res.redirect(303, "/signup/join");
  const refused = req.query.join ? await appRefuses(pool, "teacher", app?.code) : null;
  if (refused) return signupRefused(res, refused, { app, returnTo });
  const cls = req.query.join ? await classForCode(pool, req.query.join) : null;
  // Signing in is not signing up: nobody is refused here. Only an app that is in use is remembered.
  await startKeycloak(res, { kind: "existing", app: app && await findApp(pool, app.code), returnTo, joinCode: cls?.join_code ?? null });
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
  const role = withArticle(inv.role_name ?? inv.role);
  const classes = await invitationClasses(pool, inv.id);
  page({ title: `Join ${inv.school_name}`, body: `
${req.query.agree === "missing" ? `<p class="kp-alert kp-alert-error" role="alert">Tick the box to agree to the Terms and Conditions and the Privacy Statement.</p>` : ""}
<p class="kp-lead">You're invited to join <strong>${esc(inv.school_name)}</strong> as ${esc(role)}. Use <strong>${esc(inv.email)}</strong>, the address the invitation went to.</p>
${classes.length ? `<p class="kp-hint">You will teach: ${esc(classes.map((c) => c.label).join(", "))}.</p>` : ""}
<form class="kp-form" method="post" action="/signup">${hidden(null, null, { invite: req.params.token })}
${agreeBox()}
<button class="kp-btn kp-primary" type="submit" name="kind" value="teacher">Create my account</button>
<button class="kp-btn kp-secondary" type="submit" name="kind" value="existing">I already have an account</button></form>
<p class="kp-hint">Already use Dino or another mr-salih.org app with this email? Choose "I already have an account".</p>` }, res);
});

// --- parents and new schools (Leroy, Dec 21 2026; GDPR rules 10, 11, 25) -------------
// Where parents can set up home accounts, /signup/parent is the wizard's
// (src/wizard.js); this page is for an installation with schools only.

function parentPage(res, { app, returnTo, error }) {
  page({ title: "Make a parent account", app, status: error ? 400 : 200, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p class="kp-lead">A parent account is for a parent or carer. With it you can:</p>
<ul class="kp-list"><li>link to your child with the code their school gives you (one code for each child)</li></ul>
<p class="kp-hint">We check your email address before the account works.</p>
<form class="kp-form" method="post" action="/signup">${hidden(app, returnTo)}
${agreeBox()}
<button class="kp-btn kp-primary" type="submit" name="kind" value="parent">Create my parent account</button>
<button class="kp-btn kp-secondary" type="submit" name="kind" value="parent_existing">I already have an account</button></form>` }, res);
}

function schoolPage(res, { app = null, error, form = {} }) {
  const v = currentAgreementVersion();
  page({ title: "Sign up your school", status: error ? 400 : 200, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p class="kp-lead">Sign up a school that is new to mr-salih.org. You become its first school admin.</p>
<p class="kp-hint">Use your school email address. We check every school by hand (its website and its own email domain) before it can invite teachers or take pupils.</p>
<form class="kp-form" method="post" action="/signup/school">${hidden(app, null)}
<div class="kp-field"><label class="kp-label" for="school_name">School's full name</label><input class="kp-input" id="school_name" name="school_name" required maxlength="120" value="${esc(form.school_name)}"></div>
<div class="kp-field"><label class="kp-label" for="website">School's website</label><input class="kp-input" id="website" name="website" required maxlength="200" inputmode="url" value="${esc(form.website)}"></div>
<div class="kp-field"><label class="kp-label" for="town">Town or city</label><input class="kp-input" id="town" name="town" maxlength="80" value="${esc(form.town)}"></div>
<div class="kp-field"><label class="kp-label" for="signer_name">Your full name</label><input class="kp-input" id="signer_name" name="signer_name" required maxlength="120" autocomplete="name" value="${esc(form.signer_name)}"></div>
<div class="kp-field"><label class="kp-label" for="signer_role">Your role at the school</label><input class="kp-input" id="signer_role" name="signer_role" required maxlength="80" value="${esc(form.signer_role)}"></div>
<input type="hidden" name="version" value="${esc(v)}">
<p class="kp-info">Read the <a class="kp-textlink" href="/legal/school-agreement" target="_blank" rel="noopener">school data agreement</a> (version ${esc(v)}). It takes effect as soon as you finish signing up, and we keep a record of who signed, the version, the time and your IP address.</p>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="authorised" value="yes"><span>I am authorised to sign this data agreement for the school, and I sign it for the school.</span></label>
${agreeBox()}
<button class="kp-btn kp-primary" type="submit" name="account" value="new">Create my account and the school</button>
<button class="kp-btn kp-secondary" type="submit" name="account" value="existing">I already have an account</button></form>` }, res);
}

// A teacher without a school (src/noschool.js): an account in their own name,
// then on to /account/classes, where they accept the class agreement.
function classTeacherPage(res, { app, returnTo, error }) {
  page({ title: "Make a class of your own", app, status: error ? 400 : 200, body: `
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p class="kp-lead">For a teacher whose school does not use mr-salih.org.</p>
<ul class="kp-list"><li>You choose how many pupils there are.</li><li>Each pupil gets a made-up name, such as Red Goose, and a PIN.</li><li>You print the list and write your pupils' names on the paper. You never type them.</li></ul>
<p class="kp-hint">Use your own email address. We check it before the account works.</p>
<form class="kp-form" method="post" action="/signup">${hidden(app, returnTo)}
${agreeBox()}
<button class="kp-btn kp-primary" type="submit" name="kind" value="class_teacher">Create my teacher account</button></form>
<p class="kp-hint"><a class="kp-textlink" href="/account/classes${esc(qs(app, returnTo))}">I already have an account</a></p>` }, res);
}
signup.get("/class", async (req, res) => classTeacherPage(res, await ctx(req)));
signup.get("/parent", async (req, res) => parentPage(res, await ctx(req)));
signup.get("/school", async (req, res) => schoolPage(res, { app: (await ctx(req)).app }));
signup.post("/school", async (req, res) => {
  const b = req.body ?? {};
  const { app } = await ctx(req);
  const { form, error } = checkSchoolForm(b);
  if (error) return schoolPage(res, { app, error, form });
  const legalVersions = parseAgree(b.agree);
  if (!legalVersions) return schoolPage(res, { app, error: "Tick the box to agree to the Terms and Conditions and the Privacy Statement.", form });
  return startKeycloak(res, { kind: "school", app, via: b.account === "existing" ? "signin" : null, legalVersions, ip: req.ip, schoolForm: form });
});

signup.post("/", async (req, res) => {
  const c = await ctx(req);
  const b = req.body ?? {};
  const kind = b.kind;
  if ((kind === "parent" || kind === "parent_existing") && (!parentsWelcome() || onlyByEmail())) return res.redirect(303, "/signup/parent");
  // The app they came from: refused on the pages above, and again when the form is sent.
  const flows = { parent: PARENT_FLOWS, parent_existing: PARENT_FLOWS, class_teacher: "teacherNoSchool", teacher: "school", existing: "school" }[kind];
  const refused = flows ? await appRefuses(pool, flows, c.app?.code) : null;
  if (refused) return signupRefused(res, refused, c);
  if (kind === "parent" || kind === "parent_existing") {
    const versions = parseAgree(b.agree);
    if (!versions) return parentPage(res, { ...c, error: "Tick the box to agree to the Terms and Conditions and the Privacy Statement." });
    return startKeycloak(res, { kind: "parent", ...c, via: kind === "parent_existing" ? "signin" : null, legalVersions: versions, ip: req.ip });
  }
  if (kind === "class_teacher") {
    if (!installation().teacherNoSchool) return res.redirect(303, "/signup/class");
    const versions = parseAgree(b.agree);
    if (!versions) return classTeacherPage(res, { ...c, error: "Tick the box to agree to the Terms and Conditions and the Privacy Statement." });
    return startKeycloak(res, { kind, ...c, via: null, legalVersions: versions, ip: req.ip });
  }
  const legalVersions = parseAgree(b.agree);
  // Only a school invitation makes a new account. School staff tick the
  // Terms box on the invitation page, for a new or an existing account.
  if ((kind === "teacher" || kind === "existing") && c.invite) {
    if (!installation().school) return res.redirect(303, `/signup/invite/${encodeURIComponent(c.invite.token)}`);
    if (!legalVersions) return res.redirect(303, `/signup/invite/${encodeURIComponent(c.invite.token)}?agree=missing`);
    if (kind === "existing") return startKeycloak(res, { kind, ...c, invitation: c.invite.invitation, legalVersions, ip: req.ip });
    return startKeycloak(res, { kind, country: c.invite.invitation.school_country ?? installation().dataRegion, ...c, invitation: c.invite.invitation, legalVersions, ip: req.ip });
  }
  return startPage(res, c);
});

signup.get("/callback", async (req, res) => {
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const session = /^[0-9a-f-]{36}$/.test(state)
    ? (await pool.query(`select * from signup_session where id = $1`, [state])).rows[0] : null;
  const app = session?.app_code ? await cameFrom(pool, session.app_code) : null;
  const startAgain = { href: `/signup${qs(app, session?.return_to)}`, label: "Start again" };
  if (!session || session.completed_at || new Date(session.expires_at) < new Date() || cookieOf(req, COOKIE) !== session.id) {
    return messagePage(res, { app, status: 400, title: "That link has expired", text: "Sign-up links only work once, in the browser that started them.", link: startAgain });
  }
  if (req.query.error) {
    return messagePage(res, { app, title: "Sign-up stopped", text: "Nothing was set up. You can start again whenever you like.", link: startAgain });
  }
  const clientId = session.kind === "web_mfa" ? kc.exportClientId : kc.signupClientId;
  const tokens = await exchangeCode(String(req.query.code ?? ""), session.pkce_verifier, clientId);
  const { payload } = await jwtVerify(tokens.id_token, kcJwks, { issuer: kcIssuer, audience: clientId });
  if (payload.nonce !== session.nonce) throw fail(400, "bad_nonce", "Sign-up check failed");
  await checkLogin(payload.sub, `sign-in callback (${session.kind})`, req.ip);
  await pool.query(`update signup_session set completed_at = now() where id = $1`, [session.id]);
  res.clearCookie(COOKIE, { path: "/signup" });

  // Signing in to UMS's own pages (/account, /school/...): no sign-up here.
  // web_mfa: the same, through ums-export (password + authenticator app code).
  if (session.kind === "web" || session.kind === "web_mfa") {
    const acc = (await pool.query(`select id, status, is_platform_admin, self_signed_up_at from account where keycloak_sub = $1`, [payload.sub])).rows[0];
    if (!acc || acc.status !== "active") return messagePage(res, { status: 403, title: "No account here",
      text: "That sign-in has no mr-salih.org account, or it can't be used right now. Parents: make a parent account first.", link: { href: "/signup/parent", label: "Make a parent account" } });
    if (payload.email_verified === true && await emailWasChecked(pool, acc)) await pool.query(`update account set email_verified_at = now() where id = $1 and email is not null and email_verified_at is null`, [acc.id]);
    // A sign-in that used an authenticator app code counts for export links
    // too: through ums-export (web_mfa), or the everyday sign-in's two-step code.
    const twoStep = usedTwoStep(payload);
    const mfa = session.kind === "web_mfa" || twoStep;
    await createWebSession(pool, res, { accountId: acc.id, ip: req.ip, kcSid: payload.sid ?? null, twoStep, mfa });
    // Logged with the address, so a sign-in from a new one is flagged (src/alerts.js).
    await audit(pool, { actorAccount: acc.id, capacity: "self", via: "ums", action: "account.sign_in", targetType: "account", targetId: acc.id,
      ip: req.ip ?? null, after: { second_factor: mfa } });
    const adminSchoolIds = (await pool.query(
      `select distinct s.id from person p join membership m on m.person_id = p.id and m.status = 'active' and m.role = 'school_admin'
         join school s on s.id = m.school_id and not s.is_personal and s.status = 'active'
        where p.account_id = $1 and p.status = 'active'`, [acc.id])).rows.map((r) => r.id);
    const hasNotices = (await pool.query(`select 1 from account_notice where account_id = $1 and seen_at is null limit 1`, [acc.id])).rowCount > 0;
    const termsDue = await homeTermsDue(pool, acc.id);
    return res.redirect(303, landingAfterSignIn(session.next_path, { isPlatformAdmin: acc.is_platform_admin === true, adminSchoolIds, hasNotices, termsDue }));
  }

  // "I already have a parent account" in the sign-up wizard: on to the child's steps.
  if (session.kind === "parent" && session.next_path === "wizard") return continueParentWizard(req, res, { session, payload, app });

  let result;
  try {
    result = await tx((db) => completeSignup(db, { session, user: payload }));
  } catch (e) {
    if (e.code === "email_in_use") return messagePage(res, { app, status: 409, title: "You already have an account",
      text: "That email already has an mr-salih.org account. Sign in with it instead.", link: { href: `/signup/existing${qs(app, session.return_to)}`, label: "Sign in" } });
    // Switched off while they were at Keycloak.
    if (/_flow_off$/.test(e.code)) {
      const text = await dropNewLogin(payload.sub, session.created_at) ? "No account was made." : "Nothing was changed.";
      return signedInProblem(req, res, payload, { status: 403, title: e.refused?.text ?? "Switched off for now", text: e.refused ? text : `${e.message} ${text}` });
    }
    if (e.code === "invitation_required") return startPage(res, { app, returnTo: session.return_to });
    if (e.code === "no_such_class" || e.code === "staff_cannot_join" || e.code === "separate_account_needed" || e.code === "school_agreement_required" || e.code === "school_read_only") return signedInProblem(req, res, payload, { app, status: 409, title: "Couldn't join the class", text: e.message });
    if (e.code === "invitation_email_mismatch") return signedInProblem(req, res, payload, { app, status: 403, title: "Different email",
      text: "This invitation is for another email address. Sign up or sign in with the address the invitation was sent to." });
    if (e.code === "invitation_gone") return messagePage(res, { app, status: 410, title: "Invitation can't be used",
      text: "This invitation has expired, was withdrawn or was already used. Ask the school for a new one." });
    if (e.code === "email_not_verified") return messagePage(res, { app, status: 403, title: "Check your email first",
      text: "We sent you an email with a link. Open it to confirm your address, then start again." , link: startAgain });
    if (e.code === "school_email_required" || e.code === "adult_account_required" || (session.kind === "school" && e.status === 400)) return signedInProblem(req, res, payload, { app, status: 400, title: "Couldn't sign up the school", text: e.message });
    if (e.code === "account_not_active") return messagePage(res, { app, status: 403, title: "Account not active",
      text: "This account can't be used right now. Ask your teacher or school, or contact mr-salih.org." });
    throw e;
  }

  if (result.parent || result.school || result.classTeacher) {
    // On to UMS's own pages, signed in: the parent's account, the new school's set-up, or the teacher's classes.
    const acc = (await pool.query(`select id from account where id = $1 and status = 'active'`, [result.account_id])).rows[0];
    if (acc) await createWebSession(pool, res, { accountId: acc.id, ip: req.ip, kcSid: payload.sid ?? null });
    if (result.classTeacher) return res.redirect(303, `/account/classes${qs(app, session.return_to)}`);
    return res.redirect(303, result.school ? `/school/${result.school.school.id}?done=school_signed_up` : "/account?done=parent");
  }
  if (result.status === "no_account") return messagePage(res, { app, status: 404, title: "No account yet",
    text: "That sign-in isn't set up for the apps. Go back to the class link and make a pupil account instead." });
  if (result.classJoin) {
    // Stay signed in on UMS's pages too, so the next class link offers "Join as ..." and Sign out works.
    const acc = (await pool.query(`select id from account where keycloak_sub = $1 and status = 'active'`, [payload.sub])).rows[0];
    if (acc && payload.sid) await createWebSession(pool, res, { accountId: acc.id, ip: req.ip, kcSid: payload.sid });
    return classJoinedPage(res, { app, returnTo: session.return_to, joined: result.classJoin });
  }
  if (result.status === "not_in_school") return startPage(res, { app, returnTo: session.return_to, via: "signin",
    note: "You're signed in, but your account isn't part of a school." });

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

// A child whose parent set up their home account has no email of their own, so
// Keycloak can't send them a link. This page (from "Forgot your password?")
// emails the parent instead. It never says whether the username exists.
// Also while Pupil + Parent is off, for the children who already have an account.
const homeChildrenHere = async () => installation().parentHomeAccounts
  || (await pool.query(`select 1 from account where home_parent_account_id is not null and status = 'active' limit 1`)).rowCount > 0;
signup.get("/child-password", async (_req, res) => {
  if (!(await homeChildrenHere())) return messagePage(res, { status: 404, title: "Not here", text: "Accounts here come from your school. Ask your teacher for a new password." });
  page({ title: "Ask your parent for a new password", body: `
<p class="kp-lead">Did a parent or carer make your account? Type your username. We will email them, and they can choose a new password for you.</p>
<form class="kp-form" method="post" action="/signup/child-password">
<div class="kp-field"><label class="kp-label" for="login">Your username</label><input class="kp-input" id="login" name="login" required maxlength="30" autocapitalize="none" spellcheck="false" autocomplete="username"></div>
<button class="kp-btn kp-primary" type="submit">Email my parent</button></form>` }, res);
});
signup.post("/child-password", async (req, res) => {
  if (!(await homeChildrenHere())) return res.redirect(303, "/signup/child-password");
  if (!tooMany(`child-password ${req.ip}`, 30)) {
    // Not awaited, so the answer takes the same time whether or not the username exists.
    tx((db) => askParentForPassword(db, { username: req.body?.login, ip: req.ip })).catch((e) => console.error("[signup] child password:", why(e)));
  }
  messagePage(res, { title: "Ask your parent to check their email", text: "If a parent or carer made that account, we have sent them an email. It tells them how to choose a new password for you." });
});

// --- pupils: join a class by link or code, making an account there ---------------
//
// Leroy, Dec 4: pupils use the apps without an account until a teacher asks
// them to join a class. The class link (/join/<code>) or the code opens this
// page. The pupil picks a username (unique across UMS) or their school ID, and a
// password. They are never asked for an email address, and can't use one as the
// username (GDPR rule 2; Dec 23 2026). UMS makes the Keycloak user, the account, a
// person in the class's group and the place in the class.

export const USERNAME = /^[a-z0-9_-]{3,30}$/;            // no dots: PIN logins are <school>.<code>
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const normaliseLogin = (s) => String(s ?? "").trim().toLowerCase();

/** Is this username or email free everywhere (UMS and Keycloak)? */
export async function loginFree(db, login, kc = keycloak) {
  const taken = (await db.query(`select 1 from account where lower(email::text) = $1 or lower(username::text) = $1`, [login])).rowCount;
  if (taken) return false;
  if (await kc.findUserByUsername(login)) return false;
  if (login.includes("@") && await kc.findUserByEmail(login)) return false;
  return true;
}

// A school ID (Leroy, Dec 5 2026: verified schools' pupils can use their school
// ID instead of an email). Same rule as PIN pupils' ids.
export const SCHOOL_ID = /^[a-z0-9-]{2,20}$/;
/** The login a school ID becomes: <school code>.<id>, like PIN pupils. */
export const schoolIdLogin = (schoolCode, id) => `${String(schoolCode).toLowerCase()}.${normaliseLogin(id)}`;

/**
 * The problem with a new pupil's form, or null. `askNames` (the school asks
 * for names) makes first and last name required; without it they are not
 * asked at all (GDPR rule 2). A pupil's login is never an email address; only
 * `allowEmail` (staff made by the site admin) lets it be one.
 */
export function checkPupilForm({ login, password, password2, given, family, schoolId = null, askNames = true, allowEmail = false }) {
  if (askNames && !given?.trim()) return "Type your first name.";
  if (askNames && !family?.trim()) return "Type your last name.";
  if (schoolId == null && !allowEmail && login.includes("@")) return "Pick a username, not an email address. Usernames are 3 to 30 letters, numbers, - or _.";
  if (schoolId != null) {
    if (!SCHOOL_ID.test(schoolId)) return "A school ID is 2 to 20 letters, numbers or - (no spaces).";
  } else if (login.includes("@") ? !EMAIL.test(login) || login.length > 254 : !USERNAME.test(login)) {
    return login.includes("@") ? "That email address doesn't look right." : "Usernames are 3 to 30 letters, numbers, - or _ (no spaces).";
  }
  if (String(password ?? "").length < 8) return "Your password needs at least 8 characters.";
  if (password !== password2) return "The two passwords are different.";
  const pw = password.toLowerCase();
  if (pw === login || pw === login.split("@")[0] || (schoolId && pw === schoolId)) return "Your password can't be your username.";
  return null;
}

/** The active class a join code opens, with its school, or null. */
export async function classForCode(db, code) {
  const c = String(code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(c)) return null;
  return (await db.query(
    `select c.*, s.name as school_name, s.short_code as school_code, s.join_ask_names, s.country_code as school_country
       from class c join school s on s.id = c.school_id
      where c.join_code = $1 and c.status = 'active' and c.join_policy <> 'closed' and s.status = 'active'
        and ${schoolOpen("s")} and not s.is_personal`, [c])).rows[0] ?? null;
}

/**
 * Makes a pupil's account from the join page and puts them in the class.
 * The Keycloak user is made first; if anything after fails, it is removed.
 */
export async function createJoiningPupil({ code, login, password, given, family, appCode = null, schoolId = null, kc = keycloak }) {
  await requireAppFlow(pool, "teacher", appCode ?? "ums");
  const cls = await classForCode(pool, code);
  if (!cls) throw fail(404, "no_such_class", "No class has that code. Check it with your teacher.");
  // GDPR rule 2: names only when the school asks for them, and never an email address.
  if (!cls.join_ask_names) { given = null; family = null; }
  if (!schoolId && String(login).includes("@")) throw fail(400, "email_not_offered", "Pick a username, not an email address.");
  if (schoolId) {
    login = schoolIdLogin(cls.school_code, schoolId);
    const taken = (await pool.query(`select 1 from membership where school_id = $1 and pupil_code = $2`, [cls.school_id, normaliseLogin(schoolId)])).rowCount;
    if (taken) throw fail(409, "login_taken", "That school ID already has an account. Sign in with it, or check the ID with your teacher.");
  }
  if (!(await loginFree(pool, login, kc))) throw fail(409, "login_taken", "That username is already used. Pick another, or sign in if it's yours.");
  const kcId = await kc.createUser({ username: login, firstName: given ?? undefined, lastName: family ?? undefined, password: { value: password } });
  try {
    return await tx(async (db) => {
      const account = (await db.query(
        `insert into account (keycloak_sub, username, display_name, country_code) values ($1,$2,$3,$4) returning *`,
        [kcId, login, [given, family].filter(Boolean).join(" ") || null, cls.school_country ?? installation().dataRegion])).rows[0];
      await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4)`,
        [account.id, cls.group_id, given, family]);
      if (appCode) await grantAppAccess(db, account.id, appCode, "signup");
      const joined = await joinClass(db, { account, joinCode: cls.join_code, via: appCode ?? "ums", isNew: true });
      if (schoolId) {
        await db.query(`update membership set pupil_code = $3 where person_id = $1 and school_id = $2 and role = 'pupil' and status in ('pending','active')`,
          [joined.person_id, cls.school_id, normaliseLogin(schoolId)]);
      }
      await audit(db, { actorAccount: account.id, capacity: "self", via: appCode ?? "ums", groupId: cls.group_id,
        action: "signup.pupil_join", targetType: "account", targetId: account.id, after: { class: cls.id, login: schoolId ? "school_id" : "username", names: Boolean(given) } });
      return { account_id: account.id, login, ...joined };
    });
  } catch (e) {
    await kc.deleteUser(kcId).catch(() => {});
    throw e;
  }
}

// Unsigned-in account creation: at most this many per IP address per hour.
const tries = new Map();
// Generous, since a whole school can share one address.
export function tooMany(ip, limit = 200) {
  const now = Date.now(), hour = 3600_000;
  const list = (tries.get(ip) ?? []).filter((t) => now - t < hour);
  list.push(now);
  tries.set(ip, list);
  if (tries.size > 10_000) tries.clear();
  return list.length > limit;
}

/** "Sara A." from an account's display name, for "Join as Sara A.". */
export function shortName(displayName) {
  const [given, ...rest] = String(displayName ?? "").trim().split(/\s+/);
  const family = rest.join(" ");
  return given ? `${given}${family ? ` ${family[0].toUpperCase()}.` : ""}` : "your account";
}

function joinPage(res, { cls, app, returnTo, error, form = {}, me = null }) {
  const where = cls.school_name ? ` at ${cls.school_name}` : "";
  // Signed in already (Leroy, Dec 6 2026): join with that account first, so
  // a pupil in one class doesn't make a second account for the next.
  const newLead = `<p class="kp-lead">You're joining <strong>${esc(cls.name)}</strong>${esc(where)}.</p>`;
  const signedInBox = me && !me.mayJoin ? `${newLead}
<p class="kp-info">You're signed in as ${esc(shortName(me.account.display_name))}. That account can't join a class at this school. If you are a pupil, make a separate account for school here. Your other account stays as it is.</p>
<h2 class="kp-h2">Make your school account</h2>` : me ? `<div class="kp-joinme">
<p class="kp-lead">You're joining <strong>${esc(cls.name)}</strong>${esc(where)}.</p>
<form class="kp-form" method="post" action="/signup/join/${esc(cls.join_code)}/me">${hidden(app, returnTo)}<input type="hidden" name="csrf" value="${esc(me.csrf)}">
<button class="kp-btn kp-primary" type="submit">Join as ${esc(shortName(me.account.display_name))}</button></form>
<p class="kp-hint">Not you? <a class="kp-textlink" href="/account/sign-out">Sign out</a>, then open the class link again.</p></div>
<h2 class="kp-h2">Or make a new account</h2>` : `${newLead}
<p class="kp-info"><strong>Already in another class at this school?</strong> Use the account you have: <a class="kp-textlink" href="/signup/existing${qs(app, returnTo, { join: cls.join_code })}">Sign in and join</a></p>
<h2 class="kp-h2">New here? Make your account</h2>`;
  page({ title: "Join your class", app, status: error ? 400 : 200, body: `
${signedInBox}
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<form class="kp-form" method="post" action="/signup/join/${esc(cls.join_code)}">${hidden(app, returnTo)}
${cls.join_ask_names ? `<div class="kp-field"><label class="kp-label" for="given">First name</label><input class="kp-input" id="given" name="given_name" required maxlength="60" autocomplete="given-name" value="${esc(form.given_name)}"></div>
<div class="kp-field"><label class="kp-label" for="family">Last name</label><input class="kp-input" id="family" name="family_name" required maxlength="60" autocomplete="family-name" value="${esc(form.family_name)}"></div>` : ""}
<fieldset class="kp-field"><legend class="kp-label">Sign in with</legend>
<label class="kp-check"><input type="radio" name="login_type" value="username"${form.login_type !== "school_id" ? " checked" : ""}><span>A username</span></label>
<label class="kp-check"><input type="radio" name="login_type" value="school_id"${form.login_type === "school_id" ? " checked" : ""}><span>My school ID</span></label></fieldset>
<div class="kp-field"><label class="kp-label" for="login">Username or school ID</label><input class="kp-input" id="login" name="login" required maxlength="30" autocapitalize="none" spellcheck="false" autocomplete="username" value="${esc(form.login)}">
<span class="kp-hint">Nobody else can have the same one. With a school ID you sign in as ${esc(cls.school_code)}.<em>your ID</em>.</span></div>
<div class="kp-field"><label class="kp-label" for="pw">Password</label><input class="kp-input" id="pw" name="password" type="password" required minlength="8" autocomplete="new-password"></div>
<div class="kp-field"><label class="kp-label" for="pw2">Type it again</label><input class="kp-input" id="pw2" name="password2" type="password" required minlength="8" autocomplete="new-password"></div>
<p class="kp-hint">Your teacher agreed to our <a href="/legal/terms" target="_blank" rel="noopener">Terms</a> for this class. <a href="/legal/pupils" target="_blank" rel="noopener">How we look after your data</a> tells you what we keep about you, in simple words.</p>
<button class="kp-btn ${me?.mayJoin ? "kp-secondary" : "kp-primary"}" type="submit">Create account and join</button></form>
${me ? "" : `<p class="kp-info">Already have a school account? <a class="kp-textlink" href="/signup/existing${qs(app, returnTo, { join: cls.join_code })}">Sign in and join</a></p>`}` }, res);
}

/** Who is signed in on this browser, and whether that account may join this class; or null. */
async function joiner(req, cls) {
  const me = await readWebSession(pool, req);
  return me && { ...me, mayJoin: await mayJoinAsPupil(pool, me.account.id, cls.group_id) };
}

/** Why a class's school can't take pupils now (no data agreement, or read-only), or null. */
async function notTakingPupils(cls) {
  try {
    await requirePupilData(pool, cls.group_id);
    return null;
  } catch (e) {
    if (e.code === "school_agreement_required") return "Your school is still setting up its account. Ask your teacher when the class opens.";
    if (e.code === "school_read_only") return "This school no longer uses mr-salih.org accounts, so you can't join its classes.";
    throw e;
  }
}

function classJoinedPage(res, { app, returnTo, joined, login }) {
  const waiting = joined.status !== "active";
  const text = (waiting ? `You've asked to join ${joined.class_name}. Your teacher needs to let you in.` : `You're in ${joined.class_name}.`)
    + (login ? ` Sign in with ${login} and your password.` : "");
  messagePage(res, { app, title: waiting ? "Almost there" : "You're in", text, pupilNotice: true,
    link: returnTo ? { href: returnTo, label: "Go to the app" } : null });
}

signup.get("/join", async (req, res) => {
  const cls = await classForCode(pool, req.query.code);
  if (!req.query.code) return page({ title: "Join your class", body: `
<form class="kp-form" method="get" action="/signup/join">${hidden((await ctx(req)).app, null)}<div class="kp-field"><label class="kp-label" for="code">Class code from your teacher</label>
<input class="kp-input kp-code" id="code" name="code" required maxlength="12" autocapitalize="characters" spellcheck="false"></div>
<button class="kp-btn kp-primary" type="submit">Continue</button></form>` }, res);
  if (!cls) return messagePage(res, { status: 404, title: "Class not found", text: "No class has that code. Check it with your teacher.", link: { href: `/signup/join${qs((await ctx(req)).app, null)}`, label: "Try again" } });
  res.redirect(303, `/signup/join/${cls.join_code}${qs((await ctx(req)).app, null)}`);
});

signup.get("/join/:code", async (req, res) => {
  const c = await ctx(req);
  const cls = await classForCode(pool, req.params.code);
  if (!cls) return messagePage(res, { app: c.app, status: 404, title: "Class not found", text: "This class link doesn't work any more. Ask your teacher for a new one." });
  const closed = await notTakingPupils(cls);
  if (closed) return messagePage(res, { app: c.app, status: 403, title: "Not open yet", text: closed });
  joinPage(res, { cls, ...c, me: await joiner(req, cls) });
});

/** Join with the account already signed in on this browser (UMS's own sign-in). */
signup.post("/join/:code/me", async (req, res) => {
  const c = await ctx(req);
  const me = await readWebSession(pool, req);
  if (!me) return res.redirect(303, `/signup/existing${qs(c.app, c.returnTo, { join: String(req.params.code).toUpperCase() })}`);
  if (req.body?.csrf !== me.csrf) return messagePage(res, { app: c.app, status: 403, title: "Try again", text: "This page is out of date. Open the class link again." });
  const cls = await classForCode(pool, req.params.code);
  if (!cls) return messagePage(res, { app: c.app, status: 404, title: "Class not found", text: "This class link doesn't work any more. Ask your teacher for a new one." });
  const closed = await notTakingPupils(cls);
  if (closed) return messagePage(res, { app: c.app, status: 403, title: "Not open yet", text: closed });
  try {
    const joined = await tx((db) => joinClass(db, { account: me.account, joinCode: cls.join_code, via: c.app?.code ?? "ums" }));
    classJoinedPage(res, { app: c.app, returnTo: c.returnTo ?? c.app?.return_urls?.[0] ?? null, joined });
  } catch (e) {
    if (e.refused) return signupRefused(res, e.refused, { ...c, text: "You have not joined the class." });
    if (["no_such_class", "teacher_flow_off", "staff_cannot_join", "separate_account_needed", "school_agreement_required", "school_read_only"].includes(e.code)) {
      return messagePage(res, { app: c.app, status: 409, title: "Couldn't join the class", text: e.message, signOut: true });
    }
    throw e;
  }
});

signup.post("/join/:code", async (req, res) => {
  const c = await ctx(req);
  const cls = await classForCode(pool, req.params.code);
  if (!cls) return messagePage(res, { app: c.app, status: 404, title: "Class not found", text: "This class link doesn't work any more. Ask your teacher for a new one." });
  const closed = await notTakingPupils(cls);
  if (closed) return messagePage(res, { app: c.app, status: 403, title: "Not open yet", text: closed });
  const b = req.body ?? {};
  const form = { login: normaliseLogin(b.login), login_type: b.login_type === "school_id" ? "school_id" : "username",
    given_name: String(b.given_name ?? "").trim().slice(0, 60), family_name: String(b.family_name ?? "").trim().slice(0, 60) };
  const schoolId = form.login_type === "school_id" ? form.login : null;
  const problem = checkPupilForm({ login: form.login, password: b.password, password2: b.password2, given: form.given_name, family: form.family_name, schoolId,
    askNames: cls.join_ask_names });
  if (problem) return joinPage(res, { cls, ...c, me: await joiner(req, cls), error: problem, form });
  if (tooMany(req.ip)) return joinPage(res, { cls, ...c, me: await joiner(req, cls), error: "Too many new accounts from here just now. Try again in a while.", form });
  try {
    const joined = await createJoiningPupil({ code: cls.join_code, login: form.login, password: b.password,
      given: form.given_name, family: form.family_name, appCode: c.app?.code ?? null, schoolId });
    classJoinedPage(res, { app: c.app, returnTo: c.returnTo ?? c.app?.return_urls?.[0] ?? null, joined, login: joined.login });
  } catch (e) {
    if (e.refused) return signupRefused(res, e.refused, c);
    if (e.code === "login_taken" || e.code === "no_such_class" || e.code === "email_not_offered" || e.code === "password_refused") return joinPage(res, { cls, ...c, me: await joiner(req, cls), error: e.message, form });
    if (/keycloak create user .*: 400/.test(e.message)) return joinPage(res, { cls, ...c, me: await joiner(req, cls), error: "That password isn't allowed. Try a longer one.", form });
    throw e;
  }
});

/** Drops sign-up sessions older than a day (server.js runs this hourly). */
export async function sweepSignupSessions(db) {
  await db.query(`delete from signup_session where created_at < now() - interval '1 day'`);
}

