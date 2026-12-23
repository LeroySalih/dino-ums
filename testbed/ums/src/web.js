// UMS's own signed-in pages (docs/design/10-school-agreements.md).
//
//   /account                     my account: my schools, links to school set-up
//   /account/sign-in?next=/...   sign in through Keycloak, then back
//   /account/sign-out
//   /account/pupil-notice        pupils: the privacy notice at first sign-in (?app=&return_to= to go back to an app)
//   /account/join-requests       teachers (and school admins): pupils waiting to join their classes
//   /school/:id?section=...      school admin, in sections (left menu): overview, data agreement, apps,
//                                classes each app covers, roles, export
//   /account/link-child          a parent types the school's single-use code for their child
//   /school-check/:token         a school's contact confirms their address (public)
//   /export/:token               an emailed export link (school admin or teacher; sign-in as the
//                                same account with an authenticator app code, GDPR day 4)
//   /account/confirm?next=/...   sign in again with password + authenticator app code
//
// Signed-in pages use the admin frame with the left menu (src/adminshell.js).
// Sign-in is required for everything but /school-check. Forms carry the
// session's csrf value; cookies are SameSite=Lax as well.
import express from "express";
import { pool, tx } from "./db.js";
import { capsFor } from "./caps.js";
import { shell } from "./legal.js";
import { config } from "./config.js";
import { adminShell, facts, menuFor, statusBadges } from "./adminshell.js";
import { appsCsv, confirmEmailCheck, currentAgreementVersion, endAgreement, findEmailCheck, isPlaceholderVersion, schoolApps, setSchoolApp, signAgreement } from "./agreements.js";
import { agreementView, schoolAccess } from "./schools.js";
import { endWebSession, readWebSession, safeNext, sweepWebSessions } from "./websession.js";
import { findApp, safeReturnTo, startKeycloak } from "./signup.js";
import { markPupilNoticeSeen, notice, noticeHtml, pupilNoticeStatus } from "./pupilnotice.js";
import * as keycloak from "./keycloak.js";
import { markNoticesSeen, unseenNotices } from "./notices.js";
import { agreementState } from "./agreements.js";
import { findExport, requestSchoolExport, requestTeacherExport, selfExport, useExport } from "./exports.js";
import { classChoiceApps, schoolClasses, setLicensedClasses } from "./licensedclasses.js";
import { decideJoin } from "./classes.js";
import { capacityForClass } from "./caps.js";
import { SETTINGS, breachContact, breachContactChoices, schoolSettings, setBreachContact, setSchoolSettings } from "./schoolsettings.js";
import { ACTIONS, ADDITIONAL, addFieldGroup, approveAppScopes, changeAccessRules, removeFieldGroup, schoolAccess as accessSettings, setAccessMode, setFieldGroup } from "./access.js";
import { ACTION_WORD, REACH_TEXT, fieldsSection, groupsSection, rulesSection, yearLeadersSection } from "./accesspages.js";
import { addPupilField, additionalFields, changePupilField, fieldRoles, removePreview, removePupilField, schoolSubjects, setFieldMatrix } from "./pupilfields.js";
import { setYearLeader, yearLeaderChoices, yearLeaders } from "./yearleaders.js";
import { findPupilEmails, setChildPassword, setPupilEmail } from "./pupilemail.js";
import { isSelfSignedUp, myPick, pickSchool, removePick, searchDirectory } from "./selfsignup.js";
import { installation } from "./installation.js";
import { RELATIONSHIPS, cancelParentCode, CODE_DAYS, createParentCode, findPupils, isPupilAccount, myChildren, redeemWithLimit, removeParentLink, schoolParentLinks } from "./parents.js";
import { agreeBox, parseAgree } from "./legal.js";
import { HOME_LAPSE_DAYS, HOME_SETTINGS, checkChildForm, createHomeChild, homeChildren, homeSettings, homeSettingsCapacity, setHomeSettings, verifiedParent } from "./homeaccounts.js";
import { createCheckout } from "./billing.js";
import { addSchoolRole, isRoleKey, previewLines, renameSchoolRole, schoolRoleList, schoolRoles, schoolRolesPreview, setSchoolRoles } from "./schoolroles.js";

