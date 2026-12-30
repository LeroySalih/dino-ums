// The sign-up wizard for home accounts (Leroy, Dec 27 2026;
// docs/design/21-sign-up-wizard.md): one small step on each screen.
//
//   /signup                      who is this account for?
//   /signup/pupil                Pupil: age, then username, email, password,
//   /signup/pupil/<step>         your data, check your email, done
//   /signup/parent               Pupil + Parent: about you, then check your email,
//   /signup/parent/<step>        your password, the child's username and password,
//                                check and agree, done
//   /signup/parent/signin        a parent who has an account: Keycloak's sign-in
//                                page, then straight to the child's steps
//   /signup/confirm/<token>      the link in the "check your email address" email
//   /account/welcome             after the first sign-in: back to the app, with
//                                a child's short notice first (src/web.js)
//
// Only where the installation has home accounts on (Pupil and
// Pupil + Parent, src/installation.js); with both off these pages pass the request on to
// src/signup.js, which stays schools only.
//
// What the person typed so far is in signup_wizard, encrypted with a key only
// their browser's cookie holds, for 2 hours at most. A password is dropped as
// soon as Keycloak has it. The age typed is never stored, not even here.
import express from "express";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { config } from "./config.js";
import { pool, tx } from "./db.js";
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { appFlows, appRefuses, installation, requireAppFlow } from "./installation.js";
import { DINO_CSS_V, SIGNUP_CSS_V, currentVersions, pageHeaders, parseAgree } from "./legal.js";
import { cameFrom, completeSignup, esc, hidden, loginFree, messagePage, normaliseLogin, qs, safeReturnTo, signupRefused, startKeycloak, tooMany } from "./signup.js";
import { createSelfSignedUpPupil, emailProblem, homeAccountsOn, oldEnough, passwordProblem, usernameProblem } from "./selfsignup.js";
import { PERMISSION, WHAT_WE_KEEP, checkChildForm, createHomeChild, verifiedParent } from "./homeaccounts.js";
import { markPupilNoticeSeen, pupilNoticeStatus } from "./pupilnotice.js";
import { send } from "./mailer.js";
import { codesStopped } from "./parentway.js";
import { endWebSession } from "./websession.js";
import { why } from "./why.js";

const COOKIE = "ums_wizard";    // the key to this sign-up, for this browser only
const NOT_YET = "ums_self_no";  // this browser answered under the age: no retry for a day (holds only "1")
const HOURS = 2;
/** Emails to confirm an address in one sign-up, and to one address in an hour. */
const MAX_EMAILS = 5;
const WIZARD_JS_V = createHash("sha256").update(readFileSync(new URL("../public/js/wizard.js", import.meta.url))).digest("hex").slice(0, 10);

const sha = (s) => createHash("sha256").update(s).digest("hex");
let kcClient = keycloak;
/** Tests only: a stand-in Keycloak (null puts the real one back). */
export const _setKeycloak = (k) => { kcClient = k ?? keycloak; };

// --- the sign-up in progress ------------------------------------------------------

const keyOf = (token) => Buffer.from(hkdfSync("sha256", token, "", "ums sign-up wizard", 32));