export { sweepWebSessions };

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000) : new Date(d)).toISOString().slice(0, 10) : "");
const longDay = (d) => (d ? new Date(`${day(d)}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "");
const riyadhToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const web = express.Router();
web.use(["/account", "/school", "/school-check", "/export"], express.urlencoded({ extended: false, limit: "64kb" }));

// Icon buttons (~32px, Leroy Dec 11 2026), the same line icons as site admin.
const icon = (d) => `<svg class="sa-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;
const ICON = {
  check: icon('<path d="M20 6 9 17l-5-5"/>'),
  plus: icon('<path d="M5 12h14"/><path d="M12 5v14"/>'),
  trash: icon('<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>'),
  key: icon('<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>'),
  archive: icon('<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>'),
  unarchive: icon('<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h2"/><path d="M20 8v11a2 2 0 0 1-2 2h-2"/><path d="m9 15 3-3 3 3"/><path d="M12 12v9"/>'),
};
// Signed-in pages are in the admin frame with the left menu (src/adminshell.js, Dec 19 2026).
const page = (res, opts) => (res.locals.menu ? adminShell(res, { menu: res.locals.menu, path: res.locals.path, ...opts }) : shell(res, { signedIn: true, ...opts }));
const message = (res, { title, text, status = 200, link }) => page(res, { title, status, body: `<article class="lg-doc">
<h1 class="lg-h1">${esc(title)}</h1><p>${esc(text)}</p>${link ? `<p><a class="kp-btn kp-primary lg-inline-btn" href="${esc(link.href)}">${esc(link.label)}</a></p>` : ""}</article>` });

/** Signed in, or off to sign in and back. */
async function signedIn(req, res, next) {
  try {
    const s = await readWebSession(pool, req);
    if (!s) return res.redirect(303, `/account/sign-in?next=${encodeURIComponent(req.originalUrl)}`);
    req.web = s;
    res.locals.menu = await menuFor(pool, s.account);
    res.locals.path = req.originalUrl;
    if (req.method === "POST" && req.body?.csrf !== s.csrf) return message(res, { status: 403, title: "Try again", text: "This form is out of date. Go back, reload the page and try again." });
    next();
  } catch (e) {
    next(e);
  }
}

/** The caller as a context token would describe them in this school's group. */
async function ctxFor(account, schoolId) {
  const s = (await pool.query(`select group_id from school where id = $1`, [schoolId])).rows[0];
  if (!s) return null;
  const p = (await pool.query(`select id from person where account_id = $1 and group_id = $2 and status = 'active'`, [account.id, s.group_id])).rows[0];
  if (!p) return null;
  return { sub: p.id, acct: account.id, grp: s.group_id, aud: "ums", caps: await capsFor(pool, p.id) };
}

web.get("/account/sign-in", (req, res) => startKeycloak(res, { kind: "web", nextPath: safeNext(req.query.next) }));
// Signs in again with the password and an authenticator app code (Keycloak
// client ums-export), before an export link opens (GDPR day 4).
web.get("/account/confirm", (req, res) => startKeycloak(res, { kind: "web_mfa", nextPath: safeNext(req.query.next) }));

// Ends the Keycloak sign-in session as well as UMS's own (tests replace this).
let endKeycloakSession = (sid) => keycloak.deleteSession(sid);
export const _setEndKeycloakSession = (fn) => { endKeycloakSession = fn; };

web.get("/account/sign-out", async (req, res) => {
  const sid = await endWebSession(pool, req, res);
  let ended = true;
  // Without this, "Sign in" would let the person straight back in, on a shared
  // school computer too (Leroy, Dec 5 2026). It also signs them out of the
  // apps that share the same sign-in.
  if (sid) await endKeycloakSession(sid).catch((e) => { ended = false; console.error("[web] sign-out:", e.message); });
  shell(res, { title: "Signed out", noStore: true, body: `<article class="lg-doc"><h1 class="lg-h1">Signed out</h1>
${ended ? `<p>You're signed out of your mr-salih.org account, here and in the apps on this browser. You'll need your password to sign in again.</p>`
  : `<p class="kp-alert kp-alert-warning" role="alert">You're signed out of this page, but we couldn't end your sign-in everywhere. Close the browser, especially on a shared computer.</p>`}
<p><a class="kp-btn kp-primary lg-inline-btn" href="/">Home</a></p></article>` });
});

// The pupil privacy notice, at a pupil's first sign-in (GDPR rule 20, Dec 20 2026).
// Apps can send a pupil here (?app=<code>&return_to=<url>) instead of showing
// pupil_notice themselves; the pupil comes back to the app after "I've read it".
async function pupilNoticeBack(src) {
  const app = await findApp(pool, src.app);
  return safeReturnTo(app, src.return_to) ?? "/account";
}

web.get("/account/pupil-notice", signedIn, async (req, res) => {
  const st = await pupilNoticeStatus(pool, req.web.account.id);
  const back = await pupilNoticeBack(req.query);
  if (!st.applies) return res.redirect(303, back);
  const n = notice(st.key_stage);
  page(res, { title: n.title, body: `<article class="lg-doc pn-doc">
<p class="dino-eyebrow">Before you start</p>
<h1 class="lg-h1">${esc(n.title)}</h1>
<p class="pn-parent" role="status"><strong>${esc(st.parent_text)}</strong></p>
${noticeHtml(n)}
<form method="post" action="/account/pupil-notice"><input type="hidden" name="csrf" value="${esc(req.web.csrf)}">
<input type="hidden" name="key_stage" value="${esc(st.key_stage)}"><input type="hidden" name="version" value="${esc(st.version)}">
<input type="hidden" name="parent_can_see" value="${st.parent_can_see ? "yes" : "no"}">
<input type="hidden" name="app" value="${esc(req.query.app ?? "")}"><input type="hidden" name="return_to" value="${esc(req.query.return_to ?? "")}">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">I've read it</button>
<a href="${esc(st.sheet_url)}">Print it</a></form>
</article>` });
});

web.post("/account/pupil-notice", signedIn, async (req, res) => {
  const b = req.body ?? {};
  const back = await pupilNoticeBack(b);
  const via = (await findApp(pool, b.app))?.code ?? "ums";
  try {
    await tx((db) => markPupilNoticeSeen(db, req.web.account.id,
      { key_stage: b.key_stage, version: b.version, parent_can_see: b.parent_can_see === "yes" }, { via }));
  } catch (e) {
    // The notice changed while it was open: show the new one.
    if (e.code === "not_current_version") return res.redirect(303, `/account/pupil-notice?${new URLSearchParams({ app: b.app ?? "", return_to: b.return_to ?? "" })}`);
    if (e.code !== "not_a_pupil") throw e;
  }
  res.redirect(303, back);
});

web.get("/account", signedIn, async (req, res) => {
  const a = req.web.account;
  // A pupil who has not seen the current privacy notice sees it first.
  const pn = await pupilNoticeStatus(pool, a.id);
  if (pn.applies && pn.needs_showing) return res.redirect(303, "/account/pupil-notice");
  const schools = (await pool.query(
    `select s.id, s.name, s.group_id, s.verification, s.rollout, s.pilot_until, array_agg(distinct m.role order by m.role) as roles,
            array_agg(distinct school_role_label(s.id, m.role)) as role_names
       from person p join membership m on m.person_id = p.id and m.status = 'active'
       join school s on s.id = m.school_id and not s.is_personal
      where p.account_id = $1 and p.status = 'active' group by s.id order by s.name`, [a.id])).rows;
  for (const s of schools) s.data = await agreementState(pool, s.group_id);
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const done = { export_sent: `We emailed a link to ${req.query.to ?? "your school address"}. It works once, for 24 hours, after you sign in with your authenticator app code.`,
    parent: "Your parent account is ready.", home_child: "Your child's account is ready. They sign in with the username and password you chose. If they forget the password, you can choose a new one from their page below.",
    home_settings: "Saved." }[req.query.done];
  const teaching = schools.filter((s) => s.roles.includes("teacher"));
  const staffAt = schools.filter((s) => s.roles.includes("teacher") || s.roles.includes("school_admin"));
  const waiting = staffAt.length ? (await joinRequestsFor(a)).length : 0;
  // Shown once here (and in apps at sign-in), then marked seen.
  const notices = await unseenNotices(pool, a.id);
  const home = await homeChildren(pool, a.id);
  const homeLinks = new Set(home.map((h) => h.group_id));
  const children = (await myChildren(pool, a.id)).filter((c) => !c.home_group_id || !homeLinks.has(c.home_group_id));
  const parentOk = installation().parentHomeAccounts && (await verifiedParent(pool, a)).ok;
  if (notices.length) await markNoticesSeen(pool, a.id, notices.map((x) => x.id));
  const selfMade = Boolean(a.self_signed_up_at);
  const isPupil = await isPupilAccount(pool, a.id);
  const pick = selfMade ? await myPick(pool, a.id) : null;
  page(res, { title: "My account", body: `<article class="lg-doc">
<h1 class="lg-h1">My account</h1>
${done ? `<p class="kp-alert kp-alert-success" role="status">${esc(done)}</p>` : ""}
${notices.map((x) => `<p class="kp-alert kp-alert-warning" role="status">${esc(x.text)}</p>`).join("")}
<p class="lg-meta">Signed in as ${esc(a.email ?? a.username)}</p>
${a.is_platform_admin ? `<p><a class="kp-btn kp-primary lg-inline-btn" href="/admin">Site admin</a></p>` : ""}
<h2>My schools</h2>
${schools.length ? `<ul>${schools.map((s) => `<li><strong>${esc(s.name)}</strong>: ${esc(s.role_names.join(", "))}${s.roles.includes("school_admin") ? ` · <a href="/school/${s.id}">Set up the school</a>` : ""}
<br><span class="lg-small">Status: ${esc(schoolStatus(s))}</span></li>`).join("")}</ul>`
  : `<p>Your account is not part of a school.</p>`}
${staffAt.length ? `<h2>Pupils waiting to join</h2>
<p>${waiting ? `<strong>${waiting}</strong> pupil${waiting === 1 ? " is" : "s are"} waiting to join your classes. <a class="kp-btn kp-primary lg-inline-btn" href="/account/join-requests">Let them in</a>`
  : `Nobody is waiting to join your classes. <a href="/account/join-requests">Join requests</a>`}</p>` : ""}
${selfMade && installation().schoolPickList ? `<h2>My school (optional)</h2>
<p>${pick ? `You chose <strong>${esc(pick.name)}</strong>${pick.town ? `, ${esc(pick.town)}` : ""}. ` : "You haven't chosen a school. "}<a href="/account/school">${pick ? "Change or remove it" : "Choose a school"}</a></p>` : ""}
${children.length || home.length ? `<h2>My children</h2><ul>${children.map((c) => `<li><strong>${esc(c.name)}</strong>${c.schools ? `, ${esc(c.schools)}` : ""} <span class="lg-small">(${esc(c.relationship)}, linked ${day(c.linked_at)})</span></li>`).join("")}
${home.map((h) => `<li><strong>${esc(h.given_name ?? h.username)}</strong>, home account <span class="lg-small">(username ${esc(h.username)}${h.paid ? ", paid plan" : ""})</span> · <a href="/account/children/${h.group_id}">Settings and plan</a></li>`).join("")}</ul>` : ""}
${isPupil ? "" : `<p><a href="/account/link-child">Link to my child with a code from the school</a> (one code for each child)</p>
${parentOk ? `<p><a href="/account/children/new">Set up an account for my child at home</a></p>` : ""}`}
${a.self_signed_up_at ? `<h2>My privacy</h2><p>Your account starts private. <a href="/account/privacy">Leaderboards, rankings and sharing</a></p>` : ""}
<h2>My data</h2>
${pn.applies ? `<p><a href="/account/pupil-notice">How we look after your data</a></p>` : ""}
<p><a href="/account/my-data.json">Download my data</a> (what mr-salih.org accounts keep about you). Work you made in an app is downloaded from that app.</p>
${teaching.length ? `<h2>Export my classes</h2>
<p>We email a link to your school email address. It works once, for 24 hours, and you must sign in to use it.</p>
${teaching.map((s) => `<form method="post" action="/account/exports">${csrf}<input type="hidden" name="school_id" value="${s.id}">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Email me a link for my classes at ${esc(s.name)}</button></form>`).join("")}` : ""}
</article>` });
});

// --- a self-signed-up pupil's school (GDPR rule 18, src/selfsignup.js) -------
//
// Optional, a pick-list only (the search words find schools on the list and are
// never kept), and the pupil removes it at any time. Says why, and no more.

async function schoolPickPage(req, res, { status = 200, done = "" } = {}) {
  const a = req.web.account;
  if (!installation().schoolPickList || !(await isSelfSignedUp(pool, a.id))) {
    return message(res, { status: 404, title: "Not here", text: "Only pupils who made their own account can choose a school here." });
  }
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const pick = await myPick(pool, a.id);
  const q = String(req.query.q ?? "").trim().slice(0, 80);
  const found = q ? await searchDirectory(pool, q) : [];
  page(res, { title: "My school", status, body: `<article class="lg-doc">
<h1 class="lg-h1">My school (optional)</h1>
${done ? `<p class="kp-alert kp-alert-success" role="status">${esc(done)}</p>` : ""}
<p>You don't have to tell us. If you do, we may tell your school about the apps. We never contact you about it, and nobody else sees your choice.</p>
${pick ? `<p>Your school: <strong>${esc(pick.name)}</strong>${pick.town ? `, ${esc(pick.town)}` : ""}</p>
<form method="post" action="/account/school/remove">${csrf}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Remove my school</button></form>` : `<p>You haven't chosen a school.</p>`}
<h2>${pick ? "Choose a different school" : "Find your school"}</h2>
<form class="sa-filter" method="get" action="/account/school"><label class="kp-label" for="q">School name</label>
<input class="kp-input" id="q" name="q" type="search" value="${esc(q)}" maxlength="80" minlength="3" required>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
${q ? (found.length ? `<ul class="lg-picklist">${found.map((d) => `<li><form method="post" action="/account/school">${csrf}<input type="hidden" name="directory_id" value="${d.id}">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">${esc(d.name)}${d.town ? `, ${esc(d.town)}` : ""}</button></form></li>`).join("")}</ul>`
  : `<p>No school on the list matches "${esc(q)}". Type at least 3 letters of its name.</p>`) : ""}
<p><a href="/account">Back to my account</a></p></article>` });
}

web.get("/account/school", signedIn, (req, res) => schoolPickPage(req, res,
  { done: { saved: "Saved.", removed: "Removed. We no longer have a school for you." }[req.query.done] ?? "" }));

web.post("/account/school", signedIn, async (req, res) => {
  const id = String(req.body?.directory_id ?? "");
  if (!UUID.test(id)) return schoolPickPage(req, res, { status: 400 });
  try {
    await tx((db) => pickSchool(db, req.web.account.id, id));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Couldn't save that", text: e.message, link: { href: "/account/school", label: "Back" } });
    throw e;
  }
  res.redirect(303, "/account/school?done=saved");
});

web.post("/account/school/remove", signedIn, async (req, res) => {
  try {
    await tx((db) => removePick(db, req.web.account.id));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Couldn't do that", text: e.message, link: { href: "/account", label: "Back" } });
    throw e;
  }
  res.redirect(303, "/account/school?done=removed");
});

/**
 * Pupils waiting to join classes this account may decide on: the classes it
 * teaches, and every class at a school where it is a school admin (the same
 * rule as the apps' join-requests API, capacityForClass).
 */
async function joinRequestsFor(account) {
  const people = (await pool.query(`select id from person where account_id = $1 and status = 'active'`, [account.id])).rows;
  const out = [];
  for (const p of people) {
    const caps = await capsFor(pool, p.id);
    if (!caps.some((c) => c.r === "teacher" || c.r === "school_admin")) continue;
    const rows = (await pool.query(
      `select c.id as class_id, c.school_id, c.code, c.name as class_name, s.name as school_name,
              cm.person_id, pp.given_name, pp.family_name, pa.username, cm.joined_at as asked_at
         from class_member cm join class c on c.id = cm.class_id join school s on s.id = c.school_id
         join person pp on pp.id = cm.person_id join account pa on pa.id = pp.account_id
        where c.group_id = (select group_id from person where id = $1) and c.status = 'active'
          and cm.role = 'pupil' and cm.status = 'pending'
        order by s.name, c.code, c.name, cm.joined_at`, [p.id])).rows;
    out.push(...rows.filter((r) => capacityForClass(caps, { id: r.class_id, school_id: r.school_id })));
  }
  return out;
}

web.get("/account/join-requests", signedIn, async (req, res) => {
  const rows = await joinRequestsFor(req.web.account);
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const done = { approved: "Let in.", rejected: "Turned down." }[req.query.done];
  const byClass = new Map();
  for (const r of rows) {
    if (!byClass.has(r.class_id)) byClass.set(r.class_id, { ...r, pupils: [] });
    byClass.get(r.class_id).pupils.push(r);
  }
  page(res, { title: "Pupils waiting to join", body: `<article class="lg-doc">
<p class="lg-small"><a href="/account">My account</a></p>
<h1 class="lg-h1">Pupils waiting to join</h1>
${done ? `<p class="kp-alert kp-alert-success" role="status">${esc(done)}</p>` : ""}
<p>Pupils who open your class link, or type its code, wait here until you let them in. Check you know each one first.</p>
${byClass.size ? [...byClass.values()].map((c) => `<h2>${esc(c.code ? `${c.code} · ${c.class_name}` : c.class_name)} <span class="lg-small">${esc(c.school_name)}</span></h2>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Pupil</th><th scope="col">Asked</th><th scope="col"></th></tr></thead><tbody>
${c.pupils.map((p) => `<tr><td>${esc([p.given_name, p.family_name].filter(Boolean).join(" ") || (p.username ? `Username: ${p.username}` : "No name given"))}</td><td>${p.asked_at ? esc(new Date(p.asked_at).toISOString().slice(0, 10)) : ""}</td>
<td>${["approve", "reject"].map((v) => `<form class="jr-form" method="post" action="/account/join-requests/${c.class_id}/${p.person_id}">${csrf}<input type="hidden" name="decision" value="${v}">
<button class="kp-btn ${v === "approve" ? "kp-primary" : "kp-secondary"} sa-small-btn" type="submit">${v === "approve" ? "Let in" : "Turn down"}</button></form>`).join(" ")}</td></tr>`).join("")}
</tbody></table></div>`).join("") : "<p>Nobody is waiting.</p>"}
</article>` });
});

web.post("/account/join-requests/:classId/:personId", signedIn, async (req, res) => {
  const ok = /^[0-9a-f-]{36}$/i;
  if (!ok.test(req.params.classId) || !ok.test(req.params.personId)) return message(res, { status: 404, title: "Not found", text: "No such request." });
  const cls = (await pool.query(`select school_id from class where id = $1`, [req.params.classId])).rows[0];
  const ctx = cls ? await ctxFor(req.web.account, cls.school_id) : null;
  if (!ctx) return message(res, { status: 403, title: "Not your class", text: "Only the class's teachers or a school admin can decide." });
  const approve = req.body.decision === "approve";
  try {
    await tx((db) => decideJoin(db, { ctx: { ...ctx, aud: "ums" }, classId: req.params.classId, personId: req.params.personId, approve }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not done", text: e.message, link: { href: "/account/join-requests", label: "Back" } });
    throw e;
  }
  res.redirect(303, `/account/join-requests?done=${approve ? "approved" : "rejected"}`);
});

/** One line for a school's status: rollout, verification and data agreement. */
export function schoolStatus(s) {
  const pilotOn = s.rollout === "pilot" && (!s.pilot_until || day(s.pilot_until) >= riyadhToday());
  const rollout = pilotOn ? `Pilot${s.pilot_until ? ` until ${longDay(s.pilot_until)}` : ""}`
    : s.rollout === "pilot" ? `Pilot ended ${longDay(s.pilot_until)}` : "School-wide";
  const verified = { verified: "verified", unverified: "not verified yet", rejected: "not verified" }[s.verification] ?? s.verification;
  const st = s.data?.state;
  const agreement = st === "active" ? `data agreement in force${s.data.agreement?.is_interim ? " (interim)" : ""}`
    : st === "read_only" ? `data agreement ended, read-only until ${day(s.data.read_only_until)}`
    : st === "expired" ? "data agreement ended, data due for deletion"
    : st === "pilot" ? "no data agreement yet (not needed during the pilot)" : "no data agreement yet";
  return `${rollout} · ${verified} · ${agreement}`;
}

// --- school admin ----------------------------------------------------------------

async function schoolPageAccess(req, res) {
  if (!UUID.test(req.params.id)) { message(res, { status: 404, title: "Not found", text: "No such school." }); return null; }
  const ctx = await ctxFor(req.web.account, req.params.id);
  const access = ctx ? await schoolAccess(pool, ctx, req.params.id).catch(() => null) : null;
  if (!access || access.role !== "admin") {
    message(res, { status: 403, title: "School admins only", text: "Only the school's admins can open this page.", link: { href: "/account", label: "My account" } });
    return null;
  }
  return { ctx, ...access };
}

/**
 * "Classes each app covers" (Leroy, Dec 6 2026): one grid, classes in rows and
 * switched-on apps in columns, a tick per class and app. One form saves every
 * app; each column can also be cleared back to the app's own rule.
 * Checkbox values are "<app>:<class id>"; see coverPlan for the save.
 */
export function classChoiceSection(school, apps, classes, csrf, action = `/school/${school.id}/licensed-classes`) {
  if (!apps.length) return "";
  const label = (c) => (c.code ? `${c.code}${c.name && c.name !== c.code ? ` · ${c.name}` : ""}` : c.name ?? "");
  const capped = (a) => a.limit !== null && a.limit !== undefined;
  const on = new Map(apps.map((a) => [a.app, new Set(a.class_ids)]));
  const status = (a) => (a.chosen ? `${on.get(a.app).size}${capped(a) ? ` of ${a.limit}` : ""} chosen` : capped(a) ? `up to ${a.limit}, none chosen` : "every class (none chosen)");
  return `<h2 id="classes">Classes each app covers</h2>
<p>Tick the classes each app covers. An app with nothing chosen uses its own rule: for most apps every class, and for an app with a class limit, its oldest classes. When an app has classes chosen, other classes keep their work but take no new work in it.</p>
<form method="post" action="${esc(action)}" data-class-grid data-tick-url="${esc(action)}/tick">${csrf}
${apps.map((a) => `<input type="hidden" name="apps" value="${esc(a.app)}">`).join("")}
<div class="ct-tools" hidden>
<div class="kp-field"><label class="kp-label" for="ct-filter">Find a class</label><input class="kp-input" id="ct-filter" name="ct-filter" type="search" placeholder="e.g. DT or 26-10" autocomplete="off" form="ct-none"></div>
<div class="kp-field"><label class="kp-label" for="ct-sort">Sort and show</label><select class="kp-input" id="ct-sort" name="ct-sort" form="ct-none">
<option value="az">Class A to Z</option><option value="za">Class Z to A</option><option value="covered">Covered first</option><option value="covered-only">Covered by any app</option></select></div>
</div>
<p class="ct-status lg-small" aria-live="polite"><span class="ct-shown"></span></p>
<div class="lg-tablewrap"><table class="ct-grid"><thead><tr><th scope="col">Class</th>
${apps.map((a) => `<th scope="col" class="ct-app" data-app="${esc(a.app)}"${capped(a) ? ` data-limit="${a.limit}"` : ""}><span class="ct-appname">${esc(a.name)}</span>
<span class="lg-small ct-count" data-app="${esc(a.app)}">${esc(status(a))}</span>${a.chosen ? `<br><button class="kp-btn kp-secondary sa-small-btn" type="submit" name="reset" value="${esc(a.app)}" title="Go back to ${esc(a.name)}'s own rule">Clear</button>` : ""}</th>`).join("")}
</tr></thead><tbody>
${classes.map((c) => `<tr data-label="${esc(label(c))}"><th scope="row">${esc(label(c))}</th>
${apps.map((a) => `<td class="ct-cell"><input type="checkbox" name="cover" value="${esc(a.app)}:${c.id}" data-app="${esc(a.app)}" aria-label="${esc(a.name)} covers ${esc(c.code ?? c.name)}"${on.get(a.app).has(c.id) ? " checked" : ""}></td>`).join("")}</tr>`).join("")}
</tbody></table></div>
<p class="lg-small">Classes hidden by the filter keep their ticks when you save. An app with no ticks and nothing chosen keeps its own rule.</p>
<p class="ct-saved lg-small" aria-live="polite" hidden>Each tick is saved as soon as you change it.</p>
<button class="kp-btn kp-primary lg-inline-btn ct-save" type="submit">Save classes</button></form>
`;
}

/**
 * What the grid form changes: per app, the ticked classes, or null to clear.
 * Apps whose ticks match what is saved are left alone, and so is an app with
 * nothing chosen and no ticks. Refuses the whole save if an app goes over its
 * class limit, before anything is written.
 */
export function coverPlan(apps, body) {
  const shown = new Set([body?.apps ?? []].flat().map(String));
  const picks = new Map();
  for (const v of [body?.cover ?? []].flat().map(String)) {
    const i = v.lastIndexOf(":");
    if (i < 1) continue;
    const app = v.slice(0, i);
    if (!picks.has(app)) picks.set(app, []);
    picks.get(app).push(v.slice(i + 1));
  }
  const reset = typeof body?.reset === "string" && body.reset ? body.reset : null;
  if (reset) {
    const a = apps.find((x) => x.app === reset);
    return a ? { changes: [{ app: a.app, name: a.name, class_ids: null }] } : { error: "That app is not switched on at this school." };
  }
  const changes = [];
  for (const a of apps) {
    if (!shown.has(a.app)) continue;
    const want = [...new Set(picks.get(a.app) ?? [])];
    if (!a.chosen && !want.length) continue;
    const have = new Set(a.class_ids);
    if (a.chosen && want.length === have.size && want.every((id) => have.has(id))) continue;
    if (a.limit !== null && a.limit !== undefined && want.length > a.limit) {
      return { error: `${a.name} can cover ${a.limit} classes, and ${want.length} are ticked. Untick some, then save again. Nothing was saved.` };
    }
    changes.push({ app: a.app, name: a.name, class_ids: want });
  }
  return { changes };
}

const STATE_TEXT = {
  active: "In force.",
  none: "Not signed yet. Pupils can't use the apps until a school admin signs it.",
  pilot: "Not signed yet. During the pilot, all classes can use the apps without it. After the pilot, a school admin must sign it.",
  read_only: "Ended. The school's data is read-only, and you can export it. It will be deleted on the date below unless the school signs again.",
  expired: "Ended over 12 months ago. The data is due for deletion.",
};

// The school admin page is in sections (Leroy, Dec 19 2026): ?section=<key>, listed
// in the left menu under the school. Each section is its own page load, so it
// works without scripts, and each change comes back to its section.
const SCHOOL_SECTIONS = [["overview", "Overview"], ["agreement", "Data agreement"], ["apps", "Apps"], ["pupil-data", "Pupil data"], ["pupil-rules", "Rules for each role"], ["pupil-groups", "Field groups"], ["pupil-fields", "Additional fields"], ["year-leaders", "Year leaders"], ["settings", "Privacy and parents"], ["parents", "Parents"], ["emails", "Pupil emails"], ["breach", "Breach contact"], ["classes", "Classes each app covers"], ["roles", "Roles"], ["export", "Export"]];
/** Which section a "done" message belongs to, for links that name only the message. */
const DONE_SECTION = { export_sent: "export", signed: "agreement", ended: "agreement", apps: "apps", classes: "classes", role_added: "roles", role_renamed: "roles", role_archived: "roles", role_restored: "roles", access_mode: "pupil-data", access_app: "pupil-data", access_rules: "pupil-rules", access_groups: "pupil-groups", field_saved: "pupil-fields", field_matrix: "pupil-fields", field_removed: "pupil-fields", year_leader: "year-leaders", settings: "settings", breach: "breach", link_removed: "parents", code_cancelled: "parents", email: "emails" };
const schoolHref = (school, section, done) => `/school/${school.id}?section=${section}${done ? `&done=${done}` : ""}`;

web.get("/school/:id", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const { school } = acc;
  const ag = await agreementView(pool, school.group_id);
  const apps = await schoolApps(pool, school.id);
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const v = currentAgreementVersion();
  const limited = await classChoiceApps(pool, school);
  const roleList = await schoolRoleList(pool, school.id);
  const rules = await accessSettings(pool, school.id);
  const settings = await schoolSettings(pool, school.id);
  const breach = await breachContact(pool, school.id);
  const sections = SCHOOL_SECTIONS.filter(([k]) => (k !== "classes" || limited.length) && (k !== "emails" || settings.values.join_ask_email));
  const keys = new Set(sections.map(([k]) => k));
  const wanted = String(req.query.section ?? DONE_SECTION[req.query.done] ?? "overview");
  const section = keys.has(wanted) ? wanted : "overview";
  const classes = section === "classes" ? await schoolClasses(pool, school.id) : [];
  const parents = section === "parents" ? { ...(await schoolParentLinks(pool, school.id)), q: String(req.query.q ?? ""), found: await findPupils(pool, school.id, req.query.q) } : null;
  const done = { export_sent: `We emailed a link to ${String(req.query.to ?? "your school address").slice(0, 80)}. It works once, for 24 hours, after you sign in with your authenticator app code.`,
    signed: "Thank you. The data agreement is signed.", ended: "The data agreement has ended.", apps: "Saved.", role_added: "Role added.", role_renamed: "Role renamed.", role_archived: "Role archived.", role_restored: "Role restored.", classes: "Saved. The app picks up the change within a few minutes.",
    access_mode: "Saved. Apps follow the new setting from their next call.", access_app: "Saved. The app gets only what you approved from its next call.",
    access_rules: "Rules saved. Apps follow them from their next call.", access_groups: "Field groups saved.", field_saved: "Field saved.", field_matrix: "Saved. Apps follow it from their next call.", field_removed: "Field removed, with every pupil's value of it.", year_leader: "Year leaders saved.",
    settings: "Saved. Apps follow the new settings from their next call.", breach: "Saved.",
    link_removed: "Link removed. That parent no longer sees the child.", code_cancelled: "Code cancelled. It no longer works.", email: "Saved. The pupil's email address is up to date.",
    }[req.query.done];
  const status = schoolStatus({ ...school, data: await agreementState(pool, school.group_id) });
  const on = apps.filter((a) => a.enabled);
  const href = (k) => schoolHref(school, k);

  const BODY = {
    overview: () => `<p>Everything ${esc(school.name)}'s school admins look after. Open a part to see it in full and change it.</p>
${school.verification !== "verified" ? `<p class="lg-small">mr-salih.org checks the school's website and an email on its own domain.</p>` : ""}
${school.rollout === "pilot" ? `<h2>Pilot</h2>
<p>${esc(school.name)} is running a pilot${school.pilot_until ? ` until ${esc(longDay(school.pilot_until))}` : ""}. All classes can use the apps as normal during the pilot. After the pilot, the school needs to be verified and to sign the data agreement, and then it carries on as before.</p>` : ""}
<div class="adm-cards">
<a class="adm-card" href="${href("agreement")}"><strong>Data agreement</strong><span>${esc(STATE_TEXT[ag.state])}</span>${ag.needs_new_version ? `<span><strong>A new version is ready to sign.</strong></span>` : ""}</a>
<a class="adm-card" href="${href("pupil-data")}"><strong>Pupil data</strong><span>Rules are ${esc({ off: "off", shadow: "being tried out", on: "on" }[rules.mode] ?? rules.mode)}.${rules.apps.some((x) => x.waiting) ? " <strong>An app is waiting for your approval.</strong>" : ""}</span></a>
<a class="adm-card" href="${href("settings")}"><strong>Privacy and parents</strong><span>${esc(settingsSummary(settings.values))}</span></a>
<a class="adm-card" href="${href("breach")}"><strong>Breach contact</strong><span>${esc(breachSummary(breach))}</span></a>
<a class="adm-card" href="${href("parents")}"><strong>Parents</strong><span>Give a parent a single-use code to link to their child, and see or remove links.</span></a>
<a class="adm-card" href="${href("apps")}"><strong>Apps</strong><span>${on.length ? `${on.length} switched on: ${esc(on.map((a) => a.name).join(", "))}` : "No apps switched on yet."}</span></a>
${keys.has("classes") ? `<a class="adm-card" href="${href("classes")}"><strong>Classes each app covers</strong><span>Choose which classes ${esc(limited.map((a) => a.name).join(", "))} cover${limited.length === 1 ? "s" : ""}.</span></a>` : ""}
<a class="adm-card" href="${href("roles")}"><strong>Roles</strong><span>${roleList.filter((x) => !x.archived).length} roles in use: ${esc(roleList.filter((x) => !x.archived).map((x) => x.label).join(", "))}.</span></a>
<a class="adm-card" href="${href("export")}"><strong>Export</strong><span>Get a link by email to download everything UMS keeps about the school.</span></a>
</div>`,

    agreement: () => `<h2>Data agreement</h2>
<p><strong>${esc(STATE_TEXT[ag.state])}</strong>${ag.read_only_until ? ` Read-only until ${day(ag.read_only_until)}.` : ""}</p>
${ag.current ? `<p>Version ${esc(ag.current.version)}${ag.current.is_interim ? " (interim)" : ""}, signed ${day(ag.current.signed_at)} by the ${esc(ag.current.signer_role)}.</p>` : ""}
${ag.needs_new_version ? `<p class="kp-alert kp-alert-warning">A new version of the agreement is ready. Please read and sign it.</p>` : ""}
${ag.state !== "active" || ag.needs_new_version ? `
<p>Read the <a href="/legal/school-agreement" target="_blank" rel="noopener">School Data Agreement</a> (version ${esc(v)}).${isPlaceholderVersion(v) ? " <strong>This version is a placeholder: signing it makes an interim agreement.</strong>" : ""}</p>
<form class="kp-form" method="post" action="/school/${school.id}/agreement">${csrf}<input type="hidden" name="version" value="${esc(v)}">
<div class="kp-field"><label class="kp-label" for="name">Your full name</label><input class="kp-input" id="name" name="name" required minlength="3" maxlength="120" autocomplete="name"></div>
<div class="kp-field"><label class="kp-label" for="role">Your role at the school</label><input class="kp-input" id="role" name="role" required maxlength="80" placeholder="Principal"></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="authorised" value="yes" required><span>I am authorised to sign for ${esc(school.name)}, and I agree to this data agreement for the school.</span></label>
<button class="kp-btn kp-primary" type="submit">Sign the agreement</button></form>` : `
<details><summary>End the agreement</summary>
<p>When it ends, the school's data is read-only for 12 months, then deleted. Pupils can still download their own work in that time. Signing again in the 12 months brings everything back.</p>
<form class="kp-form" method="post" action="/school/${school.id}/agreement/end">${csrf}
<div class="kp-field"><label class="kp-label" for="confirm">Type the school's name to confirm</label><input class="kp-input" id="confirm" name="confirm" required></div>
<div class="kp-field"><label class="kp-label" for="reason">Why (optional)</label><input class="kp-input" id="reason" name="reason" maxlength="300"></div>
<button class="kp-btn kp-secondary" type="submit">End the agreement</button></form></details>`}
${ag.history.length > 1 ? `<h3>Earlier agreements</h3><ul>${ag.history.slice(ag.current ? 1 : 0).map((h) => `<li>Version ${esc(h.version)}, signed ${day(h.signed_at)}${h.ended_at ? `, ended ${day(h.ended_at)}` : ""}</li>`).join("")}</ul>` : ""}`,

    apps: () => `<h2>Apps</h2>
<p>Teachers and pupils see only the apps you switch on. Each app is on mr-salih.org's approved list.</p>
<form method="post" action="/school/${school.id}/apps">${csrf}
<div class="lg-tablewrap"><table><thead><tr><th scope="col">On</th><th scope="col">App</th><th scope="col">Purpose</th><th scope="col">Data used</th></tr></thead><tbody>
${apps.map((a) => `<tr><td><input type="checkbox" name="app" value="${esc(a.app)}" aria-label="${esc(a.name)}"${a.enabled ? " checked" : ""}></td><td>${esc(a.name)}</td><td>${esc(a.purpose ?? "[not written yet]")}</td><td>${esc(a.data_used ?? "[not written yet]")}</td></tr>`).join("")}
</tbody></table></div>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save apps</button>
<a href="/school/${school.id}/apps.csv">Download the list (CSV)</a></form>`,

    "pupil-data": async () => pupilDataSection(school, rules, csrf, await additionalFields(pool, school.id)),
    "pupil-rules": () => rulesSection(school, rules, roleList, csrf),
    "pupil-groups": () => groupsSection(school, rules, csrf, ICON),
    "pupil-fields": async () => fieldsSection(school, rules, { fields: await additionalFields(pool, school.id), roles: await fieldRoles(pool, school.id), subjects: await schoolSubjects(pool, school.id) }, csrf, ICON),
    "year-leaders": async () => yearLeadersSection(school, { leaders: await yearLeaders(pool, school.id), choices: await yearLeaderChoices(pool, school.id),
      inUse: roleList.some((x) => x.role === "year_leader" && !x.archived) }, csrf),

    settings: () => settingsSection(school, settings.values, csrf),

    breach: async () => breachSection(school, breach, await breachContactChoices(pool, school.id), csrf),
    parents: () => parentsSection(school, parents, csrf),
    emails: async () => emailsSection(school, { q: String(req.query.q ?? ""), found: await findPupilEmails(pool, school.id, req.query.q) }, csrf),

    classes: () => classChoiceSection(school, limited, classes, csrf),

    roles: () => `<h2 id="roles">Roles</h2>
<p>The roles people can have at ${esc(school.name)}. Rename a role to your school's own name (apps still see the same role). Archive a role to take it away from everyone here who has it: you see what will change first. Restoring a role gives it back to no one. School admin is always in use.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">Active people</th><th scope="col"><span class="sa-sr">Archive or restore</span></th></tr></thead><tbody>
${roleList.map((x) => `<tr><td><form class="sa-rename" method="post" action="/school/${school.id}/roles/${esc(x.role)}/rename">${csrf}
<label class="sa-sr" for="rn_${esc(x.role)}">Name for ${esc(x.label)}</label><input class="kp-input" id="rn_${esc(x.role)}" name="label" value="${esc(x.label)}" maxlength="60"${x.standard ? "" : " required"}>
<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="Save the name for ${esc(x.label)}" title="Save the name">${ICON.check}</button></form></td>
<td>${x.archived ? "Archived" : "In use"}${x.standard ? "" : " (added by the school)"}</td><td>${x.active_members}</td>
<td>${x.always_on ? "" : `<form method="post" action="/school/${school.id}/roles/${esc(x.role)}/${x.archived ? "restore" : "archive"}">${csrf}
<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="${x.archived ? "Restore" : "Archive"} the ${esc(x.label)} role" title="${x.archived ? "Restore" : "Archive"}">${x.archived ? ICON.unarchive : ICON.archive}</button></form>`}</td></tr>`).join("")}
</tbody></table></div>
<form class="sa-filter" method="post" action="/school/${school.id}/roles/add">${csrf}
<label class="kp-label" for="role_new">Add a role (staff, no classes)</label><input class="kp-input" id="role_new" name="label" required maxlength="60" placeholder="Exams officer">
<button class="kp-btn kp-primary sa-icon-btn" type="submit" aria-label="Add the role" title="Add the role">${ICON.plus}</button></form>`,

    export: () => `<h2>Export</h2>
<p>Export everything UMS keeps about ${esc(school.name)}: people, classes, memberships, agreements and activity, as JSON. Work kept in each app is exported from that app.</p>
<p>We email you a link that works once, for 24 hours. To open it you sign in again with your password and an authenticator app code (you can set one up then). Every export that is downloaded is emailed to all of the school's admins.</p>
<form method="post" action="/school/${school.id}/exports">${csrf}<button class="kp-btn kp-primary lg-inline-btn" type="submit">Email me an export link</button></form>`,
  };

  page(res, { title: school.name, wide: true, sub: sections.map(([k, label]) => ({ href: href(k), label, current: k === section })), subLabel: `${school.name}: sections`,
    body: `<article class="lg-doc">
<h1 class="lg-h1">${esc(school.name)}</h1>
${statusBadges(status)}
<p class="sa-sr">Status: ${esc(status)}</p>
${done ? `<p class="kp-alert kp-alert-success" role="status">${esc(done)}</p>` : ""}
${await BODY[section]()}
</article>` });
});

// --- school settings and breach contact (GDPR rules 5, 8, 11, 16; src/schoolsettings.js) ---------

const PART_TITLE = { pupils: ["Pupils", "Every pupil at the school gets these. Pupils can't change them. They start at the most private setting."],
  parents: ["Parents", "Parents link to a pupil only with a single-use code the school gives them."],
  data_use: ["How mr-salih.org may use the school's data", "Anonymised use is on unless you switch it off. Use that names the school needs you to switch it on."],
  join: ["Joining a class", "A pupil who opens a class link or types a class code makes an account with a username and a password. Ask for more only if the school needs it."] };

function settingsSummary(v) {
  const pupils = ["leaderboards", "rankings", "sharing"].filter((k) => v[k]).length;
  return `${pupils ? `${pupils} of 3 pupil features on` : "Leaderboards, rankings and sharing off"}. Parent access ${v.parent_access ? "on" : "off"}.`;
}

function breachSummary(b) {
  const who = b.contact === "person" ? (b.people[0]?.name ?? "a member of staff") : b.people.length ? "The school admins" : "No school admin yet";
  return `${who}, by ${b.method === "email_and_phone" ? "email and phone" : "email"}.`;
}

/** The school page's "Privacy and parents" section: one checkbox per setting, saved together. */
export function settingsSection(school, v, csrf) {
  const parts = ["pupils", "parents", "join", "data_use"];
  return `<h2 id="settings">Privacy and parents</h2>
<p>How the apps treat ${esc(school.name)}'s pupils and parents, and how mr-salih.org may use the school's data. Apps follow these from their next call.</p>
<form class="kp-form" method="post" action="/school/${school.id}/settings">${csrf}
${parts.map((p) => `<fieldset class="kp-field" data-settings-part="${p}"><legend class="kp-label">${esc(PART_TITLE[p][0])}</legend>
<p class="lg-small">${esc(PART_TITLE[p][1])}</p>
${SETTINGS.filter((x) => x.part === p).map((x) => `<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="on" value="${x.key}"${v[x.key] ? " checked" : ""}>
<span><strong>${esc(x.label)}</strong>${x.default ? " (on to start with)" : ""}. ${esc(x.help)}</span></label>`).join("\n")}
</fieldset>`).join("\n")}
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save</button></form>`;
}

/** The school page's "Breach contact" section. */
export function breachSection(school, b, choices, csrf) {
  const who = b.people.map((p) => `${p.given_name ?? ""} ${p.family_name ?? ""}`.trim() || p.name);
  return `<h2 id="breach">Breach contact</h2>
<p>If ${esc(school.name)}'s data is ever in a data breach, mr-salih.org tells this contact within 24 hours of finding it. Until you choose someone, it is every school admin.</p>
${facts([["Contact", b.contact === "person" ? esc(who[0]) : `The school admins${who.length ? `: ${esc(who.join(", "))}` : " (there are none yet)"}`],
  b.chosen_has_left && ["Note", "<strong>The person you chose is no longer active staff, so the school admins are the contact. Choose again.</strong>"],
  ["Also email", b.extra_email ? esc(b.extra_email) : "No one else"],
  ["Alert by", b.method === "email_and_phone" ? `Email and a phone call to ${esc(b.phone)}` : "Email"]])}
<form class="kp-form" method="post" action="/school/${school.id}/breach-contact">${csrf}
<div class="kp-field"><label class="kp-label" for="breach_person">Contact</label><select class="kp-input" id="breach_person" name="person_id">
<option value=""${b.contact === "school_admins" ? " selected" : ""}>The school admins</option>
${choices.map((c) => `<option value="${esc(c.person_id)}"${b.person_id === c.person_id ? " selected" : ""}>${esc(`${c.given_name ?? ""} ${c.family_name ?? ""}`.trim() || c.name)} (${esc(c.role_label)})</option>`).join("")}
</select></div>
<div class="kp-field"><label class="kp-label" for="breach_email">Also email (optional, for example your data protection officer)</label>
<input class="kp-input" id="breach_email" name="extra_email" type="email" maxlength="200" value="${esc(b.extra_email ?? "")}"${school.email_domain ? ` placeholder="dpo@${esc(school.email_domain)}"` : ""}>
${school.email_domain ? `<p class="lg-small">It must be an address on ${esc(school.email_domain)}.</p>` : ""}</div>
<fieldset class="kp-field"><legend class="kp-label">Alert by</legend>
<label class="kp-check"><input type="radio" name="method" value="email"${b.method === "email" ? " checked" : ""}><span>Email</span></label>
<label class="kp-check"><input type="radio" name="method" value="email_and_phone"${b.method === "email_and_phone" ? " checked" : ""}><span>Email and a phone call</span></label></fieldset>
<div class="kp-field"><label class="kp-label" for="breach_phone">Phone number (needed for a phone call)</label>
<input class="kp-input" id="breach_phone" name="phone" type="tel" maxlength="24" value="${esc(b.phone ?? "")}" autocomplete="off"></div>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save</button></form>`;
}

/** A confirm page before something is deleted. Returns "asked", so schoolChange leaves the answer to it. */
function askFirst(req, res, { title, lines, action, button, back }) {
  page(res, { title, body: `<article class="lg-doc"><h1 class="lg-h1">${esc(title)}</h1>
${lines.map((l) => `<p>${esc(l)}</p>`).join("")}
<form method="post" action="${esc(action)}"><input type="hidden" name="csrf" value="${esc(req.web.csrf)}"><input type="hidden" name="confirm" value="yes">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">${esc(button)}</button>
<a class="kp-btn kp-secondary lg-inline-btn" href="${esc(back)}">Cancel</a></form></article>` });
  return "asked";
}

async function schoolChange(req, res, section, run, done) {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const actor = { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" };
  try {
    if ((await tx((db) => run(db, acc.school, actor))) === "asked") return;
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: { href: schoolHref(acc.school, section), label: "Back" } });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, section, done));
}

/** Every setting is on the form; a ticked box is on, an unticked one off. */
web.post("/school/:id/settings", signedIn, (req, res) => schoolChange(req, res, "settings", (db, school, actor) => {
  const on = new Set([req.body?.on ?? []].flat().map(String));
  return setSchoolSettings(db, { schoolId: school.id, values: Object.fromEntries(SETTINGS.map((x) => [x.key, on.has(x.key)])), actor });
}, "settings"));

web.post("/school/:id/breach-contact", signedIn, (req, res) => schoolChange(req, res, "breach", (db, school, actor) => {
  const pid = String(req.body?.person_id ?? "");
  if (pid && !UUID.test(pid)) throw Object.assign(new Error("Choose a contact from the list"), { status: 400 });
  return setBreachContact(db, { schoolId: school.id, personId: pid || null, extraEmail: req.body?.extra_email, method: String(req.body?.method ?? "email"), phone: req.body?.phone, actor });
}, "breach"));

// --- pupil data access rules (Leroy, Dec 17-19 2026; src/access.js) -----------------------------

const MODE_TEXT = {
  off: "Off: apps get pupils' details as before the rules.",
  shadow: "Trying out: apps get pupils' details as before, and UMS notes (ids only) where the rules would give less.",
  on: "On: apps get only what the rules below and your approval for the app allow. Everything else shows as restricted.",
};

/** The school page's "Pupil data" section: the switch, each app's request and approval, the rules. */
export function pupilDataSection(school, a, csrf, additional = []) {
  const groupLabel = new Map(a.field_groups.map((g) => [g.key, g.label]));
  const fieldLabel = new Map(a.fields.map((f) => [f.key, f.label]));
  const own = (secure) => additional.filter((f) => f.secure === secure).map((f) => f.label).join(", ");
  const fieldsOf = (k) => (k === ADDITIONAL ? own(false) || "none added yet" : [(a.field_groups.find((g) => g.key === k)?.fields ?? []).map((f) => fieldLabel.get(f) ?? f).join(", "), k === "sensitive" && own(true)].filter(Boolean).join(", ") || "no fields yet");
  const acts = (list) => list.map((x) => ACTION_WORD[x]).join(", ");
  const asking = a.apps.filter((x) => x.requested.length);
  return `<h2 id="pupil-data">Pupil data</h2>
<p>Which of your pupils' details each person can see or change, and what each app may use. A person gets only what the rules for their roles allow, and only through an app you have approved for it.</p>
<form class="kp-form" method="post" action="/school/${school.id}/access/mode">${csrf}
<fieldset class="kp-field"><legend class="kp-label">Rules</legend>
${["off", "shadow", "on"].map((m) => `<label class="kp-check"><input type="radio" name="mode" value="${m}"${a.mode === m ? " checked" : ""}><span>${esc(MODE_TEXT[m])}</span></label>`).join("")}
</fieldset><button class="kp-btn kp-primary lg-inline-btn" type="submit">Save</button></form>
<h3>What apps may use</h3>
${asking.length ? `<p>Tick what you allow each app. An app never gets more than it asked for, and anything new it asks for waits here for you.</p>
${asking.map((x) => {
  const ok = new Map(x.approved.map((p) => [p.field_group, new Set(p.actions)]));
  return `<form method="post" action="/school/${school.id}/access/apps/${esc(x.code)}" data-app-approval="${esc(x.code)}">${csrf}
<h4>${esc(x.name)}${x.waiting ? ` <strong class="lg-small">(waiting for your approval)</strong>` : ""}</h4>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Details</th><th scope="col">Fields</th><th scope="col">Allow</th></tr></thead><tbody>
${x.requested.map((r) => `<tr><td>${esc(groupLabel.get(r.field_group) ?? r.field_group)}</td><td>${esc(fieldsOf(r.field_group))}</td><td>
${r.actions.map((act) => `<label class="kp-check"><input type="checkbox" name="allow" value="${esc(r.field_group)}:${act}"${ok.get(r.field_group)?.has(act) ? " checked" : ""}><span>${esc(ACTION_WORD[act])}</span></label>`).join(" ")}
</td></tr>`).join("")}
</tbody></table></div>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save for ${esc(x.name)}</button></form>`;
}).join("")}` : `<p>No app has asked for pupils' details yet.</p>`}
<details><summary>The rules for each role</summary>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Role</th><th scope="col">Which pupils</th><th scope="col">Details</th><th scope="col">Can</th></tr></thead><tbody>
${a.rules.map((r) => `<tr><td>${esc(r.role_label)}</td><td>${esc(REACH_TEXT[r.reach] ?? r.reach)}</td><td>${esc(groupLabel.get(r.field_group) ?? r.field_group)} <span class="lg-small">(${esc(fieldsOf(r.field_group))})</span></td><td>${esc(acts(r.actions))}</td></tr>`).join("") || `<tr><td colspan="4">No rules: nobody gets any pupil details while the rules are on.</td></tr>`}
</tbody></table></div>
<p class="lg-small">Details in no rule are restricted for everyone. Change them under <a href="${schoolHref(school, "pupil-rules")}">Rules for each role</a>.</p></details>`;
}

async function accessChange(req, res, run, done) {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const actor = { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" };
  try {
    await tx((db) => run(db, acc.school, actor));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: { href: schoolHref(acc.school, "pupil-data"), label: "Back" } });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "pupil-data", done));
}

web.post("/school/:id/access/mode", signedIn, (req, res) => accessChange(req, res,
  (db, school, actor) => setAccessMode(db, { schoolId: school.id, mode: String(req.body?.mode ?? ""), actor }), "access_mode"));

/** Checkbox values are "<field group>:<action>"; unticked = not allowed. */
web.post("/school/:id/access/apps/:code", signedIn, (req, res) => accessChange(req, res, (db, school, actor) => {
  const by = new Map();
  for (const v of [req.body?.allow ?? []].flat().map(String)) {
    const [g, act] = v.split(":");
    if (!g || !ACTIONS.includes(act)) continue;
    if (!by.has(g)) by.set(g, []);
    by.get(g).push(act);
  }
  return approveAppScopes(db, { schoolId: school.id, appCode: req.params.code, scopes: [...by].map(([field_group, actions]) => ({ field_group, actions })), actor });
}, "access_app"));

const list = (v) => [v ?? []].flat().map(String);

/** One role's rules: `row` names the lines on the form ("<reach>|<group>"), `act` the ticks. Other rules stay as they are. */
web.post("/school/:id/access/rules/:role", signedIn, (req, res) => schoolChange(req, res, "pupil-rules", (db, school, actor) => changeAccessRules(db, { schoolId: school.id, actor,
  change: (rules) => {
    const shown = new Set(list(req.body?.row)), on = new Set(list(req.body?.act));
    return rules.map((r) => {
      const k = `${r.reach}|${r.field_group}`;
      return r.role === req.params.role && shown.has(k) ? { ...r, actions: ACTIONS.filter((a) => on.has(`${k}|${a}`)) } : r;
    }).filter((r) => r.actions.length);
  } }), "access_rules"));

/** Adds a rule, or adds these ticks to the same role's rule for the same pupils and details. */
web.post("/school/:id/access/rules", signedIn, (req, res) => schoolChange(req, res, "pupil-rules", (db, school, actor) => {
  const b = req.body ?? {}, actions = ACTIONS.filter((a) => list(b.act).includes(a));
  if (!actions.length) throw Object.assign(new Error("Tick at least one thing this role can do"), { status: 400 });
  return changeAccessRules(db, { schoolId: school.id, actor, change: (rules) => {
    const same = rules.find((r) => r.role === b.role && r.reach === b.reach && r.field_group === b.group);
    if (!same) return [...rules, { role: b.role, reach: b.reach, field_group: b.group, actions }];
    return rules.map((r) => (r === same ? { ...r, actions: [...new Set([...r.actions, ...actions])] } : r));
  } });
}, "access_rules"));

web.post("/school/:id/access/groups", signedIn, (req, res) => schoolChange(req, res, "pupil-groups",
  (db, school, actor) => addFieldGroup(db, { schoolId: school.id, label: req.body?.label, actor }), "access_groups"));
web.post("/school/:id/access/groups/:key", signedIn, (req, res) => schoolChange(req, res, "pupil-groups", async (db, school, actor) => {
  if (!(await accessSettings(db, school.id)).field_groups.some((g) => g.key === req.params.key)) throw Object.assign(new Error("No such field group"), { status: 404 });
  return setFieldGroup(db, { schoolId: school.id, key: req.params.key, label: req.body?.label, fields: list(req.body?.field), actor });
}, "access_groups"));
web.post("/school/:id/access/groups/:key/remove", signedIn, (req, res) => schoolChange(req, res, "pupil-groups", async (db, school, actor) => {
  const a = await accessSettings(db, school.id);
  const g = a.field_groups.find((x) => x.key === req.params.key);
  if (g && !g.standard && req.body?.confirm !== "yes") {
    const n = a.rules.filter((r) => r.field_group === g.key).length;
    return askFirst(req, res, { title: `Remove ${g.label}?`, lines: [`${n} rule${n === 1 ? "" : "s"} and any app approval for this group go with it. The details themselves stay.`],
      action: `/school/${school.id}/access/groups/${g.key}/remove`, button: "Remove it", back: schoolHref(school, "pupil-groups") });
  }
  return removeFieldGroup(db, { schoolId: school.id, key: req.params.key, actor });
}, "access_groups"));

/** The matrix on the form: cells named "<field key>:<role>" (new for a field being added), each none, read or write. */
export function readMatrix(body) {
  const out = {};
  for (const [name, v] of Object.entries(body ?? {})) {
    const m = /^(new|own_[0-9a-f]{12}):([a-z0-9_]+)$/.exec(name);
    if (!m) continue;
    out[m[1]] ??= [];
    if (v === "read" || v === "write") out[m[1]].push({ role: m[2], write: v === "write" });
  }
  return out;
}
const fieldBody = (b) => ({ label: b?.label, purpose: b?.purpose, subject: b?.subject });
web.post("/school/:id/access/fields", signedIn, (req, res) => schoolChange(req, res, "pupil-fields",
  (db, school, actor) => addPupilField(db, { schoolId: school.id, kind: String(req.body?.kind ?? ""), secure: req.body?.secure === "yes",
    ...fieldBody(req.body), roles: readMatrix(req.body).new, actor }), "field_saved"));
web.post("/school/:id/access/fields/matrix", signedIn, (req, res) => schoolChange(req, res, "pupil-fields", (db, school, actor) => {
  const { new: _, ...matrix } = readMatrix(req.body);
  return setFieldMatrix(db, { schoolId: school.id, matrix, actor });
}, "field_matrix"));
web.post("/school/:id/access/fields/:key", signedIn, (req, res) => schoolChange(req, res, "pupil-fields",
  (db, school, actor) => changePupilField(db, { schoolId: school.id, key: req.params.key, ...fieldBody(req.body), actor }), "field_saved"));
web.post("/school/:id/access/fields/:key/remove", signedIn, (req, res) => schoolChange(req, res, "pupil-fields", async (db, school, actor) => {
  const p = await removePreview(db, { schoolId: school.id, key: req.params.key });
  if (req.body?.confirm !== "yes") {
    return askFirst(req, res, { title: `Remove ${p.label}?`, lines: [`${p.pupils} pupil${p.pupils === 1 ? " has" : "s have"} a value for this field. Removing it deletes ${p.pupils === 1 ? "that value" : "those values"} for good.`],
      action: `/school/${school.id}/access/fields/${p.key}/remove`, button: "Remove it", back: schoolHref(school, "pupil-fields") });
  }
  return removePupilField(db, { schoolId: school.id, key: p.key, actor });
}, "field_removed"));

web.post("/school/:id/year-leaders", signedIn, (req, res) => schoolChange(req, res, "year-leaders", async (db, school, actor) => {
  const personId = String(req.body?.person_id ?? "");
  if (!UUID.test(personId)) throw Object.assign(new Error("Choose a member of staff"), { status: 400 });
  const years = list(req.body?.year);
  if (!years.length && !(await yearLeaders(db, school.id)).some((l) => l.person_id === personId)) throw Object.assign(new Error("Tick at least one year"), { status: 400 });
  return setYearLeader(db, { schoolId: school.id, personId, years, actor });
}, "year_leader"));

web.post("/school/:id/agreement", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  if (req.body?.authorised !== "yes") return message(res, { status: 400, title: "Not signed", text: "Tick the box to confirm you can sign for the school.", link: { href: schoolHref(acc.school, "agreement"), label: "Back" } });
  try {
    await tx((db) => signAgreement(db, { groupId: acc.school.group_id, accountId: req.web.account.id, personId: acc.ctx.sub,
      name: req.body.name, role: req.body.role, version: req.body.version, authorised: req.body.authorised, capacity: acc.capacity, via: "ums", ip: req.ip }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not signed", text: e.message, link: { href: schoolHref(acc.school, "agreement"), label: "Back" } });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "agreement", "signed"));
});

web.post("/school/:id/agreement/end", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  if (String(req.body?.confirm ?? "").trim().toLowerCase() !== acc.school.name.trim().toLowerCase()) {
    return message(res, { status: 400, title: "Not ended", text: "The name you typed is not the school's name.", link: { href: schoolHref(acc.school, "agreement"), label: "Back" } });
  }
  await tx((db) => endAgreement(db, { groupId: acc.school.group_id, reason: req.body.reason,
    actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" } }));
  res.redirect(303, schoolHref(acc.school, "agreement", "ended"));
});

web.post("/school/:id/apps", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const want = new Set([req.body?.app ?? []].flat());
  try {
    await tx(async (db) => {
      for (const a of await schoolApps(db, acc.school.id)) {
        if (a.enabled !== want.has(a.app)) await setSchoolApp(db, { schoolId: acc.school.id, appCode: a.app, enabled: want.has(a.app),
          actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" } });
      }
    });
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: { href: schoolHref(acc.school, "apps"), label: "Back" } });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "apps", "apps"));
});

// Roles per school (Leroy, Dec 14-15 2026; src/schoolroles.js): the school
// admin adds, renames, archives (asked first) and restores the school's roles.
async function roleChange(req, res, run, done) {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const back = { href: schoolHref(acc.school, "roles"), label: "Back" };
  const actor = { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" };
  try {
    if ((await tx((db) => run(db, acc.school, actor))) === "asked") return;
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: back });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "roles", done));
}
const roleOf = (req) => (isRoleKey(req.params.role) ? req.params.role : "");

web.post("/school/:id/roles/add", signedIn, (req, res) => roleChange(req, res,
  (db, school, actor) => addSchoolRole(db, { schoolId: school.id, label: req.body?.label, actor }), "role_added"));
web.post("/school/:id/roles/:role/rename", signedIn, (req, res) => roleChange(req, res,
  (db, school, actor) => renameSchoolRole(db, { schoolId: school.id, role: roleOf(req), label: req.body?.label ?? "", actor }), "role_renamed"));
web.post("/school/:id/roles/:role/restore", signedIn, (req, res) => roleChange(req, res, async (db, school, actor) => {
  if (!(await schoolRoleList(db, school.id)).some((r) => r.role === roleOf(req))) throw Object.assign(new Error("This school has no such role"), { status: 404 });
  return setSchoolRoles(db, { schoolId: school.id, roles: [...await schoolRoles(db, school.id), roleOf(req)], actor });
}, "role_restored"));
web.post("/school/:id/roles/:role/archive", signedIn, (req, res) => roleChange(req, res, async (db, school, actor) => {
  const roles = (await schoolRoles(db, school.id)).filter((r) => r !== roleOf(req));
  const p = await schoolRolesPreview(db, school.id, roles);
  if (!p.removed.length) throw Object.assign(new Error("That role can't be archived, or is archived already"), { status: 409 });
  if (req.body?.confirm !== "yes") {
    const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
    page(res, { title: "Archive the role?", body: `<article class="lg-doc"><h1 class="lg-h1">Archive the role?</h1>
${previewLines(p).map((l) => `<p>${esc(l)}</p>`).join("")}
<form method="post" action="/school/${school.id}/roles/${esc(roleOf(req))}/archive">${csrf}<input type="hidden" name="confirm" value="yes">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Archive it</button>
<a class="kp-btn kp-secondary lg-inline-btn" href="${schoolHref(school, "roles")}">Cancel</a></form></article>` });
    return "asked";
  }
  return setSchoolRoles(db, { schoolId: school.id, roles, actor });
}, "role_archived"));

/**
 * One tick changed in the grid (saved straight away, Leroy Dec 6 2026).
 * Returns the app's new class list, or an error. Ticking a class for an app
 * with nothing chosen starts a choice of just that class.
 */
export function coverToggle(apps, body) {
  const a = apps.find((x) => x.app === String(body?.app ?? ""));
  if (!a) return { status: 404, error: "That app is not switched on at this school." };
  const classId = String(body?.class_id ?? "");
  const on = body?.on === "yes";
  const ids = new Set(a.chosen ? a.class_ids : []);
  if (on) ids.add(classId); else ids.delete(classId);
  if (on && a.limit !== null && a.limit !== undefined && ids.size > a.limit) {
    return { status: 409, error: `${a.name} can cover ${a.limit} classes. Untick another class first.` };
  }
  return { app: a, class_ids: [...ids] };
}

/** What the grid shows above an app's column after a change. */
export const coverStatus = (a, n) => `${n}${a.limit !== null && a.limit !== undefined ? ` of ${a.limit}` : ""} chosen`;

web.post("/school/:id/licensed-classes/tick", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const apps = await classChoiceApps(pool, acc.school);
  const t = coverToggle(apps, req.body);
  if (t.error) return res.status(t.status).json({ ok: false, error: t.error });
  try {
    const r = await tx((db) => setLicensedClasses(db, { schoolId: acc.school.id, appCode: t.app.app, classIds: t.class_ids,
      actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" } }));
    res.json({ ok: true, app: t.app.app, count: r.class_ids.length, status: coverStatus(t.app, r.class_ids.length) });
  } catch (e) {
    if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
    throw e;
  }
});

web.post("/school/:id/licensed-classes", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const back = { href: schoolHref(acc.school, "classes"), label: "Back" };
  // The older one-app form (app=<code>, class=<id>...) still works.
  const actor = { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" };
  try {
    if (req.body?.app && !req.body?.apps) {
      const classIds = req.body?.reset === "yes" ? null : [req.body?.class ?? []].flat().map(String);
      await tx((db) => setLicensedClasses(db, { schoolId: acc.school.id, appCode: String(req.body.app), classIds, actor }));
    } else {
      const apps = await classChoiceApps(pool, acc.school);
      const plan = coverPlan(apps, req.body);
      if (plan.error) return message(res, { status: 409, title: "Not saved", text: plan.error, link: back });
      await tx(async (db) => {
        for (const c of plan.changes) await setLicensedClasses(db, { schoolId: acc.school.id, appCode: c.app, classIds: c.class_ids, actor });
      });
    }
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: back });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "classes", "classes"));
});

web.get("/school/:id/apps.csv", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  res.type("text/csv").set("Cache-Control", "no-store").attachment(`${acc.school.short_code}-apps.csv`)
    .send(appsCsv(acc.school, await schoolApps(pool, acc.school.id)));
});

// --- verification: the school's contact confirms their address (no sign-in) ----------

web.get("/school-check/:token", async (req, res) => {
  const c = await findEmailCheck(pool, req.params.token);
  if (!c) return shell(res, { status: 410, title: "Link expired", body: `<article class="lg-doc"><h1 class="lg-h1">This link can't be used</h1><p>It has expired or was already used.</p></article>` });
  // A button, not the link itself, so mail scanners that open links confirm nothing.
  shell(res, { title: "Confirm your school", body: `<article class="lg-doc"><h1 class="lg-h1">Confirm ${esc(c.school_name)}</h1>
<p>mr-salih.org is checking ${esc(c.school_name)}. Press the button to confirm that ${esc(c.email)} is a school address.</p>
<form method="post" action="/school-check/${esc(req.params.token)}"><button class="kp-btn kp-primary lg-inline-btn" type="submit">Confirm</button></form></article>` });
});

web.post("/school-check/:token", async (req, res) => {
  try {
    const r = await tx((db) => confirmEmailCheck(db, req.params.token, req.ip));
    shell(res, { title: "Confirmed", body: `<article class="lg-doc"><h1 class="lg-h1">Thank you</h1><p>${esc(r.school_name)}'s email is confirmed. mr-salih.org will finish the check and contact the school.</p></article>` });
  } catch (e) {
    if (e.code !== "check_gone") throw e;
    shell(res, { status: 410, title: "Link expired", body: `<article class="lg-doc"><h1 class="lg-h1">This link can't be used</h1><p>It has expired or was already used.</p></article>` });
  }
});

// --- exports -------------------------------------------------------------------------

web.get("/account/my-data.json", signedIn, async (req, res) => {
  const data = await tx(async (db) => {
    const d = await selfExport(db, req.web.account.id);
    await db.query(`insert into audit_log (actor_account_id, capacity, via_app, action, target_type, target_id, outcome)
                    values ($1,'self','ums','export.self','account',$1,'ok')`, [req.web.account.id]);
    return d;
  });
  res.set("Cache-Control", "no-store").attachment("my-data.json").json(data);
});

web.post("/account/exports", signedIn, async (req, res) => {
  const schoolId = String(req.body?.school_id ?? "");
  if (!UUID.test(schoolId)) return message(res, { status: 400, title: "Not sent", text: "Pick a school." });
  const s = (await pool.query(`select group_id from school where id = $1`, [schoolId])).rows[0];
  const p = s && (await pool.query(`select id from person where account_id = $1 and group_id = $2 and status = 'active'`, [req.web.account.id, s.group_id])).rows[0];
  if (!p) return message(res, { status: 404, title: "Not sent", text: "You're not at that school." });
  try {
    const r = await tx((db) => requestTeacherExport(db, { personId: p.id, accountId: req.web.account.id, schoolId }));
    res.redirect(303, `/account?done=export_sent&to=${encodeURIComponent(r.emailed_to)}`);
  } catch (e) {
    if (e.status && e.status < 600 && e.code) return message(res, { status: e.status, title: "Not sent", text: e.message, link: { href: "/account", label: "My account" } });
    throw e;
  }
});

// A school export is an emailed link now (GDPR day 4): no direct download.
web.post("/school/:id/exports", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  try {
    const r = await tx((db) => requestSchoolExport(db, { personId: acc.ctx.sub, accountId: req.web.account.id, schoolId: acc.school.id }));
    res.redirect(303, `/school/${acc.school.id}?done=export_sent&to=${encodeURIComponent(r.emailed_to)}`);
  } catch (e) {
    if (e.status && e.status < 600 && e.code) return message(res, { status: e.status, title: "Not sent", text: e.message, link: { href: schoolHref(acc.school, "export"), label: "Back" } });
    throw e;
  }
});

web.get("/school/:id/export.json", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  message(res, { status: 410, title: "Exports are emailed now", text: "To keep the school's data safe, a school export is a link we email to you. It needs your authenticator app code to open.",
    link: { href: schoolHref(acc.school, "export"), label: "Email me an export link" } });
});

const EXPORT_GONE = { used: "This link was already used. Ask for a new one.", expired: "This link has expired. Ask for a new one.",
  not_found: "This link is not right. Check you opened all of it." };

/** Whether this session signed in with an authenticator app code recently enough to open an export. */
const recentMfa = (web) => !config.exports.requireMfa
  || (web.mfaAt && Date.now() - new Date(web.mfaAt).getTime() < config.exports.mfaMinutes * 60_000);

function confirmPage(res, token) {
  page(res, { title: "Confirm it's you", body: `<article class="lg-doc"><h1 class="lg-h1">Confirm it's you</h1>
<p>Exports have pupils' details, so before this one opens, sign in again with your password and a code from your authenticator app. If you haven't set one up, you can do it now: you need an authenticator app on your phone (for example Microsoft Authenticator or Google Authenticator).</p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="/account/confirm?next=${encodeURIComponent(`/export/${token}`)}">Sign in with my code</a></p></article>` });
}

web.get("/export/:token", signedIn, async (req, res) => {
  const f = await findExport(pool, req.params.token);
  if (f.error) return message(res, { status: f.error === "not_found" ? 404 : 410, title: "Link can't be used", text: EXPORT_GONE[f.error], link: { href: "/account", label: "My account" } });
  if (f.export.account_id !== req.web.account.id) return message(res, { status: 403, title: "Different account", text: "Sign out, then sign in with the account that asked for this export." });
  if (!recentMfa(req.web)) return confirmPage(res, req.params.token);
  const school = f.export.kind === "school";
  page(res, { title: "Download your export", body: `<article class="lg-doc"><h1 class="lg-h1">Download your ${school ? "school" : "class"} export</h1>
<p>${school ? "Everything UMS keeps about the school." : `${f.export.class_ids.length} class${f.export.class_ids.length === 1 ? "" : "es"}.`} The link works once: keep the file safe, it has pupils' details. The school's admins are told when it is downloaded.</p>
<form method="post" action="/export/${esc(req.params.token)}"><input type="hidden" name="csrf" value="${esc(req.web.csrf)}">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Download</button></form></article>` });
});

web.post("/export/:token", signedIn, async (req, res) => {
  if (!recentMfa(req.web)) return confirmPage(res, req.params.token);
  let out;
  try {
    out = await tx((db) => useExport(db, { token: req.params.token, accountId: req.web.account.id }));
  } catch (e) {
    if (!e.code?.startsWith("export_")) throw e;
    return message(res, { status: e.status, title: "Link can't be used", text: ["export_other_account", "export_not_admin"].includes(e.code) ? e.message : EXPORT_GONE[e.code.slice(7)] ?? e.message });
  }
  res.set("Cache-Control", "no-store").attachment(out.filename).json(out.data);
});

// --- parents: single-use link codes (GDPR rule 11, Leroy Dec 20 2026; src/parents.js) ----------

const REL_TEXT = { mother: "Mother", father: "Father", guardian: "Guardian", other: "Other" };

/** The school page's "Parents" section: find a pupil and make a code; the links and open codes. */
export function parentsSection(school, p, csrf) {
  const off = school.parent_access === false;
  return `<h2>Parents</h2>
<p>A parent links to their child with a code that works once. Make the code here and give it to the parent through the school's own channels (a letter, or the school's own messages). mr-salih.org never asks for parents' email addresses. You can remove any link.</p>
${off ? `<p class="kp-alert kp-alert-warning" role="status">Parent access is switched off for ${esc(school.name)}, so you can't make codes and parents can't link.</p>` : `
<h3>Make a code</h3>
<form class="sa-filter" method="get" action="/school/${school.id}"><input type="hidden" name="section" value="parents">
<label class="kp-label" for="pq">Find a pupil</label><input class="kp-input" id="pq" name="q" value="${esc(p.q)}" placeholder="Name or pupil ID" maxlength="60">
<button class="kp-btn kp-secondary" type="submit">Find</button></form>
${p.q ? (p.found.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Pupil</th><th scope="col">Classes</th><th scope="col"><span class="sa-sr">Make a code</span></th></tr></thead><tbody>
${p.found.map((x) => `<tr><td>${esc(x.name)}${x.pupil_code ? ` <span class="lg-small">${esc(x.pupil_code)}</span>` : ""}</td><td>${esc(x.classes ?? "")}</td>
<td><form method="post" action="/school/${school.id}/parent-codes">${csrf}<input type="hidden" name="pupil" value="${x.id}">
<button class="kp-btn kp-primary sa-icon-btn" type="submit" aria-label="Make a parent code for ${esc(x.name)}" title="Make a parent code">${ICON.key}</button></form></td></tr>`).join("")}
</tbody></table></div>` : `<p>No pupil at ${esc(school.name)} matches that.</p>`) : ""}`}
<h3>Linked parents</h3>
${p.links.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Pupil</th><th scope="col">Parent</th><th scope="col">Relationship</th><th scope="col">Linked</th><th scope="col"><span class="sa-sr">Remove</span></th></tr></thead><tbody>
${p.links.map((l) => `<tr><td>${esc(l.pupil_name)}</td><td>${esc(l.parent_name ?? "")}</td><td>${esc(REL_TEXT[l.relationship] ?? l.relationship)}</td>
<td>${day(l.linked_at)}${l.confirmed_via === "school_code" ? "" : ` <span class="lg-small">(${l.confirmed_via ? esc(l.confirmed_via.replace(/_/g, " ")) : "before codes"})</span>`}${l.status === "pending" ? " <span class=\"lg-small\">(pending)</span>" : ""}</td>
<td><form method="post" action="/school/${school.id}/parent-links/${l.id}/remove">${csrf}
<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="Remove the link between ${esc(l.parent_name ?? "this parent")} and ${esc(l.pupil_name)}" title="Remove the link">${ICON.trash}</button></form></td></tr>`).join("")}
</tbody></table></div>` : "<p>No parents are linked yet.</p>"}
<h3>Codes not used yet</h3>
${p.codes.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Pupil</th><th scope="col">Made</th><th scope="col">Works until</th><th scope="col"><span class="sa-sr">Cancel</span></th></tr></thead><tbody>
${p.codes.map((c) => `<tr><td>${esc(c.pupil_name)}</td><td>${day(c.created_at)}</td><td>${day(c.expires_at)}</td>
<td><form method="post" action="/school/${school.id}/parent-codes/${c.id}/cancel">${csrf}
<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="Cancel the code for ${esc(c.pupil_name)}" title="Cancel the code">${ICON.trash}</button></form></td></tr>`).join("")}
</tbody></table></div>` : "<p>None.</p>"}`;
}

/** The school page's "Pupil emails" section: only where the school records them. */
export function emailsSection(school, p, csrf) {
  return `<h2>Pupil emails</h2>
<p>You can record an email address for a pupil. It is optional, and used only for their account: with one, a pupil who forgets their password can get a link to choose a new one. Whoever reads that mailbox can choose the pupil's password, so check the address.</p>
<form class="sa-filter" method="get" action="/school/${school.id}"><input type="hidden" name="section" value="emails">
<label class="kp-label" for="eq">Find a pupil</label><input class="kp-input" id="eq" name="q" value="${esc(p.q)}" placeholder="Name, pupil ID or username" maxlength="60">
<button class="kp-btn kp-secondary" type="submit">Find</button></form>
${!p.q ? "" : !p.found.length ? `<p>No pupil at ${esc(school.name)} matches that.</p>` : `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Pupil</th><th scope="col">Email (blank for none)</th></tr></thead><tbody>
${p.found.map((x) => { const who = x.name ?? x.username ?? "this pupil"; return `<tr><td>${esc(who)}${x.pupil_code || (x.name && x.username) ? ` <span class="lg-small">${esc(x.pupil_code ?? x.username)}</span>` : ""}</td>
<td>${x.username ? `<form class="sa-rename" method="post" action="/school/${school.id}/pupil-email">${csrf}<input type="hidden" name="pupil" value="${x.id}">
<label class="sa-sr" for="em_${x.id}">Email for ${esc(who)}</label><input class="kp-input" id="em_${x.id}" name="email" type="email" value="${esc(x.email ?? "")}" maxlength="254" autocomplete="off">
<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="Save the email for ${esc(who)}" title="Save the email">${ICON.check}</button></form>` : `${esc(x.email)} <span class="lg-small">(they sign in with it)</span>`}</td></tr>`; }).join("")}
</tbody></table></div>`}`;
}

web.post("/school/:id/pupil-email", signedIn, (req, res) => schoolChange(req, res, "emails", (db, school, actor) => {
  const pupil = String(req.body?.pupil ?? "");
  if (!UUID.test(pupil)) throw Object.assign(new Error("No such pupil"), { status: 404 });
  return setPupilEmail(db, { schoolId: school.id, personId: pupil, email: req.body?.email, actor });
}, "email"));

const back = (school) => ({ href: schoolHref(school, "parents"), label: "Back" });

web.post("/school/:id/parent-codes", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  const pupil = String(req.body?.pupil ?? "");
  if (!UUID.test(pupil)) return message(res, { status: 404, title: "Not found", text: "No such pupil.", link: back(acc.school) });
  let made;
  try {
    made = await tx((db) => createParentCode(db, { ctx: acc.ctx, pupilPersonId: pupil, via: "ums" }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "No code made", text: e.message, link: back(acc.school) });
    throw e;
  }
  // Shown once: only a hash is kept.
  page(res, { title: "Parent code", body: `<article class="lg-doc">
<h1 class="lg-h1">Parent code for ${esc(made.pupil_name)}</h1>
<p class="pc-code" style="font:700 2rem/1.2 ui-monospace,monospace;letter-spacing:.08em" data-parent-code>${esc(made.code)}</p>
<p>Give this code to ${esc(made.pupil_name)}'s parent through ${esc(made.school_name)}'s own channels. It works once, until ${esc(longDay(made.expires_at))}. Write it down now: it is not shown again. Any older code for this pupil no longer works.</p>
<p>The parent goes to <strong>${esc(req.protocol)}://${esc(req.get("host"))}/account/link-child</strong>, signs in or makes an account, and types the code.</p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="${schoolHref(acc.school, "parents")}">Done</a></p></article>` });
});

web.post("/school/:id/parent-links/:gid/remove", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  if (!UUID.test(req.params.gid)) return message(res, { status: 404, title: "Not found", text: "No such link.", link: back(acc.school) });
  try {
    await tx((db) => removeParentLink(db, { schoolId: acc.school.id, guardianshipId: req.params.gid,
      actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" } }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not removed", text: e.message, link: back(acc.school) });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "parents", "link_removed"));
});

web.post("/school/:id/parent-codes/:cid/cancel", signedIn, async (req, res) => {
  const acc = await schoolPageAccess(req, res);
  if (!acc) return;
  if (!UUID.test(req.params.cid)) return message(res, { status: 404, title: "Not found", text: "No such code.", link: back(acc.school) });
  try {
    await tx((db) => cancelParentCode(db, { schoolId: acc.school.id, codeId: req.params.cid,
      actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" } }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not cancelled", text: e.message, link: back(acc.school) });
    throw e;
  }
  res.redirect(303, schoolHref(acc.school, "parents", "code_cancelled"));
});

function linkChildForm(csrf, { error = null, code = "", relationship = "" } = {}) {
  return `<article class="lg-doc">
<p class="lg-small"><a href="/account">My account</a></p>
<h1 class="lg-h1">Link to my child</h1>
${error ? `<p class="kp-alert kp-alert-warning" role="alert">${esc(error)}</p>` : ""}
<p>Type the code your child's school gave you. It works once. Then you can see your child in the apps the school uses.</p>
<form class="kp-form" method="post" action="/account/link-child">${csrf}
<div class="kp-field"><label class="kp-label" for="code">Code from the school</label><input class="kp-input" id="code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="ABCD-EFGH-JKMN" value="${esc(code)}"></div>
<fieldset class="kp-field"><legend class="kp-label">I am the child's</legend>
${RELATIONSHIPS.map((r) => `<label class="kp-check"><input type="radio" name="relationship" value="${r}" required${relationship === r ? " checked" : ""}><span>${esc(REL_TEXT[r])}</span></label>`).join("")}
</fieldset>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="responsibility" value="yes" required><span>I have parental responsibility for this child.</span></label>
${agreeBox()}
<button class="kp-btn kp-primary" type="submit">Link to my child</button></form>
<p class="lg-small">A code works for ${CODE_DAYS} days. If yours doesn't work, ask the school for a new one.</p></article>`;
}

// --- home accounts a parent sets up (Dec 21 2026, src/homeaccounts.js) ---------------

const REL_LABEL = { mother: "Mother", father: "Father", guardian: "Guardian", other: "Other carer" };

function childForm(csrf, { error = null, form = {} } = {}) {
  return `<article class="lg-doc">
<p class="lg-small"><a href="/account">My account</a></p>
<h1 class="lg-h1">Set up an account for my child</h1>
${error ? `<p class="kp-alert kp-alert-warning" role="alert">${esc(error)}</p>` : ""}
<p>An account for your child to use the apps at home. It is not linked to a school or a class, and it starts private. You choose the username and password and give them to your child.</p>
<p class="lg-small">For each child, set up a separate account. A child at a school that uses these apps gets their account from the school instead: link to it with the school's code.</p>
<form class="kp-form" method="post" action="/account/children/new">${csrf}
<div class="kp-field"><label class="kp-label" for="given">Child's first name (you don't have to)</label><input class="kp-input" id="given" name="given_name" maxlength="60" value="${esc(form.given_name)}">
<span class="lg-small">Only if you want the apps to show it to your child.</span></div>
<div class="kp-field"><label class="kp-label" for="login">Username for your child</label><input class="kp-input" id="login" name="login" required maxlength="30" autocapitalize="none" spellcheck="false" value="${esc(form.login)}">
<span class="lg-small">3 to 30 letters, numbers, - or _. Not their real name.</span></div>
<div class="kp-field"><label class="kp-label" for="pw">Password for your child</label><input class="kp-input" id="pw" name="password" type="password" required minlength="8" autocomplete="new-password"></div>
<div class="kp-field"><label class="kp-label" for="pw2">Type it again</label><input class="kp-input" id="pw2" name="password2" type="password" required minlength="8" autocomplete="new-password"></div>
<fieldset class="kp-field"><legend class="kp-label">I am the child's</legend>
${RELATIONSHIPS.map((r) => `<label class="kp-check"><input type="radio" name="relationship" value="${r}" required${form.relationship === r ? " checked" : ""}><span>${esc(REL_LABEL[r] ?? r)}</span></label>`).join("")}
</fieldset>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="responsibility" value="yes" required><span>I have parental responsibility for this child, and I agree for them.</span></label>
${agreeBox()}
<button class="kp-btn kp-primary" type="submit">Set up the account</button></form></article>`;
}

async function parentGate(req, res) {
  if (!installation().parentHomeAccounts) { message(res, { status: 404, title: "Not here", text: "Parents can't set up home accounts here. Children get their accounts from their school." }); return false; }
  const v = await verifiedParent(pool, req.web.account);
  if (!v.ok) {
    message(res, { status: 403, title: "Parents only", text: v.reason === "email_not_verified"
      ? "Only a parent account with a checked email address can set up a child's account. Make a parent account first."
      : "Pupil accounts can't set up an account for a child.", link: v.reason === "email_not_verified" ? { href: "/signup/parent", label: "Make a parent account" } : { href: "/account", label: "My account" } });
    return false;
  }
  return true;
}

web.get("/account/children/new", signedIn, async (req, res) => {
  if (!(await parentGate(req, res))) return;
  page(res, { title: "Set up an account for my child", body: childForm(`<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`) });
});

web.post("/account/children/new", signedIn, async (req, res) => {
  if (!(await parentGate(req, res))) return;
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const b = req.body ?? {};
  const form = { given_name: String(b.given_name ?? "").trim().slice(0, 60), login: String(b.login ?? "").trim().toLowerCase(), relationship: String(b.relationship ?? "") };
  const problem = checkChildForm({ given: form.given_name, login: form.login, password: b.password, password2: b.password2, relationship: form.relationship, responsibility: b.responsibility });
  const versions = parseAgree(b.agree);
  const error = problem ?? (versions ? null : "Tick the box to agree to the Terms and Conditions and the Privacy Statement.");
  if (error) return page(res, { title: "Set up an account for my child", status: 400, body: childForm(csrf, { error, form }) });
  try {
    await createHomeChild({ parent: req.web.account, given: form.given_name, login: form.login, password: b.password, relationship: form.relationship,
      responsibility: b.responsibility, versions, ip: req.ip });
  } catch (e) {
    if (e.status && e.status < 500) return page(res, { title: "Set up an account for my child", status: e.status, body: childForm(csrf, { error: e.message, form }) });
    if (/keycloak create user .*: 400/.test(e.message)) return page(res, { title: "Set up an account for my child", status: 400, body: childForm(csrf, { error: "That password isn't allowed. Try a longer one.", form }) });
    throw e;
  }
  res.redirect(303, "/account?done=home_child");
});

/** The parent's home child, by its home group id, or null (not theirs). */
async function myHomeChild(req) {
  if (!UUID.test(req.params.gid)) return null;
  return (await homeChildren(pool, req.web.account.id)).find((h) => h.group_id === req.params.gid) ?? null;
}

const settingsForm = (action, values, csrf, who) => `<form class="kp-form" method="post" action="${action}">${csrf}
<fieldset class="kp-field"><legend class="kp-label">What apps may show</legend>
<p class="lg-small">Everything starts off. ${esc(who)} can turn these on.</p>
${HOME_SETTINGS.map((s) => `<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="on" value="${s.key}"${values[s.key] ? " checked" : ""}><span><strong>${esc(s.label)}</strong>. ${esc(s.help)}</span></label>`).join("")}
</fieldset><button class="kp-btn kp-primary lg-inline-btn" type="submit">Save</button></form>`;

web.get("/account/children/:gid", signedIn, async (req, res) => {
  const h = await myHomeChild(req);
  if (!h) return message(res, { status: 404, title: "Not found", text: "No such home account.", link: { href: "/account", label: "My account" } });
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const values = await homeSettings(pool, h.group_id);
  page(res, { title: "Home account", body: `<article class="lg-doc">
<p class="lg-small"><a href="/account">My account</a></p>
<h1 class="lg-h1">${esc(h.given_name ?? h.username)}: home account</h1>
${req.query.done === "saved" ? `<p class="kp-alert kp-alert-success" role="status">Saved.</p>` : ""}
${req.query.done === "password" ? `<p class="kp-alert kp-alert-success" role="status">The new password is set. Give it to your child.</p>` : ""}
${h.delete_after ? `<p class="kp-alert kp-alert-warning" role="status">The paid plan has ended. Renew it, or download the data, before ${day(h.delete_after)}.</p>` : ""}
<p>Signs in with the username <strong>${esc(h.username)}</strong>. Set up ${day(h.linked_at)}.</p>
<h2>Privacy</h2>
${settingsForm(`/account/children/${h.group_id}/settings`, values, csrf, "Only you")}
<h2 id="password">New password</h2>
<p>Has your child forgotten their password? Choose a new one here and give it to them.</p>
<form class="kp-form" method="post" action="/account/children/${h.group_id}/password" autocomplete="off">${csrf}
<div class="kp-field"><label class="kp-label" for="pw">New password for your child</label><input class="kp-input" id="pw" name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></div>
<div class="kp-field"><label class="kp-label" for="pw2">Type it again</label><input class="kp-input" id="pw2" name="password2" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></div>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Set the password</button></form>
<h2>Plan</h2>
<p>${h.paid ? "A paid plan." : "The free plan."} Only you can buy a plan for this account: your child's account can't start a payment.</p>
${h.paid ? "" : `<form method="post" action="/account/children/${h.group_id}/checkout">${csrf}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Buy a plan</button></form>`}
<p class="lg-small">If a paid plan ends and isn't renewed, we email you, and the account and its data are deleted ${HOME_LAPSE_DAYS} days after the plan ended.</p>
<h2>Data</h2>
<p><a href="/account/children/${h.group_id}/data.json">Download this account's data</a>. Work made in an app is downloaded from that app.</p>
</article>` });
});

web.post("/account/children/:gid/settings", signedIn, async (req, res) => {
  const h = await myHomeChild(req);
  if (!h) return message(res, { status: 404, title: "Not found", text: "No such home account." });
  const on = new Set([req.body?.on ?? []].flat().map(String));
  await tx((db) => setHomeSettings(db, { accountId: req.web.account.id, groupId: h.group_id, values: Object.fromEntries(HOME_SETTINGS.map((s) => [s.key, on.has(s.key)])) }));
  res.redirect(303, `/account/children/${h.group_id}?done=saved`);
});

web.post("/account/children/:gid/password", signedIn, async (req, res) => {
  const h = await myHomeChild(req);
  if (!h) return message(res, { status: 404, title: "Not found", text: "No such home account." });
  try {
    await tx((db) => setChildPassword(db, { parentAccountId: req.web.account.id, groupId: h.group_id, password: req.body?.password, password2: req.body?.password2 }));
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Not saved", text: e.message, link: { href: `/account/children/${h.group_id}#password`, label: "Back" } });
    throw e;
  }
  res.redirect(303, `/account/children/${h.group_id}?done=password`);
});

web.post("/account/children/:gid/checkout", signedIn, async (req, res) => {
  const h = await myHomeChild(req);
  if (!h) return message(res, { status: 404, title: "Not found", text: "No such home account." });
  try {
    const r = await createCheckout(pool, { groupId: h.group_id, priceId: req.body?.price_id || null, planCode: req.body?.plan_code || null });
    await pool.query(`insert into audit_log (actor_account_id, capacity, via_app, group_id, action, target_type, target_id, outcome)
                      values ($1,'guardian','ums',$2,'billing.checkout','group',$2,'ok')`, [req.web.account.id, h.group_id]);
    if (r.checkout_url) return res.redirect(303, r.checkout_url);
    return message(res, { title: "Checkout", text: "Checkout is not set up on this server yet." });
  } catch (e) {
    if (e.status && e.status < 500) return message(res, { status: e.status, title: "Can't buy yet", text: e.message, link: { href: `/account/children/${h.group_id}`, label: "Back" } });
    throw e;
  }
});

web.get("/account/children/:gid/data.json", signedIn, async (req, res) => {
  const h = await myHomeChild(req);
  if (!h) return message(res, { status: 404, title: "Not found", text: "No such home account." });
  const data = await tx(async (db) => {
    const d = await selfExport(db, h.account_id);
    await db.query(`insert into audit_log (actor_account_id, capacity, via_app, group_id, action, target_type, target_id, outcome)
                    values ($1,'guardian','ums',$2,'export.home_child','account',$3,'ok')`, [req.web.account.id, h.group_id, h.account_id]);
    return d;
  });
  res.set("Cache-Control", "no-store").attachment("home-account-data.json").json(data);
});

// A pupil who signed up alone sets their own privacy (GDPR rule 5).
async function ownHomeGroup(accountId) {
  return (await pool.query(`select p.group_id from person p join "group" g on g.id = p.group_id and g.kind = 'home' where p.account_id = $1 limit 1`, [accountId])).rows[0]?.group_id ?? null;
}
web.get("/account/privacy", signedIn, async (req, res) => {
  const gid = await ownHomeGroup(req.web.account.id);
  if (!gid || (await homeSettingsCapacity(pool, req.web.account.id, gid)) !== "self") return message(res, { status: 404, title: "Not here", text: "Your school or your parent sets these for you." });
  page(res, { title: "My privacy", body: `<article class="lg-doc"><p class="lg-small"><a href="/account">My account</a></p>
<h1 class="lg-h1">My privacy</h1>${req.query.done === "saved" ? `<p class="kp-alert kp-alert-success" role="status">Saved.</p>` : ""}
<p>Your account starts private: nothing you do is shown to other people. You don't have to change anything.</p>
${settingsForm("/account/privacy", await homeSettings(pool, gid), `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`, "Only you")}</article>` });
});
web.post("/account/privacy", signedIn, async (req, res) => {
  const gid = await ownHomeGroup(req.web.account.id);
  if (!gid) return message(res, { status: 404, title: "Not here", text: "Your school or your parent sets these for you." });
  const on = new Set([req.body?.on ?? []].flat().map(String));
  await tx((db) => setHomeSettings(db, { accountId: req.web.account.id, groupId: gid, values: Object.fromEntries(HOME_SETTINGS.map((s) => [s.key, on.has(s.key)])) }));
  res.redirect(303, "/account/privacy?done=saved");
});

web.get("/account/link-child", signedIn, async (req, res) => {
  if (await isPupilAccount(pool, req.web.account.id)) {
    return message(res, { status: 403, title: "Parents only", text: "Pupil accounts can't link to a child. A parent signs in with their own account.", link: { href: "/account", label: "My account" } });
  }
  page(res, { title: "Link to my child", body: linkChildForm(`<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`) });
});

web.post("/account/link-child", signedIn, async (req, res) => {
  const csrf = `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const b = req.body ?? {};
  let out;
  try {
    out = await redeemWithLimit({ account: req.web.account, code: b.code, relationship: b.relationship, responsibility: b.responsibility,
      versions: parseAgree(b.agree), via: "ums", ip: req.ip });
  } catch (e) {
    if (e.status && e.status < 500) {
      return page(res, { title: "Link to my child", status: e.status, body: linkChildForm(csrf, { error: e.message, code: e.code === "bad_code" ? "" : b.code, relationship: b.relationship }) });
    }
    throw e;
  }
  message(res, { title: "Linked", text: `You are linked to ${out.pupil_name} at ${out.school_name}. The school can see this link.`, link: { href: "/account", label: "My account" } });
});