/** Encrypts what was typed, with a key made from the browser's cookie. */
export function seal(token, data) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(token), iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function unseal(token, buf) {
  const d = createDecipheriv("aes-256-gcm", keyOf(token), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
}

const secure = () => config.publicUrl.startsWith("https:");
function cookieOf(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

const dropRow = (idHash) => pool.query(`delete from signup_wizard where id_hash = $1`, [idHash]);

/** Starts a sign-up in this browser (an earlier one there goes). Returns it. */
async function begin(req, res, { flow, app = null, returnTo = null, data = {}, accountId = null, confirmed = false }) {
  const old = cookieOf(req, COOKIE);
  if (old) await dropRow(sha(old));
  const token = randomBytes(32).toString("base64url");
  await pool.query(
    `insert into signup_wizard (id_hash, flow, app_code, return_to, sealed, account_id, email_confirmed_at, expires_at)
     values ($1,$2,$3,$4,$5,$6, case when $7 then now() end, now() + make_interval(hours => $8))`,
    [sha(token), flow, app?.code ?? null, returnTo, seal(token, data), accountId, confirmed, HOURS]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: secure(), path: "/signup", maxAge: HOURS * 3600_000 });
  return { token, idHash: sha(token), flow, app, returnTo, data, accountId, confirmed };
}

/** This browser's sign-up in progress, or null. */
async function load(req, flow = null) {
  const token = cookieOf(req, COOKIE);
  if (!token || token.length > 100) return null;
  const r = (await pool.query(`select * from signup_wizard where id_hash = $1 and expires_at > now()`, [sha(token)])).rows[0];
  if (!r || (flow && r.flow !== flow)) return null;
  return { token, idHash: r.id_hash, flow: r.flow, app: await cameFrom(pool, r.app_code), returnTo: r.return_to,
    data: unseal(token, r.sealed), accountId: r.account_id, confirmed: Boolean(r.email_confirmed_at), emailsSent: r.emails_sent };
}

async function save(w, patch = {}) {
  w.data = { ...w.data, ...patch };
  await pool.query(`update signup_wizard set sealed = $2, account_id = $3 where id_hash = $1`, [w.idHash, seal(w.token, w.data), w.accountId]);
}

async function finish(res, w) {
  await dropRow(w.idHash);
  res.clearCookie(COOKIE, { path: "/signup" });
}

/** Drops sign-ups whose time is over (server.js runs this every 10 minutes). */
export async function sweepWizards(db) {
  await db.query(`delete from signup_wizard where expires_at < now()`);
}

/**
 * Runs make() once per sign-up at a time. A second click on the button waits
 * for the first to finish and then carries on to whatever step is next.
 */
async function once(w, make) {
  for (let i = 0; i < 100; i++) {
    const got = await pool.query(
      `update signup_wizard set busy_at = now() where id_hash = $1 and (busy_at is null or busy_at < now() - interval '30 seconds') returning id_hash`, [w.idHash]);
    if (got.rowCount) {
      try {
        const r = (await pool.query(`select sealed, account_id from signup_wizard where id_hash = $1`, [w.idHash])).rows[0];
        w.data = unseal(w.token, r.sealed);
        w.accountId = r.account_id;
        return await make();
      } finally {
        await pool.query(`update signup_wizard set busy_at = null where id_hash = $1`, [w.idHash]);
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

// --- the email that checks an address -----------------------------------------------

/** Emails a fresh link; the link sent before stops working. Returns the problem, or null. */
async function sendCheck(w, email, req) {
  if ((w.emailsSent ?? 0) >= MAX_EMAILS || tooMany(`wizard-mail ${sha(email)}`, MAX_EMAILS) || tooMany(`wizard-mail ip ${req.ip}`, 100)) {
    return "We have sent a few emails already. Look in your junk folder, or try again in an hour.";
  }
  const token = randomBytes(32).toString("base64url");
  await pool.query(`update signup_wizard set email_token_hash = $2, emails_sent = emails_sent + 1 where id_hash = $1`, [w.idHash, sha(token)]);
  try {
    const sent = await send({ to: email, subject: "Check your email address",
      text: `Someone is making an account on mr-salih.org with this email address.\n\n`
        + `If it is you, open this page and press the button to confirm this is your email address:\n${config.publicUrl}/signup/confirm/${token}\n\n`
        + `The link works for ${HOURS} hours.\n\nIf it is not you, ignore this email.\n` });
    if (sent !== false) return null;
  } catch (e) {
    console.error("[wizard] email:", why(e));
  }
  return "We couldn't send the email just now. Try \"Send it again\" in a minute.";
}

/** The sign-up an emailed link belongs to, or null. */
const byEmailToken = async (db, token) => (/^[\w-]{43}$/.test(String(token ?? "")) ? (await db.query(
  `select w.id_hash, w.flow, w.account_id, w.email_confirmed_at, a.keycloak_sub, a.email::text as email from signup_wizard w left join account a on a.id = w.account_id
    where w.email_token_hash = $1 and w.expires_at > now() for update of w`, [sha(token)])).rows[0] ?? null : null);

// --- the page -------------------------------------------------------------------------

const FLOWS = { pupil: "Pupil", parent: "Pupil + Parent" };
const LISTS = {
  pupil: [["who", "Who it is for"], ["age", "Your age"], ["username", "Username"], ["email", "Email"], ["password", "Password"], ["data", "Your data"], ["check", "Check your email"]],
  parent: [["who", "Who it is for"], ["about", "About you"], ["check", "Check your email"], ["password", "Your password"], ["child", "Child's username"], ["child-password", "Child's password"], ["agree", "Check and agree"]],
  existing: [["who", "Who it is for"], ["signin", "Sign in"], ["child", "Child's username"], ["child-password", "Child's password"], ["agree", "Check and agree"]],
};
const svg = (d, cls = "wz-icon") => `<svg class="${cls}" aria-hidden="true" focusable="false" width="40" height="40" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON = {
  one: '<circle cx="22" cy="14" r="7"/><path d="M8 38c0-9 6-14 14-14s14 5 14 14"/>',
  linked: '<circle cx="17" cy="13" r="6.5"/><path d="M4 37c0-9 5-13 13-13 2 0 4 .3 5.5 1"/><path d="M31 27l2-2a4.6 4.6 0 0 1 6.5 6.5l-3 3"/><path d="M34 36l-2 2a4.6 4.6 0 0 1-6.5-6.5l3-3"/><path d="M30.5 34l4-4"/>',
  two: '<circle cx="16" cy="13" r="6.5"/><path d="M4 37c0-9 5-13 12-13 3 0 5.5 1 7.5 2.5"/><circle cx="32" cy="22" r="4.5"/><path d="M23 38c0-6 3.5-9 9-9s9 3 9 9"/>',
  class: '<circle cx="22" cy="11" r="5.5"/><path d="M12 27c0-6 4-9 10-9s10 3 10 9"/><circle cx="9" cy="29" r="3.5"/><circle cx="22" cy="32" r="3.5"/><circle cx="35" cy="29" r="3.5"/><path d="M3 40c0-4 2.5-6 6-6M16 42c0-3.5 2.5-5 6-5s6 1.5 6 5M35 34c3.5 0 6 2 6 6"/>',
  school: '<path d="M5 38h34M8 38V21h28v17M8 21l14-10 14 10M22 11V4h7v4h-7M19 38v-8h6v8M13 27h2M29 27h2"/>',
};
const BIG_TICK = `<svg class="wz-tick" aria-hidden="true" focusable="false" width="52" height="52" viewBox="0 0 52 52"><circle cx="26" cy="26" r="26" fill="currentColor"/><path d="M15 27l8 8 15-17" fill="none" stroke="#ffffff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/**
 * One wizard screen. step: its place in the list ("done" = finished, null = no
 * list, as on a child's welcome); back: where Back goes; poll: carry on by
 * itself once the emailed link is opened; formTo: see pageHeaders.
 */
export function wizardPage(req, res, { flow = null, list = flow, step, title, body, back = null, app = null, status = 200, error = null, poll = false, heading = null, stepText = null, below = null, formTo = null }) {
  const steps = LISTS[list] ?? LISTS.pupil;
  const done = step === "done";
  const at = done ? steps.length : steps.findIndex(([k]) => k === step);
  const shown = step == null ? [] : step === "who" ? steps.slice(0, 1) : steps;
  const text = stepText ?? (step == null ? "" : done ? "Finished" : step === "who" ? "Step 1" : `Step ${at + 1} of ${steps.length}`);
  const pct = done || step == null ? 100 : Math.round(((at + 0.5) / steps.length) * 20) * 5;
  const rail = heading ?? (done ? "All done" : flow === "parent" ? "You, then your child" : "Make your account");
  const slide = req.query.back !== undefined ? "wz-bck" : "wz-fwd";
  pageHeaders(res, { status, noStore: true, formTo }).send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${error ? "Problem: " : ""}${esc(title)}${text ? ` · ${esc(text)}` : ""} · mr-salih.org</title>
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css?v=${DINO_CSS_V}">
<link rel="stylesheet" href="/signup/assets/css/signup.css?v=${SIGNUP_CSS_V}">
<script src="/signup/assets/js/wizard.js?v=${WIZARD_JS_V}" defer></script>${poll ? `
<noscript><meta http-equiv="refresh" content="10"></noscript>` : ""}</head>
<body class="dino-body wz"><div class="dino-page">
<header class="dino-bar"><div class="wz-top"><a class="dino-brand" href="/" aria-label="Dino: home"><img src="/signup/assets/img/dino-mark.png" alt="" width="44" height="35"><span class="dino-word">Dino</span></a></div></header>
<div class="wz-grid">
<nav class="wz-rail" aria-label="Steps"><p class="wz-railtitle">${esc(rail)}</p>
${shown.length ? `<ol>${shown.map(([, t], i) => `<li${i < at ? ` class="wz-did"` : i === at ? ` class="wz-now" aria-current="step"` : ""}><span class="wz-num" aria-hidden="true">${i < at ? "\u2713" : i + 1}</span><span>${esc(t)}</span></li>`).join("")}</ol>` : ""}
${step === "who" ? `<p class="kp-hint">The next steps depend on your answer.</p>` : ""}
<img class="wz-dino" src="/signup/assets/img/dino-mark.png" alt="" width="112" height="90"></nav>
<main class="wz-main">
<div class="wz-bar wz-p${pct}"><img src="/signup/assets/img/dino-mark.png" alt="" width="34" height="27"><div class="wz-track" role="progressbar" aria-label="How far you are" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div></div></div></div>
<div class="wz-card">
${back || text ? `<div class="wz-cardtop">${back ? `<a class="wz-back" href="${esc(back)}"><svg aria-hidden="true" focusable="false" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 3L5 9l6 6"/></svg>Back</a>` : ""}<p class="wz-step">${esc(text)}</p></div>` : ""}
${flow && step !== "who" ? `<p class="wz-flow">${esc(FLOWS[flow])}</p>` : ""}
<div class="wz-body ${slide}"${poll ? ` data-wizard-poll="/signup/wizard-status"` : ""}>
${done ? `<div class="wz-ready">${BIG_TICK}<h1 class="wz-title">${esc(title)}</h1></div>` : `<h1 class="wz-title">${esc(title)}</h1>`}
${error ? `<p class="kp-alert kp-alert-error" id="wz-error" role="alert">${esc(error)}</p>` : ""}
${body}</div></div>
${below ?? (app ? `<p class="wz-under">Creating an account for ${esc(app.name)}</p>` : "")}
<p class="wz-under wz-links"><a href="/legal/pupils" target="_blank" rel="noopener">How we look after your data</a><a href="/concern" target="_blank" rel="noopener">Report a concern</a></p>
</main></div></div></body></html>`);
}

const lead = (t) => `<p class="kp-lead">${t}</p>`;
const facts = (...x) => `<ul class="wz-facts">${x.map((t) => `<li>${t}</li>`).join("")}</ul>`;
const form = (action, ...x) => `<form class="kp-form" method="post" action="${esc(action)}" novalidate>${x.join("\n")}</form>`;
const next = (t = "Next") => `<button class="kp-btn kp-primary" type="submit">${esc(t)}</button>`;
function field({ id, label, type = "text", value = "", hint = "", auto = "off", error = null, max = 254, mode = "" }) {
  const by = [hint && `${id}-h`, error && "wz-error"].filter(Boolean).join(" ");
  return `<div class="kp-field"><label class="kp-label" for="${id}">${esc(label)}</label>
<input class="kp-input" id="${id}" name="${id}" type="${type}" value="${esc(value)}" required maxlength="${max}" autocomplete="${auto}" autocapitalize="none" spellcheck="false"${mode ? ` inputmode="${mode}"` : ""}${by ? ` aria-describedby="${by}"` : ""}${error ? ` aria-invalid="true"` : ""}>
${hint ? `<span class="kp-hint" id="${id}-h">${esc(hint)}</span>` : ""}</div>`;
}
const passwordField = (label, hint, error) => `${field({ id: "password", label, type: "password", hint, auto: "new-password", error, max: 128 })}
<label class="kp-check wz-show" hidden><input class="kp-checkbox" type="checkbox" data-show-password="password"><span>Show password</span></label>`;
const versionsValue = () => { const v = currentVersions(); return `terms:${v.terms};privacy:${v.privacy}`; };
const tick = (name, value, html, checked = false, hint = "") => `<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="${name}" value="${esc(value)}"${checked ? " checked" : ""}${hint ? ` aria-describedby="${name}-h"` : ""}><span>${html}</span></label>${hint ? `
<p class="kp-hint" id="${name}-h">${esc(hint)}</p>` : ""}`;
const doc = (href, t) => `<a href="${href}" target="_blank" rel="noopener">${esc(t)}</a>`;
const termsTick = (checked) => tick("agree", versionsValue(), `I agree to the ${doc("/legal/terms", "Terms and Conditions")} and I have read the ${doc("/legal/privacy", "Privacy Statement")}.`, checked);
const TERMS_MISSING = "Tick the box to agree to the Terms and Conditions and the Privacy Statement.";
const AGE_7_MISSING = "Tick the box if your child is 7 years old or over. Younger children can't have a home account.";
const TOO_MANY = "Too many new accounts from here just now. Try again in a while.";

// --- which step is open ------------------------------------------------------------------

/** The first step still to do. */
function openStep(w) {
  const d = w.data;
  if (w.flow === "pupil") {
    if (w.accountId) return w.confirmed ? "done" : "check";
    return !d.login ? "username" : !d.email ? "email" : !d.password ? "password" : "data";
  }
  if (!w.confirmed) return "check";
  if (!w.accountId) return "password";
  return d.made ? "done" : !d.login ? "child" : !d.password ? "child-password" : "agree";
}

/** May this step be opened now? The open one, or an earlier one whose answer can still change. */
function mayOpen(w, step) {
  const open = openStep(w);
  if (step === open) return true;
  const order = { pupil: ["username", "email", "password", "data"], parent: ["child", "child-password", "agree"] }[w.flow];
  if (order.includes(open)) return order.includes(step) && order.indexOf(step) < order.indexOf(open);
  // "That address is wrong": a pupil can change it until it is confirmed.
  return w.flow === "pupil" && open === "check" && step === "email";
}

// --- routes ----------------------------------------------------------------------------------

export const wizard = express.Router();
wizard.use(express.urlencoded({ extended: false, limit: "8kb" }));

// Switched off for all apps: the wizard's pages aren't there. Off only in the app they
// came from: refused, on every page until the account is made (refusedHere, stopped).
const pupilsOn = (_req, _res, go) => go(installation().selfSignup ? undefined : "route");
const parentsOn = (_req, _res, go) => go(installation().parentHomeAccounts ? undefined : "route");

const KEY = { pupil: "selfSignup", parent: "parentHomeAccounts" };

/** The app they came from, and which flows it takes. */
async function from(req) {
  const src = req.method === "POST" ? { ...req.query, ...req.body } : req.query;
  const app = await cameFrom(pool, src.app);
  return { app, flows: app ? await appFlows(pool, app.code) : null, returnTo: safeReturnTo(app, src.return_to) };
}
/** Says no to a sign-up from an app that has this flow off. Returns true if it did. */
async function refusedHere(res, flow, c) {
  const refused = await appRefuses(pool, KEY[flow], c.app?.code);
  if (refused) signupRefused(res, refused, c);
  return Boolean(refused);
}
/** The same for a sign-up in progress, when the flow was switched off since. One whose account is made may finish. */
async function stopped(res, w) {
  if (openStep(w) === "done" || (w.flow === "pupil" && w.accountId)) return false;
  const refused = await appRefuses(pool, KEY[w.flow], w.app?.code);
  if (refused) signupRefused(res, refused, { app: w.app, returnTo: w.returnTo, ...(w.accountId ? { text: "We didn't make an account for your child. Your own account still works, and you can sign in to it here." } : {}) });
  return Boolean(refused);
}
const goTo = (w, step) => `/signup/${w.flow}/${step}`;

wizard.get("/", async (req, res, go) => {
  if (!homeAccountsOn()) return go();
  const c = await from(req);
  // No home accounts in that app: the other ways in, or none (startPage, src/signup.js).
  if (c.app && !c.flows.pupil && !c.flows.pupil_parent) return go();
  const q = qs(c.app, c.returnTo);
  const opt = (on, href, title, sub, icon) => (on
    ? `<a class="wz-opt" href="${esc(href)}">${svg(icon)}<span><strong>${esc(title)}</strong><span>${esc(sub)}</span></span></a>`
    : `<div class="wz-opt wz-off" role="link" aria-disabled="true">${svg(icon)}<span><strong>${esc(title)}</strong><span>${esc(sub)}</span></span></div>`);
  const inst = installation();
  wizardPage(req, res, { step: "who", title: "Who is this account for?", app: c.app, body: `
<div class="wz-opts">
${opt(inst.selfSignup && (!c.app || c.flows.pupil), `/signup/pupil${q}`, "Me", "I am a pupil", ICON.one)}
${opt(false, "", "Me (with a class link)", "My teacher gave me a link", ICON.linked)}
${opt(inst.parentHomeAccounts && (!c.app || c.flows.pupil_parent), `/signup/parent${q}`, "My child", "I am a parent or carer", ICON.two)}
${opt(inst.teacherNoSchool && (!c.app || c.flows.teacher_no_school), `/signup/class${q}`, "My class", "I am a teacher", ICON.class)}
${opt(false, "", "My school", "I am a school admin", ICON.school)}
</div>
<p class="wz-foot"><a class="kp-textlink" href="${c.app ? `/signup/existing${esc(q)}` : "/account"}">I already have an account</a></p>` });
});

// --- Pupil -------------------------------------------------------------------------------------

/** Under the age: a parent is needed. Says no number, and nothing about the answer is kept. */
function parentNeeded(req, res, c) {
  const guest = c.flows?.guest ? c.returnTo ?? c.app?.return_urls?.[0] ?? null : null;
  const home = installation().parentHomeAccounts && (!c.app || c.flows.pupil_parent);
  wizardPage(req, res, { flow: "pupil", step: "age", stepText: " ", status: 403, title: "You need a parent or carer for this", app: c.app, body: `
${home ? `${lead("They can make an account for you from their own account. It takes them a few minutes, and they need their email.")}
<a class="kp-btn kp-primary kp-linkbtn" href="/signup/parent${esc(qs(c.app, c.returnTo))}">A parent or carer is here</a>
<p class="kp-hint">Not here? Ask them to open <strong class="wz-nowrap">${esc(new URL(config.publicUrl).host)}/signup/parent</strong> on their own phone or computer.</p>`
    : lead("Ask a parent or carer to help you, or ask your teacher if your school uses these apps.")}
${guest ? `<a class="kp-btn kp-secondary kp-linkbtn-alt" href="${esc(guest)}">Carry on as a guest</a>
<p class="kp-hint">As a guest, your work is not saved.</p>` : ""}` });
}

function agePage(req, res, c, error = null) {
  wizardPage(req, res, { flow: "pupil", step: "age", title: "How old are you?", app: c.app, back: `/signup${qs(c.app, c.returnTo, { back: "1" })}`, error, status: error ? 400 : 200,
    body: `${lead("We don't keep your answer.")}
${form("/signup/pupil", hidden(c.app, c.returnTo), field({ id: "age", label: "Your age", max: 3, mode: "numeric", error }), next())}` });
}

// Links from before the wizard.
wizard.get(["/self", "/self/account"], pupilsOn, (req, res) => res.redirect(303, `/signup/pupil${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`));

wizard.get("/pupil", pupilsOn, async (req, res) => {
  const c = await from(req);
  if (await refusedHere(res, "pupil", c)) return;
  if (cookieOf(req, NOT_YET)) return parentNeeded(req, res, c);
  agePage(req, res, c);
});
wizard.post("/pupil", pupilsOn, async (req, res) => {
  const c = await from(req);
  if (await refusedHere(res, "pupil", c)) return;
  if (cookieOf(req, NOT_YET)) return parentNeeded(req, res, c);
  const ok = oldEnough(req.body?.age, installation().minSignupAge);
  if (ok === null) return agePage(req, res, c, "Type your age as a number.");
  if (!ok) {
    // Nothing about the answer is kept, on the server or in this cookie.
    res.cookie(NOT_YET, "1", { httpOnly: true, sameSite: "lax", secure: secure(), path: "/signup", maxAge: 24 * 3600_000 });
    return parentNeeded(req, res, c);
  }
  const w = await begin(req, res, { flow: "pupil", app: c.app, returnTo: c.returnTo });
  res.redirect(303, goTo(w, "username"));
});

const PUPIL_STEPS = {
  username: {
    show: (req, res, w, { error, typed } = {}) => wizardPage(req, res, { flow: "pupil", step: "username", title: "Choose a username", app: w.app, back: `/signup/pupil${qs(w.app, w.returnTo, { back: "1" })}`, error, status: error ? 400 : 200,
      body: `${lead("You sign in with this. Don't use your real name.")}
${form(goTo(w, "username"), field({ id: "login", label: "Username", value: typed?.login ?? w.data.login, hint: "3 to 30 letters, numbers, - or _", auto: "username", error, max: 30 }), next())}` }),
    async save(req, w) {
      const login = normaliseLogin(req.body?.login);
      const error = usernameProblem(login) ?? ((await loginFree(pool, login, kcClient)) ? null : "That username is already used. Pick another.");
      if (error) return { error, typed: { login: login.slice(0, 254) } };
      await save(w, { login });
    },
  },
  email: {
    show: (req, res, w, { error, typed } = {}) => wizardPage(req, res, { flow: "pupil", step: "email", title: "What is your email address?", app: w.app, back: `${goTo(w, w.accountId ? "check" : "username")}?back`, error, status: error ? 400 : 200,
      body: `${lead("We send a link to check it is yours.")}
${form(goTo(w, "email"), field({ id: "email", label: "Your email", type: "email", value: typed?.email ?? w.data.email, hint: "We use it for a new password, or to tell you something important about your account. No adverts.", auto: "email", error }), next())}` }),
    async save(req, w) {
      const email = normaliseLogin(req.body?.email);
      const same = email === w.data.email && w.accountId;
      const error = emailProblem(email) ?? (same || (await loginFree(pool, email, kcClient)) ? null
        : "That email address already has an account. Sign in with it, or choose \"Forgot your password?\" on the sign-in page. If it belongs to someone else, use your own.");
      if (error) return { error, typed: { email: email.slice(0, 254) } };
      if (w.accountId) {
        const changed = await changeEmail(w, email);
        if (!changed) return {};
        await save(w, { email, note: await sendCheck(w, email, req) });
      } else await save(w, { email });
    },
  },
  password: {
    show: (req, res, w, { error } = {}) => wizardPage(req, res, { flow: "pupil", step: "password", title: "Choose a password", app: w.app, back: `${goTo(w, "email")}?back`, error, status: error ? 400 : 200,
      body: `${lead("If you forget it, we can email you a link to choose a new one.")}
${form(goTo(w, "password"), passwordField("Password", "At least 8 characters. Not your username or email.", error), next())}` }),
    async save(req, w) {
      const error = passwordProblem(req.body?.password, w.data);
      if (error) return { error };
      await save(w, { password: String(req.body.password) });
    },
  },
  data: {
    show: (req, res, w, { error } = {}) => wizardPage(req, res, { flow: "pupil", step: "data", title: "How we look after your data", app: w.app, back: `${goTo(w, "password")}?back`, error, status: error ? 400 : 200,
      body: `${facts("We keep your username, your email, your password and your work.", "Other pupils can't see your work or your scores.", "We only email you about your account. No adverts.", "You can ask to see your data, or ask us to delete it, at any time.")}
<p>${doc("/legal/pupils/ks3-5", "Read more about your data")}</p>
${form(goTo(w, "data"), tick("agree", versionsValue(), `I have read this, and I agree to the ${doc("/legal/terms", "rules for using the apps")}.`), next("Make my account"))}` }),
    async save(req, w) {
      const versions = parseAgree(req.body?.agree);
      if (!versions) return { error: "Tick the box to carry on." };
      if (tooMany(req.ip)) return { error: TOO_MANY };
      return once(w, async () => {
        if (w.accountId) return undefined;
        const { login, email, password } = w.data;
        let made;
        try {
          made = await createSelfSignedUpPupil({ login, email, password, legalVersions: versions, appCode: w.app?.code ?? null, ip: req.ip ?? null, kc: kcClient });
        } catch (e) {
          return creationProblem(w, e, { login_taken: "username", email_taken: "email" });
        }
        w.accountId = made.account_id;
        await save(w, { password: null });
        // They have just read the short notice and ticked it, with the full one a click away.
        const st = await pupilNoticeStatus(pool, made.account_id);
        await tx((db) => markPupilNoticeSeen(db, made.account_id, st)).catch((e) => console.error("[wizard] notice:", why(e)));
        await save(w, { note: await sendCheck(w, email, req) });
        return undefined;
      });
    },
  },
  check: { show: (req, res, w) => checkPage(req, res, w, w.data.email, goTo(w, "email")) },
  done: {
    show: (req, res, w) => wizardPage(req, res, { flow: "pupil", step: "done", title: "Your account is ready", app: w.app, body: `
${lead(`Your username is <strong>${esc(w.data.login)}</strong>. It works in every mr-salih.org app that takes home accounts.`)}
${form("/signup/pupil/go", next(w.app ? `Go to ${w.app.name}` : "Go to my account"))}
<p class="kp-hint">You sign in with your username and password first.</p>
${installation().schoolPickList ? `<p class="kp-hint">If you like, you can tell us your school, so we can tell them about the apps. It's up to you, and you can remove it any time.</p>
<p><a class="kp-textlink" href="/account/school">Add my school (optional)</a></p>` : ""}` }),
  },
};

/**
 * What went wrong making an account, for the person. A username or address
 * taken since, or a password Keycloak refuses (a breached one), goes back to
 * the step it belongs to.
 */
async function creationProblem(w, e, steps = {}) {
  const password = e.code === "password_refused" || /keycloak create user .*: 400/.test(e.message);
  const step = password ? (w.flow === "pupil" || !w.accountId ? "password" : "child-password") : steps[e.code];
  if (!step) {
    if (e.status && e.status < 500) return { error: e.message };
    throw e;
  }
  const error = e.code === "password_refused" || !password ? e.message : "That password isn't allowed. Try a longer one.";
  await save(w, password ? { password: null } : {});
  return { step, error };
}

/** A pupil fixes an address that was never confirmed, in UMS and in Keycloak. */
async function changeEmail(w, email) {
  if (email === w.data.email) return true;
  return tx(async (db) => {
    const row = (await db.query(`select email_confirmed_at from signup_wizard where id_hash = $1 for update`, [w.idHash])).rows[0];
    if (!row || row.email_confirmed_at) return false;
    const a = (await db.query(`update account set email = $2 where id = $1 and email_verified_at is null returning keycloak_sub`, [w.accountId, email])).rows[0];
    if (!a) return false;
    await audit(db, { actorAccount: w.accountId, capacity: "self", via: "ums", action: "account.email_corrected", targetType: "account", targetId: w.accountId });
    await kcClient.setEmail(a.keycloak_sub, email, { verified: false });
    return true;
  });
}

// --- "Check your email", in both flows ------------------------------------------------------------

function checkPage(req, res, w, email, fix) {
  const note = w.data.note;
  wizardPage(req, res, { flow: w.flow, step: "check", title: "Check your email", app: w.app, poll: true, body: `
${lead(`${note ? "We send" : "We sent"} a link to <strong>${esc(email)}</strong>. Open it to ${w.flow === "pupil" ? "finish" : "carry on"}. This page moves on by itself.`)}
${note ? `<p class="kp-alert kp-alert-warning" role="alert">${esc(note)}</p>` : req.query.sent !== undefined ? `<p class="kp-alert kp-alert-success" role="status">Sent again. Look in your junk folder too.</p>` : ""}
<div class="wz-row">${form(goTo(w, "resend"), `<button class="kp-textbtn" type="submit">Send it again</button>`)}<a class="kp-textlink" href="${esc(fix)}">That address is wrong</a></div>` });
}

wizard.post(["/pupil/resend", "/parent/resend"], async (req, res, go) => {
  const w = await load(req, req.path.split("/")[1]);
  if (!w) return go("route");
  if (await stopped(res, w)) return;
  if (openStep(w) === "check") await save(w, { note: await sendCheck(w, w.flow === "pupil" ? w.data.email : w.data.parentEmail, req) });
  res.redirect(303, `${goTo(w, "check")}?sent`);
});

/** The waiting page asks this every few seconds: has the emailed link been opened? */
wizard.get("/wizard-status", async (req, res) => {
  const w = await load(req);
  res.set("Cache-Control", "no-store").json({ waiting: Boolean(w && openStep(w) === "check") });
});

const LINK_OLD = { status: 410, title: "That link doesn't work any more", text: `Links work for ${HOURS} hours, and only the newest one works. Go back to the page where you were making your account and choose "Send it again".` };

// Opening the link changes nothing by itself: mail programs open links to check them.
wizard.get("/confirm/:token", async (req, res) => {
  const r = await tx((db) => byEmailToken(db, req.params.token));
  if (!r) return messagePage(res, LINK_OLD);
  wizardPage(req, res, { flow: r.flow, step: "check", stepText: " ", title: "Is this your email address?", body: `
${lead("Someone is making an account on mr-salih.org with this email address. If it is you, press the button.")}
${form(`/signup/confirm/${req.params.token}`, next("Confirm my email"))}
<p class="kp-hint">Not you? Close this page. Nothing else happens.</p>` });
});
wizard.post("/confirm/:token", async (req, res) => {
  const r = await tx(async (db) => {
    const w = await byEmailToken(db, req.params.token);
    if (!w || w.email_confirmed_at) return w;
    await db.query(`update signup_wizard set email_confirmed_at = now() where id_hash = $1`, [w.id_hash]);
    if (w.account_id) {
      await db.query(`update account set email_verified_at = now() where id = $1 and email_verified_at is null`, [w.account_id]);
      await audit(db, { actorAccount: w.account_id, capacity: "self", via: "ums", action: "account.email_confirmed", targetType: "account", targetId: w.account_id });
      // Last: if Keycloak can't be reached, nothing is confirmed and the link still works.
      await kcClient.setEmail(w.keycloak_sub, w.email);
    }
    return w;
  });
  if (!r) return messagePage(res, LINK_OLD);
  const mine = await load(req, r.flow);
  if (mine?.idHash === r.id_hash) return res.redirect(303, goTo(mine, openStep(mine)));
  messagePage(res, { title: "Thank you", text: "Your email address is confirmed. Go back to the page where you were making your account: it moves on by itself." });
});

// --- Pupil + Parent ---------------------------------------------------------------------------------

function aboutPage(req, res, c, { error = null, typed = {} } = {}) {
  const f = (id, label, auto, value) => field({ id, label, auto, value, max: 60 });
  wizardPage(req, res, { flow: "parent", step: "about", title: "First, your own parent account", app: c.app, back: `/signup${qs(c.app, c.returnTo, { back: "1" })}`, error, status: error ? 400 : 200, body: `
${lead("You make one account for yourself. Then you set up your child.")}
${form("/signup/parent", hidden(c.app, c.returnTo), `<div class="wz-two">${f("given", "First name", "given-name", typed.given)}${f("family", "Last name", "family-name", typed.family)}</div>`,
    field({ id: "email", label: "Your email", type: "email", value: typed.parentEmail, hint: "We send a link to check it is yours.", auto: "email" }), termsTick(typed.agreed), next())}
<p><a class="kp-textlink" href="/signup/parent/signin${esc(qs(c.app, c.returnTo))}">I already have a parent account</a></p>` });
}

const SIGNIN_PROBLEM = {
  none: "That sign-in has no parent account yet. Make one here.",
  pupil: "That is a pupil's account. A parent needs their own account.",
  email: "That account has no confirmed email address, so it can't set up a child. Make a parent account here with your own email.",
};

wizard.get("/parent", parentsOn, async (req, res, go) => {
  const c = await from(req);
  // "That address is wrong" brings a parent back here with what they typed.
  const w = req.query.fix !== undefined ? await load(req, "parent") : null;
  if (w && !w.confirmed) return (await stopped(res, w)) || aboutPage(req, res, { app: w.app, returnTo: w.returnTo }, { typed: w.data });
  // An app for schools only: a parent account that links to a child at school (parentPage, src/signup.js).
  if (c.flows && !c.flows.pupil_parent && (c.flows.school || c.flows.teacher)) return go("route");
  if (await refusedHere(res, "parent", c)) return;
  aboutPage(req, res, c, { error: SIGNIN_PROBLEM[req.query.signin] ?? null });
});

wizard.post("/parent", parentsOn, async (req, res) => {
  const c = await from(req);
  if (await refusedHere(res, "parent", c)) return;
  const b = req.body ?? {};
  const versions = parseAgree(b.agree);
  const typed = { given: String(b.given ?? "").trim().slice(0, 60), family: String(b.family ?? "").trim().slice(0, 60), parentEmail: normaliseLogin(b.email).slice(0, 255), agreed: Boolean(versions) };
  const error = !typed.given || !typed.family ? "Type your first and last name." : emailProblem(typed.parentEmail)
    ?? (versions ? null : TERMS_MISSING)
    ?? ((await loginFree(pool, typed.parentEmail, kcClient)) ? null : "That email address already has an account. Choose \"I already have a parent account\" below.");
  if (error) return aboutPage(req, res, c, { error, typed });
  const old = await load(req, "parent");
  const w = await begin(req, res, { flow: "parent", app: c.app, returnTo: c.returnTo, data: { ...typed, versions } });
  if (old && !old.confirmed) {   // a corrected address counts towards the same limit
    w.emailsSent = old.emailsSent;
    await pool.query(`update signup_wizard set emails_sent = $2 where id_hash = $1`, [w.idHash, old.emailsSent]);
  }
  await save(w, { note: await sendCheck(w, typed.parentEmail, req) });
  res.redirect(303, goTo(w, "check"));
});

wizard.get("/parent/signin", parentsOn, async (req, res) => {
  const c = await from(req);
  if (await refusedHere(res, "parent", c)) return;
  await startKeycloak(res, { kind: "parent", via: "signin", app: c.app, returnTo: c.returnTo, wizard: true });
});

/** After "I already have a parent account" (src/signup.js, /callback): on to the child, if this really is a parent. */
export async function continueParentWizard(req, res, { session, payload, app }) {
  const back = (why) => res.redirect(303, `/signup/parent${qs(app, session.return_to, { signin: why })}`);
  const found = (await pool.query(`select id from account where keycloak_sub = $1 and status = 'active'`, [payload.sub])).rows[0];
  if (!found) return back("none");
  if (payload.email_verified === true) await tx((db) => completeSignup(db, { session: { ...session, kind: "existing", app_code: null, legal_versions: null }, user: payload }));
  const account = (await pool.query(`select * from account where id = $1`, [found.id])).rows[0];
  const v = await verifiedParent(pool, account);
  if (!v.ok) return back(v.reason === "email_not_verified" ? "email" : "pupil");
  return startChild(req, res, { account, kcSid: payload.sid ?? null, app, returnTo: session.return_to });
}

/** A parent UMS knows starts at the child's steps (also from /account, src/web.js). */
export async function startChild(req, res, { account, kcSid = null, app = null, returnTo = null }) {
  const w = await begin(req, res, { flow: "parent", app, returnTo, accountId: account.id, confirmed: true, data: { existing: true, kcSid } });
  res.redirect(303, goTo(w, "child"));
}

const listOf = (w) => (w.data.existing ? "existing" : "parent");
const PARENT_STEPS = {
  check: { show: (req, res, w) => checkPage(req, res, w, w.data.parentEmail, "/signup/parent?fix") },
  password: {
    show: (req, res, w, { error } = {}) => wizardPage(req, res, { flow: "parent", step: "password", title: "Choose your own password", app: w.app, error, status: error ? 400 : 200,
      body: `${lead("This one is for you. Keep it to yourself: your child gets a different one.")}
${form(goTo(w, "password"), passwordField("Your password", "At least 8 characters. Not your email.", error), next())}` }),
    async save(req, w) {
      const { parentEmail: email, given, family, versions } = w.data;
      const password = String(req.body?.password ?? "");
      const error = passwordProblem(password, { email });
      if (error) return { error };
      if (tooMany(req.ip)) return { error: TOO_MANY };
      return once(w, async () => {
        if (w.accountId) return undefined;
        if (!(await loginFree(pool, email, kcClient))) return { error: "That email address already has an account now. Sign in with it to carry on." };
        let sub = null;
        try {
          await requireAppFlow(pool, "parentHomeAccounts", w.app?.code);
          sub = await kcClient.createUser({ username: email, email, emailVerified: true, firstName: given, lastName: family, password: { value: password } });
          const r = await tx(async (db) => {
            await requireAppFlow(db, "parentHomeAccounts", w.app?.code); // switched off since
            return completeSignup(db, { session: { kind: "parent", app_code: w.app?.code ?? null, legal_versions: versions, client_ip: req.ip ?? null },
              user: { sub, email, email_verified: true, given_name: given, family_name: family } });
          });
          w.accountId = r.account_id;
          await save(w);
        } catch (e) {
          if (sub) await kcClient.deleteUser(sub).catch(() => {});
          return creationProblem(w, e);
        }
        return undefined;
      });
    },
  },
  child: {
    show: (req, res, w, { error, typed } = {}) => wizardPage(req, res, { flow: "parent", list: listOf(w), step: "child", title: "Now your child", app: w.app, error, status: error ? 400 : 200,
      body: `${lead("Home accounts are for children 7 years old or over. Choose the username your child signs in with. It is not linked to a school or a class.")}
${form(goTo(w, "child"), field({ id: "login", label: "Username for your child", value: typed?.login ?? w.data.login, hint: "3 to 30 letters, numbers, - or _. Not their real name.", error: error === AGE_7_MISSING ? null : error, max: 30 }),
    tick("age7", "yes", "My child is 7 years old or over.", typed?.age7), next())}
${codesStopped() ? `<p class="kp-hint">For your child's account at school, ask the school. It sends you an email with a link.</p>` : `<p><a class="kp-textlink" href="/account/link-child">My child's school gave me a code</a></p>`}` }),
    async save(req, w) {
      const login = normaliseLogin(req.body?.login);
      // Asked for each child and never kept: UMS holds no ages or school years (rule 2).
      const age7 = req.body?.age7 === "yes";
      const error = usernameProblem(login) ?? ((await loginFree(pool, login, kcClient)) ? null : "That username is already used. Pick another.")
        ?? (age7 ? null : AGE_7_MISSING);
      if (error) return { error, typed: { login: login.slice(0, 254), age7 } };
      // A new username may be the password chosen before.
      await save(w, { login, ...(w.data.password && passwordProblem(w.data.password, { login }) ? { password: null } : {}) });
    },
  },
  "child-password": {
    show: (req, res, w, { error } = {}) => wizardPage(req, res, { flow: "parent", list: listOf(w), step: "child-password", title: "Choose your child's password", app: w.app, back: `${goTo(w, "child")}?back`, error, status: error ? 400 : 200,
      body: `${lead("You give it to your child. If they forget it, you can set a new one.")}
${form(goTo(w, "child-password"), passwordField("Password for your child", "At least 8 characters. Not the username.", error), next())}` }),
    async save(req, w) {
      const error = passwordProblem(req.body?.password, { login: w.data.login });
      if (error) return { error };
      await save(w, { password: String(req.body.password) });
    },
  },
  agree: {
    show(req, res, w, { error, typed = {} } = {}) {
      const rel = (v, t) => `<label class="wz-rel"><input type="radio" name="relationship" value="${v}"${typed.relationship === v ? " checked" : ""}><span>${t}</span></label>`;
      wizardPage(req, res, { flow: "parent", list: listOf(w), step: "agree", title: "Check and agree", app: w.app, back: `${goTo(w, "child-password")}?back`, error, status: error ? 400 : 200, body: `
<div class="wz-check"><span><span class="wz-muted">Username</span> <strong>${esc(w.data.login)}</strong></span><a class="kp-textlink" href="${goTo(w, "child")}?back" aria-label="Change the username">Change</a></div>
<p>${esc(WHAT_WE_KEEP)}</p>
<p>${doc("/legal/pupils/ks2", "Read the privacy notice for ages 7 to 11 with your child")}</p>
${facts("You can see your child's progress. We tell your child that.", "Other pupils can't see their work or scores.", "You can end this at any time. Your child's sign-in stops at once, and we delete their data 90 days later.")}
${form(goTo(w, "agree"), `<fieldset class="wz-rels"><legend class="kp-label">I am the child's</legend><div>${rel("mother", "Mother")}${rel("father", "Father")}${rel("guardian", "Guardian")}${rel("other", "Other carer")}</div></fieldset>`,
    tick("responsibility", PERMISSION.version, esc(PERMISSION.box), typed.responsibility === PERMISSION.version, PERMISSION.help), termsTick(typed.agreed), next("Set up my child's account"))}` });
    },
    async save(req, w) {
      const b = req.body ?? {};
      const versions = parseAgree(b.agree);
      const typed = { relationship: String(b.relationship ?? ""), responsibility: b.responsibility === PERMISSION.version ? PERMISSION.version : "", agreed: Boolean(versions) };
      const error = checkChildForm({ login: w.data.login, password: w.data.password, ...typed }) ?? (versions ? null : TERMS_MISSING);
      if (error) return { error, typed };
      if (tooMany(req.ip)) return { error: TOO_MANY, typed };
      return once(w, async () => {
        if (w.data.made) return undefined;
        const parent = (await pool.query(`select * from account where id = $1 and status = 'active'`, [w.accountId])).rows[0];
        try {
          const made = await createHomeChild({ parent, login: w.data.login, password: w.data.password, relationship: typed.relationship, responsibility: typed.responsibility, versions,
            appCode: w.app?.code ?? null, ip: req.ip ?? null, kc: kcClient });
          await save(w, { made: true, emailed: made.emailed, password: null });
        } catch (e) {
          return { typed, ...(await creationProblem(w, e, { login_taken: "child" })) };
        }
        return undefined;
      });
    },
  },
  done: {
    show: (req, res, w) => wizardPage(req, res, { flow: "parent", list: listOf(w), step: "done", title: "Your child's account is ready", app: w.app, body: `
<div class="wz-made"><span>Your child signs in with</span><strong>${esc(w.data.login)}</strong><span>and the password you chose</span></div>
${form("/signup/parent/go", next(w.app ? `Go to ${w.app.name}` : "Let my child sign in"))}
<p class="kp-hint">We sign you out here first, so your child signs in as themselves.</p>
${w.data.emailed ? `<p class="kp-hint">We have sent you an email to say this account was made.</p>` : ""}
${form("/signup/parent/another", `<button class="kp-btn kp-secondary" type="submit">Set up another child</button>`)}
<p class="kp-hint">Change the password, or end your permission, any time from your account, at <a class="wz-nowrap" href="/account">${esc(new URL(config.publicUrl).host)}/account</a>.</p>` }),
  },
};

wizard.post("/parent/another", parentsOn, async (req, res, go) => {
  const w = await load(req, "parent");
  if (!w) return go("route");
  if (w.data.made) await save(w, { login: null, password: null, made: false, emailed: false });
  res.redirect(303, goTo(w, openStep(w)));
});

/**
 * "Go to the app": the first sign-in with the new account, on Keycloak's page,
 * then on to the app. A parent is signed out everywhere in this browser first.
 */
wizard.post(["/pupil/go", "/parent/go"], async (req, res, go) => {
  const w = await load(req, req.path.split("/")[1]);
  if (!w) return go("route");
  if (openStep(w) !== "done") return res.redirect(303, goTo(w, openStep(w)));
  if (w.flow === "parent") {
    const sids = new Set([await endWebSession(pool, req, res), w.data.kcSid].filter(Boolean));
    for (const sid of sids) await kcClient.deleteSession(sid).catch((e) => console.error("[wizard] sign-out:", why(e)));
  }
  await finish(res, w);
  await startKeycloak(res, { kind: "web", nextPath: `/account/welcome${qs(w.app, w.returnTo)}`, loginHint: w.data.login });
});

for (const [flow, steps, on] of [["pupil", PUPIL_STEPS, pupilsOn], ["parent", PARENT_STEPS, parentsOn]]) {
  for (const [name, step] of Object.entries(steps)) {
    wizard.get(`/${flow}/${name}`, on, async (req, res) => {
      const w = await load(req, flow);
      if (!w) return res.redirect(303, `/signup/${flow}`);
      if (await stopped(res, w)) return;
      if (!mayOpen(w, name)) return res.redirect(303, goTo(w, openStep(w)));
      step.show(req, res, w);
    });
    if (!step.save) continue;
    wizard.post(`/${flow}/${name}`, on, async (req, res) => {
      const w = await load(req, flow);
      if (!w) return res.redirect(303, `/signup/${flow}`);
      if (await stopped(res, w)) return;
      if (!mayOpen(w, name)) return res.redirect(303, goTo(w, openStep(w)));
      const r = await step.save(req, w);
      if (r?.error && await stopped(res, w)) return;
      if (r?.error) return (r.step ? steps[r.step] : step).show(req, res, w, r);
      const now = await load(req, flow);
      if (!now) return res.redirect(303, `/signup/${flow}`);
      // Changing an earlier answer goes on to the next step, not straight to the end.
      const order = Object.keys(steps);
      const after = order[order.indexOf(name) + 1];
      res.redirect(303, goTo(now, after && mayOpen(now, after) ? after : openStep(now)));
    });
  }
}
// A step that has gone (an expired sign-up, "Send it again" too late): start again.
wizard.post(["/pupil/:rest", "/parent/:rest"], (req, res, go) => (homeAccountsOn() ? res.redirect(303, `/signup/${req.path.split("/")[1]}`) : go()));

export const _test = { COOKIE, NOT_YET };
