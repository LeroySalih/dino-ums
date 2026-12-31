// UMS site admin pages, /admin (Leroy, Dec 5 2026). Only for accounts with
// is_platform_admin (granted with scripts/make-platform-admin.js).
//
//   /admin                    overview and every school with its status and licence;
//                             Archive / Unarchive per school, archived ones hidden unless shown
//   /admin/schools/:id        tabs: school (verify, pilot), data agreement, licences, apps,
//                             staff invitations, classes, users, class membership
//   /admin/schools/:id/classes/:cid   edit, disable or enable one class
//   /admin/schools/:id/users/:pid     one person: sign-in details, name, password, login on/off, roles
//   /admin/apps               the approved-app list
//   /admin/people             find people (id + first name + family initial only)
//   /admin/people/:id         one person
//   /admin/parent-emails      email every parent about a change (src/parentemails.js)
//   /admin/audit              recent changes
//
// Every read and change runs through adminOp() in src/admin.js: the same
// code, checks, redaction and audit rows as the Claude connector, with
// via_app 'ums-admin-web'. Like the connector, these pages show people only
// as id + "Sara A.": no full names or PINs. The exception is a person's
// sign-in details (Leroy, Dec 11 2026): how they sign in, for everyone, and
// the login itself (email or username) for staff only, never a pupil's or a
// guardian's, on the school person page and Users tab. Both come from
// web-only actions, so the Claude connector never receives them.
// Changes that are hard to undo, or that send email, ask to confirm first.
// Making logins, changing names and passwords (Users tab) use actions that only
// these pages have; the Claude connector can't (see webOnly in src/admin.js).
import { howToReset } from "./usedelsewhere.js";
import { randomUUID } from "node:crypto";
import express from "express";
import { pool } from "./db.js";
import { appsNotSyncing, heartbeatStatus, alertChannels } from "./alerts.js";
import { config } from "./config.js";
import { FUNCTION_FLOWS, functionWorks, openFlows } from "./functions.js";
import { SIGN_IN_FLOWS, describe, flowFits, flowWorks, installation, loadInstallation, localToday } from "./installation.js";
import { list as listCanaries, uses as canaryUses } from "./canary.js";
import { adminLoginProblem } from "./adminlogin.js";
import { pickReport } from "./selfsignup.js";
import { HOME_END_DAYS } from "./homeaccounts.js";
import { earliestStart, longDay, MAX_TRIES, NOTICE_DAYS, RETRY_MINUTES, sendSoon } from "./parentemails.js";
import { adminShell, facts, menuFor, statusBadges } from "./adminshell.js";
import { readWebSession } from "./websession.js";
import { whatsNew } from "./whatsnew.js";
import { adminOp, WEB_VIA } from "./admin.js";
import { audit } from "./people.js";
import { classChoiceSection, coverPlan, coverStatus, coverToggle, schoolStatus } from "./web.js";
import { isPlaceholderVersion } from "./agreements.js";
import { isSchoolOpen } from "./pilot.js";
import { joinUrl } from "./classes.js";
import { isRoleKey, previewLines } from "./schoolroles.js";
import { SETTINGS } from "./schoolsettings.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Row action buttons are small 32x32 icons (Leroy, Dec 11 2026). Line icons in the style of
// Lucide (ISC). Each button keeps its words as aria-label (for screen readers) and title (tooltip).
const ICONS = {
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  people: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  import: '<path d="M14 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="8" cy="7" r="4"/><path d="M23 11h-7"/><path d="m19 7-4 4 4 4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  cross: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  remove: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 11h-6"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  unarchive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h2"/><path d="M20 8v11a2 2 0 0 1-2 2h-2"/><path d="m9 15 3-3 3 3"/><path d="M12 12v9"/>',
  pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  reinstate: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  leave: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
};
const svg = (name) => `<svg class="sa-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
/** Attributes and inner HTML for an icon button: `label` is the tooltip, `spoken` (defaults to it) the screen reader name. */
const iconParts = (icon, label, spoken = label) => ({ attrs: `aria-label="${esc(spoken)}" title="${esc(label)}"`, body: svg(icon) });
/** A link that looks like a small icon button. */
const iconLink = (href, icon, label, spoken) => { const i = iconParts(icon, label, spoken); return `<a class="kp-btn kp-secondary sa-icon-btn" href="${href}" ${i.attrs}>${i.body}</a>`; };
/** A submit button that is a small icon. */
const iconSubmit = (icon, label, spoken, kind = "kp-secondary") => { const i = iconParts(icon, label, spoken); return `<button class="kp-btn ${kind} sa-icon-btn" type="submit" ${i.attrs}>${i.body}</button>`; };
const day = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000) : new Date(d)).toISOString().slice(0, 10) : "");
const when = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");

// Sign-in details (Leroy, Dec 11 2026). The login itself (email or username)
// shows to site admins on these pages only; the Claude connector never gets it.
const SIGN_IN_LABEL = { email: "Email", username: "Username", pin: "Pupil card" };
const ACTION = { UPDATE_PASSWORD: "choose a new password", VERIFY_EMAIL: "confirm their email address", CONFIGURE_TOTP: "set up an authenticator app",
  UPDATE_PROFILE: "fill in their name", TERMS_AND_CONDITIONS: "agree to the terms", UPDATE_EMAIL: "change their email address" };
const STATUS_WORD = { active: "on", suspended: "switched off", pending_consent: "waiting for consent", deleted: "deleted" };
function signInSection(l, { isPlatformAdmin = false, groups = 1 } = {}) {
  const k = l.keycloak;
  const rows = [
    ["Signs in with", l.methods.length ? esc(l.methods.join("; ")) : "<strong>No way to sign in yet</strong> (no password, PIN or linked account)"],
    l.email ? ["Email", `<a href="mailto:${esc(l.email)}">${esc(l.email)}</a>${k ? (k.email_verified ? " · confirmed" : " · <strong>not confirmed</strong>") : ""}`] : null,
    l.username ? ["Username", `<code>${esc(l.username)}</code>`] : null,
    !l.login_shown ? ["Login", `${l.login_kind === "email" ? "an email address" : `a username${l.has_email ? ", with an email address" : ""}`}${k && l.login_kind === "email" ? (k.email_verified ? ", confirmed" : ", <strong>not confirmed</strong>") : ""} (shown for staff only, on their school page)`] : null,
    ["Login in UMS", `${esc(STATUS_WORD[l.account_status] ?? l.account_status)}${isPlatformAdmin ? " · <strong>site admin</strong>" : ""}${groups > 1 ? ` · this login has ${groups} people in different groups` : ""}`],
    k ? ["Login in Keycloak", k.enabled ? "on" : "<strong>switched off</strong>"] : null,
    k?.required_actions.length ? ["At their next sign-in they must", esc(k.required_actions.map((x) => ACTION[x] ?? x).join(", "))] : null,
    ["Last sign-in to an app", l.last_login_at ? when(l.last_login_at) : "never"],
    k ? ["Signed in now", k.sessions ? `${k.sessions} session${k.sessions > 1 ? "s" : ""}, last active ${when(k.last_seen_at)}` : "no"] : null,
    k && (k.failed_sign_ins || k.locked_out) ? ["Wrong passwords", `${k.failed_sign_ins}${k.last_failed_at ? `, last ${when(k.last_failed_at)}` : ""}${k.locked_out ? " · <strong>locked out for now</strong>" : ""}`] : null,
    ["Login made", day(k?.created_at ?? l.account_created_at)],
  ].filter(Boolean);
  return `<h2>Sign-in</h2>
${l.keycloak_error ? `<p class="kp-alert kp-alert-warning">Couldn't read the sign-in details from Keycloak just now, so this shows only what UMS keeps.</p>`
  : !l.has_keycloak_user ? `<p class="kp-alert kp-alert-warning">Keycloak has no user for this login, so they can't sign in.</p>` : ""}
<div class="lg-tablewrap"><table class="sa-signin"><tbody>
${rows.map(([k2, v]) => `<tr><th scope="row">${k2}</th><td>${v}</td></tr>`).join("\n")}
</tbody></table></div>`;
}
/** Which password help fits: an email link, a new PIN (pupil card), or neither. */
const passwordHelp = (l) => {
  const email = l.login_shown ? Boolean(l.email) : l.has_email;
  return { email, pin: (l.keycloak ? l.keycloak.credentials.some((c) => c.type === "pupil-pin") : l.methods.some((m) => m.startsWith("Pupil card"))) };
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE = { school_admin: "School admin", teacher: "Teacher", year_leader: "Year leader", technician: "Technician", librarian: "Librarian", pupil: "Pupil", guardian: "Guardian" };
const LICENCE = { active: "Active", trial: "Trial", past_due: "Payment overdue", paused: "Paused", lapsed: "Lapsed" };
const HOW = { paddle: "Paid (Paddle)", trial: "Free trial", admin: "Set by site admin", default: "Default" };
const ENDED = { trial_ended: "trial ended", trial_converted: "trial became paid", paid: "replaced by a paid plan", paddle_canceled: "cancelled in Paddle",
  paddle_paused: "paused in Paddle", paid_period_lapsed: "paid period ran out", admin_change: "changed by site admin", trial_started: "replaced by a trial" };
/** "School Licence (The Materials Shop), trial to 2026-12-12": one licence, short, for the schools list. */
function licenceLine(l) {
  const app = l.app ? ` (${l.app_name})` : " (all apps)";
  const end = l.ends_at ? (l.state === "lapsed" || l.state === "paused" ? `, ${l.state === "paused" ? "since" : "ended"} ${day(l.ends_at)}` : ` to ${day(l.ends_at)}`) : "";
  return `${l.plan_name}${app}: ${(LICENCE[l.state] ?? l.state).toLowerCase()}${end}`;
}
const DATA = { active: "In force", pilot: "None (pilot)", none: "None", read_only: "Ended, read-only", expired: "Ended, due for deletion" };

export const siteAdmin = express.Router();
siteAdmin.use("/admin", express.urlencoded({ extended: false, limit: "16kb" }));

// Every page is in the admin frame: the left menu has Schools, Apps, People and
// Audit log (src/adminshell.js, Dec 19 2026). `sub` lists a page's own parts
// (a school's tabs) under its menu item.
// Pages inside a school (a class, a person, a check page) show that school's
// tabs too, with the tab they belong to marked (res.locals.school, set below).
const page = (res, { title, body, status = 200, sub = null, subLabel, subTitle }) => {
  const sc = res.locals.school;
  if (!sub && sc) ({ sub, subLabel, subTitle } = { sub: schoolSub(sc.base, sc.tab), subLabel: `${sc.name}: sections`, subTitle: sc.name });
  return adminShell(res, { title: `${title} · Site admin`, status, menu: res.locals.menu, path: res.locals.path, sub, subLabel, subTitle, body: `<article class="lg-doc sa">${body}</article>` });
};
const csrfField = (req) => `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
const notice = (text, kind = "success") => (text ? `<p class="kp-alert kp-alert-${kind}" role="status">${esc(text)}</p>` : "");

function problem(res, { status = 400, title = "Not done", text, back }) {
  page(res, { status, title, body: `<h1 class="lg-h1">${esc(title)}</h1><p class="kp-alert kp-alert-warning" role="alert">${esc(text)}</p>
${back ? `<p><a class="kp-btn kp-secondary lg-inline-btn" href="${esc(back)}">Back</a></p>` : ""}` });
}

/** Signed in as an active site admin, or no entry. Refusals are audited. */
async function siteAdminOnly(req, res, next) {
  try {
    const s = await readWebSession(pool, req);
    if (!s) return res.redirect(303, `/account/sign-in?next=${encodeURIComponent(req.originalUrl)}`);
    req.web = s;
    res.locals.menu = await menuFor(pool, s.account);
    res.locals.path = req.originalUrl;
    const inSchool = /^\/admin\/schools\/([0-9a-f-]{36})\/([^?]+)/i.exec(req.originalUrl);
    if (inSchool && UUID.test(inSchool[1]) && s.account.is_platform_admin) {
      const name = (await pool.query(`select name from school where id = $1`, [inSchool[1]])).rows[0]?.name;
      if (name) res.locals.school = { base: `/admin/schools/${inSchool[1]}`, name, tab: tabForPath(inSchool[2]) };
    }
    if (!s.account.is_platform_admin) {
      await audit(pool, { actorAccount: s.account.id, via: WEB_VIA, action: "admin.auth", outcome: "refused", after: { reason: "not_platform_admin", path: req.path } });
      return adminShell(res, { status: 403, menu: res.locals.menu, path: req.originalUrl, title: "Site admins only", body: `<article class="lg-doc"><h1 class="lg-h1">Site admins only</h1>
<p>This part of mr-salih.org is for its site admins.</p><p><a class="kp-btn kp-primary lg-inline-btn" href="/account">My account</a></p></article>` });
    }
    const login = await adminLoginProblem(pool, s.account, { twoStep: s.twoStep });
    if (login) {
      await audit(pool, { actorAccount: s.account.id, via: WEB_VIA, action: "admin.auth", outcome: "refused", after: { reason: login.code, path: req.path } });
      return adminShell(res, { status: 403, menu: res.locals.menu, path: req.originalUrl, title: "Admin login needed", body: `<article class="lg-doc"><h1 class="lg-h1">Admin login needed</h1>
<p class="kp-alert kp-alert-warning" role="alert">${esc(login.text)}</p><p><a class="kp-btn kp-primary lg-inline-btn" href="/account/sign-out">Sign out</a></p></article>` });
    }
    if (req.method === "POST" && req.body?.csrf !== s.csrf) return problem(res, { status: 403, title: "Try again", text: "This form is out of date. Go back, reload the page and try again." });
    next();
  } catch (e) {
    next(e);
  }
}
siteAdmin.use("/admin", siteAdminOnly);

const op = (req, action, args = {}) => adminOp(action, { accountId: req.web.account.id, ...args });

/** Runs a page; a refused admin action (4xx) becomes a readable page, not a crash. */
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e.status && e.status < 500) {
      const m = req.originalUrl.match(/^\/admin\/schools\/([0-9a-f-]{36})(?:\/([^?]*))?/i);
      const back = req.method !== "POST" ? (m ? `/admin/schools/${m[1]}` : "/admin")
        : m ? (/^users\/[0-9a-f-]{36}\//i.test(m[2] ?? "") ? `/admin/schools/${m[1]}/${m[2].split("/").slice(0, 2).join("/")}`
          : /^classes\/[0-9a-f-]{36}/i.test(m[2] ?? "") ? `/admin/schools/${m[1]}/${m[2].split("/").slice(0, 2).join("/")}`
          : `/admin/schools/${m[1]}?tab=${tabForPath(m[2])}`)
        : /^\/admin\/(apps|installation|sign-in-flows|functions)/.exec(req.originalUrl)?.[0] ?? "/admin";
      return problem(res, { status: e.status, text: e.message, back });
    }
    next(e);
  }
};

/**
 * Changes that are hard to undo or send an email show a check page first.
 * The form posts again with confirm=yes and the same fields.
 */
function confirmFirst(req, res, { title, lines, back, button = "Yes, do it" }) {
  if (req.body?.confirm === "yes") return false;
  const keep = Object.entries(req.body ?? {}).filter(([k]) => k !== "csrf" && k !== "confirm")
    .flatMap(([k, v]) => [v].flat().map((x) => `<input type="hidden" name="${esc(k)}" value="${esc(x)}">`)).join("");
  page(res, { title, body: `<h1 class="lg-h1">${esc(title)}</h1>
${lines.map((l) => `<p>${esc(l)}</p>`).join("")}
<form method="post" action="${esc(req.originalUrl)}">${csrfField(req)}${keep}<input type="hidden" name="confirm" value="yes">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">${esc(button)}</button>
<a class="kp-btn kp-secondary lg-inline-btn" href="${esc(back)}">Cancel</a></form>` });
  return true;
}

const statusOf = (s) => schoolStatus({ ...s, data: { state: s.data_agreement?.state, agreement: { is_interim: s.data_agreement?.is_interim }, read_only_until: s.data_agreement?.read_only_until } });

// --- schools --------------------------------------------------------------------

/** The Archive (or Unarchive) button for one school; it asks to confirm first. */
const archiveButton = (req, s, back) => `<form method="post" action="/admin/schools/${s.id}/${s.status === "archived" ? "unarchive" : "archive"}">${csrfField(req)}${hidden("back", back)}
${s.status === "archived" ? iconSubmit("unarchive", "Unarchive", `Unarchive ${s.name}`) : iconSubmit("archive", "Archive", `Archive ${s.name}`)}</form>`;

siteAdmin.get("/admin", handle(async (req, res) => {
  const q = String(req.query.q ?? "").trim().slice(0, 100);
  const verification = ["unverified", "verified", "rejected"].includes(req.query.verification) ? req.query.verification : "";
  const status = ["active", "archived", "all"].includes(req.query.status) ? req.query.status : "active";
  const [overview, { schools }] = [await op(req, "admin.read.overview"), await op(req, "admin.read.schools", { query: { q, verification, status, limit: 200 } })];
  const done = { archived: "School archived.", unarchived: "School unarchived." }[req.query.done];
  const back = `/admin?${new URLSearchParams({ q, verification, status })}`;
  const ver = (s) => ({ verified: "Verified", unverified: "Not verified", rejected: "Rejected" }[s.verification] ?? s.verification);
  page(res, { title: "Schools", body: `<h1 class="lg-h1">Site admin</h1>
<p class="lg-meta">Signed in as ${esc(req.web.account.email ?? req.web.account.username)}. Every page and change here is in the audit log.</p>
<ul class="sa-stats">
<li><strong>${overview.people_active ?? 0}</strong> people</li>
<li><strong>${overview.classes_active ?? 0}</strong> classes</li>
<li><strong>${Object.values(overview.schools_by_verification ?? {}).reduce((a, b) => a + b, 0)}</strong> schools</li>
<li><strong>${overview.memberships_pending ?? 0}</strong> staff waiting for approval</li>
</ul>
<h2>Schools</h2>
${notice(done ? `${done}${req.query.name ? ` (${req.query.name})` : ""}` : "")}
<form class="sa-filter" method="get" action="/admin">
<label class="kp-label" for="q">Name or code</label><input class="kp-input" id="q" name="q" value="${esc(q)}" maxlength="100">
<label class="kp-label" for="verification">Verification</label><select class="kp-input" id="verification" name="verification">
${["", "unverified", "verified", "rejected"].map((v) => `<option value="${v}"${v === verification ? " selected" : ""}>${v ? esc(v[0].toUpperCase() + v.slice(1)) : "Any"}</option>`).join("")}</select>
<label class="kp-label" for="status">Show</label><select class="kp-input" id="status" name="status">
${[["active", "Schools in use"], ["archived", "Archived schools"], ["all", "All schools"]].map(([v, l]) => `<option value="${v}"${v === status ? " selected" : ""}>${l}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Show</button></form>
${schools.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">School</th><th scope="col">Pilot or school-wide</th><th scope="col">Verified</th><th scope="col">Data agreement</th><th scope="col">Licence</th><th scope="col">Members</th><th scope="col"><span class="sa-sr">Archive</span></th></tr></thead><tbody>
${schools.map((s) => `<tr${s.status === "archived" ? ` class="sa-archived"` : ""}><td><a href="/admin/schools/${s.id}">${esc(s.name)}</a><br><span class="lg-small">${esc(s.short_code)}${s.status === "archived" ? ` · <strong>Archived ${day(s.archived_at)}</strong>` : ""}</span></td>
<td>${esc(statusOf(s).split(" · ")[0])}</td><td>${esc(ver(s))}</td>
<td>${esc(DATA[s.data_agreement.state] ?? s.data_agreement.state)}${s.data_agreement.state === "active" && s.data_agreement.is_interim ? " (interim)" : ""}</td>
<td>${s.licences.length ? s.licences.map((l) => (l.state === "lapsed" ? esc(licenceLine(l)) : `<strong>${esc(licenceLine(l))}</strong>`)).join("<br>") : "Free"}</td>
<td>${s.active_members}${s.pending_members ? `, ${s.pending_members} waiting` : ""}</td>
<td>${archiveButton(req, s, back)}</td></tr>`).join("")}
</tbody></table></div>` : `<p>No schools match${status === "active" ? `. Archived schools are hidden: choose "Archived schools" to see them` : ""}.</p>`}` });
}));

// The school page is in tabs (Leroy, Dec 6 2026): ?tab=<key>. Each tab is its
// own page load, so it works without scripts and each change comes back to it.
const TABS = [
  ["school", "School"], ["agreement", "Data agreement"], ["settings", "Settings and breach contact"], ["licences", "Licences"], ["apps", "Apps"],
  ["roles", "Roles"], ["staff", "Staff invitations"], ["classes", "Classes"], ["users", "Users"], ["members", "Class membership"],
];
const SCHOOL_OFF = `<p class="kp-alert kp-alert-warning">New school accounts are switched off. Switch School on at <a href="/admin/sign-in-flows">Sign In Flows</a> first.</p>`;
const TAB_KEYS = new Set(TABS.map(([k]) => k));
const tabOf = (v) => (TAB_KEYS.has(v) ? v : "school");
/** Which tab a change under /admin/schools/:id/... returns to. */
function tabForPath(rest) {
  const first = String(rest ?? "").split("/").filter(Boolean)[0] ?? "";
  return { agreement: "agreement", apps: "apps", "licensed-classes": "apps", roles: "roles", invitations: "staff", classes: "classes", users: "users", members: "members" }[first] ?? "school";
}
const DONE = {
  details: "Saved.", verification: "Verification saved.", rollout: "Pilot setting saved.", agreement: "Agreement recorded.", agreement_end: "Agreement ended.",
  app: "App saved.", roles: "Roles saved.", role_added: "Role added.", role_renamed: "Role renamed.", role_archived: "Role archived.", role_restored: "Role restored.", revoke: "Invitation withdrawn.", classes: "Classes saved.", class_new: "Class made.", imported: "Imported.", class_saved: "Class saved.",
  class_off: "Class disabled.", class_on: "Class enabled again.", user_new: "User made. Give them their login and password.", user_saved: "Saved.",
  password_set: "New password set.", password_email: "Password email sent.", login_on: "Login switched on.", login_off: "Login switched off.",
  membership: "Membership changed.", role_given: "Role added.", member_added: "Added to the class.", join_approved: "Let into the class.", join_rejected: "Request turned down.", member_removed: "Taken out of the class.",
};
const JOIN = { open: "Open (teacher still approves)", approval: "Teacher approves each pupil", closed: "Closed: no new pupils" };
/** The school's tabs, for the left menu under Schools (they were a row of tabs on the page until Dec 19 2026). */
const schoolSub = (base, active) => TABS.map(([k, label]) => ({ href: `${base}?tab=${k}`, label, current: k === active }));
const copyBtn = (text, label = "Copy link") => `<button class="kp-btn kp-secondary sa-icon-btn" type="button" data-copy="${esc(text)}" data-copied-icon="${esc(svg("check"))}" aria-label="${esc(label)}" title="${esc(label)}" hidden>${svg("copy")}</button>`;
/** The class's join link for pupils, with a copy button, and why it may not work. */
function joinLinkBox(c) {
  if (!c.join_code) return `<p class="sa-joinlink">This class has no join link.</p>`;
  const url = joinUrl(c.join_code);
  const off = c.status !== "active" ? "The class is disabled, so the link doesn't work until it is enabled again."
    : c.join_policy === "closed" ? "Joining is closed, so the link doesn't work until joining is opened below." : "";
  return `<div class="sa-joinlink"><p class="kp-label">Class link for pupils</p>
<p><a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a> ${copyBtn(url)}</p>
<p class="lg-small">Join code <code>${esc(c.join_code)}</code>. Pupils open the link, or type the code, to join.${off ? ` <strong>${esc(off)}</strong>` : ""}</p></div>`;
}
const classLabel = (c) => (c.code ? `${c.code}${c.name && c.name !== c.code ? ` · ${c.name}` : ""}` : c.name ?? "");
const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const pager = (href, offset, count, size = 200) => (offset > 0 || count === size)
  ? `<p class="lg-small">${offset > 0 ? `<a href="${esc(href(Math.max(offset - size, 0)))}">Previous ${size}</a> ` : ""}${count === size ? `<a href="${esc(href(offset + size))}">Next ${size}</a>` : ""}</p>` : "";

siteAdmin.get("/admin/schools/:id", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  const tab = tabOf(req.query.tab);
  const r = await op(req, "admin.read.school", { params: { id: req.params.id } });
  const { school: s, data_agreement: ag } = r;
  const base = `/admin/schools/${s.id}`;
  const csrf = csrfField(req) + hidden("tab", tab);
  const done = req.query.done === "email_check" ? `Email check sent${req.query.to ? ` to ${req.query.to}` : ""}.`
    : req.query.done === "invite" ? `Invitation sent${req.query.to ? ` to ${req.query.to}` : ""}.`
    : req.query.done === "imported" ? `Imported: ${plural(Number.parseInt(req.query.added, 10) || 0, "person", "people")} added to the class.` : DONE[req.query.done];
  // The school's own names for its roles (Leroy, Dec 15 2026; src/schoolroles.js).
  const label = Object.fromEntries(r.role_list.map((x) => [x.role, x.label]));
  const nm = (k) => label[k] ?? ROLE[k] ?? k;
  const inUse = r.role_list.filter((x) => !x.archived).map((x) => x.role);
  const members = Object.entries(s.members_by_role ?? {}).map(([k, n]) => `${n} ${nm(k).toLowerCase()}${n === 1 ? "" : "s"}`).join(", ") || "no members yet";
  const ctx = { req, s, r, ag, base, csrf, nm, inUse };
  const body = await TAB_BODY[tab](ctx);
  page(res, { title: s.name, body: `<p class="lg-small"><a href="/admin">All schools</a></p>
<h1 class="lg-h1">${esc(s.name)}</h1>
${statusBadges(statusOf({ ...s, data_agreement: { state: ag.state, is_interim: ag.current?.is_interim, read_only_until: ag.read_only_until } }))}
${facts([["Code", `<code>${esc(s.short_code)}</code>`], ["Place", `${esc(s.city ?? "")}${s.city ? ", " : ""}${esc(s.country_code)}`], ["Classes", String(s.classes)],
  ["Members", `${esc(members)}${s.pending_members ? `, <strong>${s.pending_members} waiting for approval</strong>` : ""}`],
  ["School id", `<code>${esc(s.id)}</code>`], ["Group", `<code>${esc(s.group_id)}</code>${s.schools_in_group > 1 ? ` (${esc(s.group_name)}, ${s.schools_in_group} schools)` : ""}`]])}
${s.status === "archived" ? `<div class="kp-alert kp-alert-warning sa-archived-note" role="status"><p><strong>Archived ${day(s.archived_at)}.</strong>
Its classes are disabled and its members can't use it${s.archive_note ? `. Note: ${esc(s.archive_note)}` : ""}.
${plural(s.classes_archived_with_school, "class", "classes")} and ${plural(s.members_archived_with_school, "membership")} come back if you unarchive it.</p>
${archiveButton(req, s, base)}</div>` : ""}
<section class="sa-panel" aria-label="${esc(TABS.find(([k]) => k === tab)[1])}">
${notice(done)}
${body}
</section>`, sub: schoolSub(base, tab), subLabel: `${s.name}: sections`, subTitle: s.name });
}));

const TAB_BODY = {
  // GDPR day 3 (src/schoolsettings.js): read-only here, because only the school changes these.
  settings: async ({ req, r }) => {
    const b = (await op(req, "admin.read.breach_contact", { params: { id: r.school.id } })).breach_contact;
    const v = r.settings;
    const parts = [["pupils", "Pupils"], ["parents", "Parents"], ["data_use", "Data use"]];
    return `<h2>Settings</h2>
<p>The school's admins set these on their school page. Site admins can't change them.</p>
${facts(parts.map(([p, label]) => [label, SETTINGS.filter((x) => x.part === p).map((x) => `${esc(x.label)}: <strong>${v[x.key] ? "on" : "off"}</strong>`).join("<br>")]))}
<h2>Breach contact</h2>
<p>Who to tell within 24 hours if this school's data is in a breach.</p>
${facts([["Contact", b.contact === "person" ? esc(b.people[0]?.name ?? "") : `School admins${b.people.length ? `: ${esc(b.people.map((p) => p.name).join(", "))}` : " (<strong>none yet</strong>)"}`],
  ...(b.chosen_has_left ? [["Note", "<strong>The chosen person has left; the school admins are the contact.</strong>"]] : []),
  ["Email to", b.recipients.length ? b.recipients.map((x) => `<a href="mailto:${esc(x.email)}">${esc(x.email)}</a>`).join(", ") : "<strong>no address</strong>"],
  ["Alert by", b.method === "email_and_phone" ? `Email and a phone call to ${esc(b.phone)}` : "Email"]])}`;
  },

  school: ({ s, base, csrf }) => {
    const today = localToday();
    return `<h2>Verification</h2>
<p>To verify, the school needs a website, its own email domain and a confirmed address on that domain. Check the website yourself first.</p>
<ul>
<li>Website: ${s.website ? `<a href="${esc(s.website)}" target="_blank" rel="noopener noreferrer">${esc(s.website)}</a>` : "<strong>not set</strong>"}</li>
<li>Email domain: ${s.email_domain ? esc(s.email_domain) : "<strong>not set</strong>"}</li>
<li>Address on the domain: ${s.school_email_confirmed ? "confirmed" : "<strong>not confirmed yet</strong>"}</li>
<li>Decision: ${esc(s.verification)}${s.verified_at ? `, ${day(s.verified_at)}` : ""}${s.verification_note ? ` (${esc(s.verification_note)})` : ""}</li>
</ul>
<details${!s.website || !s.email_domain ? " open" : ""}><summary>Website and email domain</summary>
<form class="kp-form" method="post" action="${base}/details">${csrf}
<div class="kp-field"><label class="kp-label" for="website">Website</label><input class="kp-input" id="website" name="website" type="url" value="${esc(s.website ?? "")}" placeholder="https://school.edu.sa" maxlength="200"></div>
<div class="kp-field"><label class="kp-label" for="email_domain">Email domain</label><input class="kp-input" id="email_domain" name="email_domain" value="${esc(s.email_domain ?? "")}" placeholder="school.edu.sa" maxlength="100"></div>
<button class="kp-btn kp-secondary" type="submit">Save</button></form></details>
${s.email_domain && !s.school_email_confirmed ? `<details open><summary>Check an address on ${esc(s.email_domain)}</summary>
<p>UMS emails a link. The school's contact presses Confirm on it.</p>
<form class="kp-form" method="post" action="${base}/email-check">${csrf}
<div class="kp-field"><label class="kp-label" for="check_email">School address</label><input class="kp-input" id="check_email" name="email" type="email" required maxlength="200" placeholder="office@${esc(s.email_domain)}"></div>
<button class="kp-btn kp-secondary" type="submit">Send the check</button></form></details>` : ""}
<form class="kp-form" method="post" action="${base}/verification">${csrf}
<div class="kp-field"><label class="kp-label" for="decision">Decision</label><select class="kp-input" id="decision" name="decision">
${["verified", "rejected", "unverified"].map((v) => `<option value="${v}"${v === s.verification ? " selected" : ""}>${{ verified: "Verified", rejected: "Rejected", unverified: "Not decided (unverified)" }[v]}</option>`).join("")}</select></div>
<div class="kp-field"><label class="kp-label" for="note">Note (optional)</label><input class="kp-input" id="note" name="note" maxlength="300" value="${esc(s.verification_note ?? "")}"></div>
<button class="kp-btn kp-primary" type="submit">Save decision</button></form>

${!installation().schoolPilots ? "" : `<h2>Pilot or school-wide</h2>
<p>During a pilot, all classes work as normal without verification or a data agreement. After its last day, the school needs both.</p>
<form class="kp-form" method="post" action="${base}/rollout">${csrf}
<fieldset class="sa-radios"><legend class="kp-label">Status</legend>
<label class="kp-check"><input type="radio" name="rollout" value="pilot"${s.rollout === "pilot" ? " checked" : ""}><span>Pilot</span></label>
<label class="kp-check"><input type="radio" name="rollout" value="school_wide"${s.rollout !== "pilot" ? " checked" : ""}><span>School-wide</span></label></fieldset>
<div class="kp-field"><label class="kp-label" for="pilot_until">Last day of the pilot (blank = no end date)</label><input class="kp-input" id="pilot_until" name="pilot_until" type="date" value="${esc(day(s.pilot_until))}" min="${today}"></div>
<button class="kp-btn kp-primary" type="submit">Save</button></form>`}
${s.status === "archived" ? "" : `<h2>Archive the school</h2>
<p>For a school that has left, or a test school you no longer need. Its classes are disabled, its staff and pupils can't use it, and it is hidden from the Schools list. Nothing is deleted, and you can unarchive it.</p>
<form class="kp-form" method="post" action="${base}/archive">${csrf}${hidden("back", base)}
<div class="kp-field"><label class="kp-label" for="archive_note">Why (optional, shown on the school page)</label><input class="kp-input" id="archive_note" name="note" maxlength="300"></div>
<button class="kp-btn kp-secondary" type="submit">Archive the school</button></form>`}`;
  },

  agreement: ({ r, ag, base, csrf }) => {
    const today = localToday();
    return `<h2>Data agreement</h2>
<p><strong>${esc(DATA[ag.state] ?? ag.state)}</strong>${ag.read_only_until ? `, read-only until ${day(ag.read_only_until)}` : ""}.
${ag.current ? ` Version ${esc(ag.current.version)}${ag.current.is_interim ? " (interim)" : ""}, ${ag.current.method === "recorded" ? "recorded" : "signed online"} ${day(ag.current.signed_at)}, signer's role ${esc(ag.current.signer_role)}.` : ""}
${ag.needs_new_version ? " A newer version is ready for the school to sign." : ""}</p>
${ag.history.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Version</th><th scope="col">Signed</th><th scope="col">Signer</th><th scope="col">How</th><th scope="col">Ended</th></tr></thead><tbody>
${ag.history.map((h) => `<tr><td>${esc(h.version)}${h.is_interim ? " (interim)" : ""}</td><td>${day(h.signed_at)}</td><td>${esc(h.signer ?? "")}${h.signer_role ? `, ${esc(h.signer_role)}` : ""}</td>
<td>${h.recorded ? "Recorded by site admin" : "Signed online"}</td><td>${h.ended_at ? `${day(h.ended_at)}${h.ended_reason ? ` (${esc(h.ended_reason)})` : ""}` : ""}</td></tr>`).join("")}
</tbody></table></div>` : ""}
<details${ag.state !== "active" ? " open" : ""}><summary>Record an agreement signed elsewhere</summary>
<p>For paper or interim agreements. The signer must be one of the school's admins.${ag.current ? " This replaces the agreement in force." : ""}</p>
${r.school_admins.length ? `<form class="kp-form" method="post" action="${base}/agreement">${csrf}
<div class="kp-field"><label class="kp-label" for="signer">Signer</label><select class="kp-input" id="signer" name="signer_person_id" required>
${r.school_admins.map((p) => `<option value="${esc(p.person_id)}">${esc(p.name)} (${esc(p.person_id.slice(0, 8))})</option>`).join("")}</select></div>
<div class="kp-field"><label class="kp-label" for="signer_role">Signer's role at the school</label><input class="kp-input" id="signer_role" name="signer_role" required maxlength="80" placeholder="Principal"></div>
<div class="kp-field"><label class="kp-label" for="version">Version</label><input class="kp-input" id="version" name="version" required maxlength="60" value="${esc(ag.current_version)}"></div>
<div class="kp-field"><label class="kp-label" for="signed_at">Date signed</label><input class="kp-input" id="signed_at" name="signed_at" type="date" max="${today}" value="${today}"></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="interim" value="yes"${isPlaceholderVersion(ag.current_version) ? " checked" : ""}><span>Interim agreement</span></label>
<div class="kp-field"><label class="kp-label" for="ag_note">Note (optional)</label><input class="kp-input" id="ag_note" name="note" maxlength="300"></div>
<button class="kp-btn kp-primary" type="submit">Record the agreement</button></form>`
  : `<p>The school has no active school admin yet. Invite one in the Staff invitations tab first.</p>`}</details>
${ag.state === "active" ? `<details><summary>End the agreement</summary>
<p>The school's data becomes read-only for 12 months, then is deleted. Recording or signing again in that time brings it all back.</p>
<form class="kp-form" method="post" action="${base}/agreement/end">${csrf}
<div class="kp-field"><label class="kp-label" for="reason">Reason</label><input class="kp-input" id="reason" name="reason" required maxlength="300"></div>
<button class="kp-btn kp-secondary" type="submit">End the agreement</button></form></details>` : ""}`;
  },

  licences: ({ s, r }) => `<h2>Licences</h2>
${r.licences.length ? `<p>Licences belong to the school's group${s.schools_in_group > 1 ? `, so they cover all ${s.schools_in_group} of its schools` : ""}. One per app; the latest is shown, running or not.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">App</th><th scope="col">Plan</th><th scope="col">Status</th><th scope="col">How</th><th scope="col">Started</th><th scope="col">Ends</th></tr></thead><tbody>
${r.licences.map((l) => `<tr><td>${esc(l.app ? l.app_name : "All apps")}</td><td>${esc(l.plan_name)} <span class="lg-small">${esc(l.plan_code)}</span></td>
<td>${l.state === "lapsed" ? esc(LICENCE[l.state]) : `<strong>${esc(LICENCE[l.state] ?? l.state)}</strong>`}${l.ended_reason && l.state !== "paused" ? `<br><span class="lg-small">${esc(ENDED[l.ended_reason] ?? l.ended_reason)}</span>` : ""}</td>
<td>${esc(HOW[l.source] ?? l.source)}</td><td>${day(l.starts_at)}</td><td>${l.ends_at ? day(l.ends_at) : "No end date"}</td></tr>`).join("")}
</tbody></table></div>` : `<p>No licence: the school is on the free plan for every app.</p>`}`,

  apps: async ({ req, s, r, base, csrf }) => {
    const lc = await op(req, "admin.read.licensed_classes", { params: { id: s.id } });
    return `<h2>Apps</h2>
${r.apps.length ? `<p>The school's admins switch apps on. You can too. Only approved apps are listed.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">App</th><th scope="col">Status</th><th scope="col">Since</th><th scope="col"></th></tr></thead><tbody>
${r.apps.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.enabled ? "<strong>On</strong>" : "Off"}</td><td>${day(a.changed_at)}</td>
<td><form method="post" action="${base}/apps/${encodeURIComponent(a.app)}">${csrf}<input type="hidden" name="enabled" value="${a.enabled ? "no" : "yes"}">
<button class="kp-btn kp-secondary sa-small-btn" type="submit">${a.enabled ? "Switch off" : "Switch on"}</button></form></td></tr>`).join("")}
</tbody></table></div>` : `<p>No apps are approved yet. <a href="/admin/apps">Approve apps</a>.</p>`}
${classChoiceSection(s, lc.apps, lc.classes, csrf, `${base}/licensed-classes`)}`;
  },

  // Roles per school (Leroy, Dec 14-15 2026; src/schoolroles.js): add, rename, archive, restore.
  roles: ({ r, s, base, csrf }) => {
    const row = (x) => `<tr${x.archived ? ` class="sa-archived"` : ""}><td><form class="sa-rename" method="post" action="${base}/roles/${esc(x.role)}/rename">${csrf}
<label class="sa-sr" for="rn_${esc(x.role)}">Name for ${esc(x.label)}</label><input class="kp-input" id="rn_${esc(x.role)}" name="label" value="${esc(x.label)}" maxlength="60"${x.standard ? "" : " required"}>
${iconSubmit("check", "Save the name", `Save the name for ${x.label}`)}</form></td>
<td>${x.standard ? `Standard${x.own_label ? ` (${esc(ROLE[x.role])})` : ""}` : "Added by the school"}${x.staff ? "" : ", pupils"}<br><code class="lg-small">${esc(x.role)}</code></td>
<td>${x.archived ? `Archived ${day(x.archived_at)}` : "In use"}</td><td>${x.active_members}</td>
<td>${x.always_on ? `<span class="lg-small">Always in use</span>` : `<form method="post" action="${base}/roles/${esc(x.role)}/${x.archived ? "restore" : "archive"}">${csrf}
${x.archived ? iconSubmit("unarchive", "Restore", `Restore the ${x.label} role`) : iconSubmit("archive", "Archive", `Archive the ${x.label} role`)}</form>`}</td></tr>`;
    return `<h2>Roles</h2>
<p>The roles people can have at this school. Only roles in use can be given here: in Add a role, Make a user, staff invitations, the Claude connector and apps.</p>
<ul><li><strong>Rename</strong> a role to the school's own name. Apps still see the same role, so nothing breaks. Clear a standard role's name to put its standard name back.</li>
<li><strong>Archive</strong> a role to take it away from everyone at this school who has it, and withdraw open invitations for it. You see what will change first. School admin can't be archived.</li>
<li><strong>Restore</strong> an archived role to use it again. It gives the role back to no one.</li></ul>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Name</th><th scope="col">Kind</th><th scope="col">Status</th><th scope="col">Active people</th><th scope="col"><span class="sa-sr">Archive or restore</span></th></tr></thead><tbody>
${r.role_list.map(row).join("")}
</tbody></table></div>
<h3>Add a role</h3>
<p>A role the school adds is a staff role with no classes, like Technician. Apps see it as a new role and decide what it may do.</p>
<form class="sa-filter" method="post" action="${base}/roles/add">${csrf}
<label class="kp-label" for="role_new">Name</label><input class="kp-input" id="role_new" name="label" required maxlength="60" placeholder="Exams officer">
${iconSubmit("plus", "Add the role", `Add a role at ${s.name}`, "kp-primary")}</form>`;
  },

  staff: ({ s, r, base, csrf, nm, inUse }) => `<h2>School admins and staff invitations</h2>
<p>School admins: ${r.school_admins.length ? r.school_admins.map((p) => `<a href="${base}/users/${esc(p.person_id)}">${esc(p.name)}</a>`).join(", ") : "none yet"}.</p>
<p>An invitation lets someone join with a login they already have, or make one. To make a login for them yourself, use the Users tab.</p>
${!installation().school ? SCHOOL_OFF : !isSchoolOpen(s) ? `<p class="kp-alert kp-alert-warning">Verify the school, ${installation().schoolPilots ? "or start its pilot, " : ""}before inviting staff.</p>` : `<form class="kp-form" method="post" action="${base}/invitations">${csrf}
<div class="kp-field"><label class="kp-label" for="inv_email">Email (on the school's domain where it has one)</label><input class="kp-input" id="inv_email" name="email" type="email" required maxlength="200"></div>
<div class="kp-field"><label class="kp-label" for="inv_role">Role</label><select class="kp-input" id="inv_role" name="role">
${inUse.filter((k) => k !== "pupil").map((k) => `<option value="${esc(k)}"${k === "teacher" ? " selected" : ""}>${esc(nm(k))}</option>`).join("")}</select></div>
<button class="kp-btn kp-primary" type="submit">Send the invitation</button></form>`}
${r.invitations.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Expires</th><th scope="col"></th></tr></thead><tbody>
${r.invitations.map((i) => `<tr><td>${esc(i.email)}</td><td>${esc(nm(i.role))}</td><td>${esc(i.status)}${i.status === "open" && !i.sent ? " (not emailed)" : ""}</td><td>${day(i.expires_at)}</td>
<td>${i.status === "open" ? `<form method="post" action="${base}/invitations/${esc(i.id)}/revoke">${csrf}${iconSubmit("cross", "Withdraw the invitation", `Withdraw the invitation to ${i.email}`)}</form>` : ""}</td></tr>`).join("")}
</tbody></table></div>` : ""}`,

  classes: async ({ req, s, base, csrf }) => {
    // A text filter over the table (Leroy, Dec 11 2026), not a Show dropdown.
    // It works without scripts (the form reloads the page); with scripts the
    // rows filter as you type (public/js/table-filter.js).
    const q = String(req.query.q ?? "").trim().slice(0, 100);
    const withDisabled = req.query.disabled === "yes" || req.query.status === "all" || req.query.status === "archived";
    const { classes } = await op(req, "admin.read.classes", { query: { school_id: s.id, status: withDisabled ? "" : "active", q, limit: 200 } });
    const canMake = s.verification === "verified" && s.status !== "archived";
    const disabled = classes.filter((c) => c.status !== "active").length;
    return `<h2>Classes</h2>
<details class="sa-make"${classes.length && req.query.make !== "yes" ? "" : " open"}><summary class="kp-btn kp-primary sa-summary-btn">Make a class</summary>
${canMake ? `<form class="kp-form" method="post" action="${base}/classes">${csrf}
${classFields({})}
<button class="kp-btn kp-primary" type="submit">Make the class</button></form>
<p class="lg-small">Next you can import pupils from another class, add people in the Class membership tab, or give pupils its join code.</p>`
  : `<p class="kp-alert kp-alert-warning">Classes can be made here only in a verified school${s.status === "archived" ? " that is not archived" : ""}.</p>`}</details>
<form class="sa-filter" method="get" action="${base}" role="search">${hidden("tab", "classes")}
<label class="kp-label" for="cl_q">Find a class (name, code or subject)</label><input class="kp-input" id="cl_q" name="q" type="search" value="${esc(q)}" maxlength="100" data-filter-rows="sa-class-rows" autocomplete="off">
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="disabled" value="yes"${withDisabled ? " checked" : ""}><span>Include disabled classes</span></label>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
${classes.length ? `<p class="lg-small" data-filter-count="sa-class-rows" data-noun="classes">${classes.length}${classes.length === 200 ? "+" : ""} classes${disabled ? `, ${disabled} disabled` : ""}.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Class</th><th scope="col">Subject</th><th scope="col">Year</th><th scope="col">Teachers</th><th scope="col">Pupils</th><th scope="col">Join code and link</th><th scope="col">Status</th><th scope="col"></th></tr></thead><tbody id="sa-class-rows">
${classes.map((c) => `<tr data-label="${esc([c.code, c.name, c.subject].filter(Boolean).join(" "))}"${c.status === "active" ? "" : ` class="sa-archived"`}><td><a href="${base}/classes/${c.id}">${esc(classLabel(c))}</a></td><td>${esc(c.subject ?? "")}</td><td>${esc(c.year_group ?? "")}</td>
<td>${c.teachers}</td><td>${c.pupils}</td><td class="sa-nowrap">${c.join_code ? `<code>${esc(c.join_code)}</code> ${copyBtn(joinUrl(c.join_code))}` : ""}</td><td>${c.status === "active" ? "Active" : "Disabled"}</td>
<td><span class="sa-actions">${iconLink(`${base}/classes/${c.id}`, "edit", "Edit", `Edit ${classLabel(c)}`)}${iconLink(`${base}?tab=members&amp;class=${c.id}`, "people", "Members", `Members of ${classLabel(c)}`)}${c.status === "active" ? iconLink(`${base}/classes/${c.id}/import`, "import", "Import pupils", `Import pupils into ${classLabel(c)}`) : ""}</span></td></tr>`).join("")}
</tbody></table></div>
<p class="lg-small" data-filter-none="sa-class-rows" hidden>No classes match.</p>` : `<p>No classes${q ? ` match "${esc(q)}"` : ""}${!withDisabled ? ". Disabled classes are hidden: tick Include disabled classes to see them" : ""}.</p>`}`;
  },

  users: async ({ req, s, r, base, csrf, nm, inUse }) => {
    const name = String(req.query.first_name ?? "").trim().slice(0, 60);
    const role = r.role_list.some((x) => x.role === req.query.role) ? req.query.role : "";
    const offset = Math.max(Number.parseInt(req.query.offset ?? "0", 10) || 0, 0);
    const email = String(req.query.email ?? "").trim().slice(0, 254);
    const emailShort = email.length > 0 && email.length < 3;
    const { people } = await op(req, email && !emailShort ? "admin.read.people_by_login" : "admin.read.people",
      { query: { school_id: s.id, first_name: name, role, limit: 200, offset, ...(email && !emailShort ? { login: email } : {}) } });
    const loginOf = new Map(people.length ? (await op(req, "admin.read.person_logins", { body: { person_ids: people.map((p) => p.person_id) } }))
      .logins.map((x) => [x.person_id, x.email ?? x.username]) : []);
    const href = (o) => `${base}?tab=users&first_name=${encodeURIComponent(name)}&email=${encodeURIComponent(email)}&role=${role}&offset=${o}`;
    const here = (p) => p.memberships.filter((m) => m.school_id === s.id);
    return `<h2>Users</h2>
<p>People show as their id, first name and family initial, and how they sign in (with the email or username for staff). Open someone to see their sign-in details, change their name, reset their password, or switch their login or roles.</p>
<details><summary>Make a user</summary>
${!installation().school ? SCHOOL_OFF : s.verification !== "verified" ? `<p class="kp-alert kp-alert-warning">People can be added here only in a verified school.</p>` : `<p>Makes a login and puts the person in this school at once. Someone who already has a login (at another school, say) can't be made again: send them a staff invitation instead.</p>
<form class="kp-form" method="post" action="${base}/users" autocomplete="off">${csrf}
<div class="kp-field"><label class="kp-label" for="u_given">First name (not needed for a pupil)</label><input class="kp-input" id="u_given" name="given_name" maxlength="80"></div>
<div class="kp-field"><label class="kp-label" for="u_family">Family name (not needed for a pupil)</label><input class="kp-input" id="u_family" name="family_name" maxlength="80"></div>
<div class="kp-field"><label class="kp-label" for="u_role">Role</label><select class="kp-input" id="u_role" name="role">
${[...inUse.filter((k) => k === "teacher" || k === "pupil"), ...inUse.filter((k) => k !== "teacher" && k !== "pupil")].map((k) => `<option value="${esc(k)}">${esc(nm(k))}</option>`).join("")}</select></div>
<div class="kp-field"><label class="kp-label" for="u_login">Login: a username (3 to 30 letters, numbers, - or _), or an email address for staff</label><input class="kp-input" id="u_login" name="login" required maxlength="254" autocapitalize="none" spellcheck="false"></div>
<div class="kp-field"><label class="kp-label" for="u_pw">Password (at least 8 characters)</label><input class="kp-input" id="u_pw" name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="temporary" value="yes" checked><span>They choose a new password the first time they sign in</span></label>
<button class="kp-btn kp-primary" type="submit">Make the user</button></form>`}</details>
<form class="sa-filter" method="get" action="${base}">${hidden("tab", "users")}
<label class="kp-label" for="u_first">First name starts with</label><input class="kp-input" id="u_first" name="first_name" value="${esc(name)}" maxlength="60">
<label class="kp-label" for="u_email">Email or username contains</label><input class="kp-input" id="u_email" name="email" type="search" value="${esc(email)}" maxlength="254" autocapitalize="none" spellcheck="false">
<label class="kp-label" for="u_rolef">Role</label><select class="kp-input" id="u_rolef" name="role"><option value="">Any</option>
${r.role_list.map((x) => `<option value="${esc(x.role)}"${x.role === role ? " selected" : ""}>${esc(x.label)}${x.archived ? " (archived)" : ""}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Show</button></form>
${emailShort ? `<p class="kp-alert kp-alert-warning">Type at least 3 characters of the email or username.</p>` : ""}
${people.length ? `<p class="lg-small">${offset ? `${offset + 1} to ${offset + people.length}` : people.length}${people.length === 200 ? "+" : ""} shown.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Person</th><th scope="col">Id</th><th scope="col">Role here</th><th scope="col">Signs in with</th><th scope="col">Last sign-in</th></tr></thead><tbody>
${people.map((p) => `<tr><td><a href="${base}/users/${p.person_id}">${esc(p.name)}</a></td><td><code>${esc(p.person_id.slice(0, 8))}</code></td>
<td>${esc(here(p).map((m) => `${m.role_name ?? nm(m.role)}${m.status !== "active" ? ` (${m.status})` : ""}`).join(", "))}</td>
<td>${esc(SIGN_IN_LABEL[p.sign_in] ?? p.sign_in)}${loginOf.has(p.person_id) ? `: <code>${esc(loginOf.get(p.person_id))}</code>` : ""}${p.account_status !== "active" ? `, <strong>${esc(p.account_status)}</strong>` : ""}</td><td>${p.last_login_at ? day(p.last_login_at) : "Never"}</td></tr>`).join("")}
</tbody></table></div>${pager(href, offset, people.length)}` : `<p>Nobody found.</p>`}`;
  },

  members: async ({ req, s, base, csrf }) => {
    const { classes } = await op(req, "admin.read.classes", { query: { school_id: s.id, status: "active", limit: 200 } });
    const classId = UUID.test(req.query.class ?? "") ? req.query.class : "";
    // Classes are chosen with a text filter, never a dropdown (Leroy's standing rule, Dec 11 2026).
    const picker = `<p><a href="${base}?tab=members">Choose another class</a></p>`;
    if (!classId) {
      const q = String(req.query.q ?? "").trim().slice(0, 100);
      const label = (c) => [c.code, c.name, c.subject].filter(Boolean).join(" ");
      const shown = q ? classes.filter((c) => label(c).toLowerCase().includes(q.toLowerCase())) : classes;
      return `<h2>Class membership</h2>
<p>Who teaches and who is in each class. Open a class to add or take out people.</p>
<form class="sa-filter" method="get" action="${base}" role="search">${hidden("tab", "members")}
<label class="kp-label" for="m_q">Find a class (name, code or subject)</label><input class="kp-input" id="m_q" name="q" type="search" value="${esc(q)}" maxlength="100" data-filter-rows="sa-member-classes" autocomplete="off">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
${shown.length ? `<p class="lg-small" data-filter-count="sa-member-classes" data-noun="classes">${shown.length} classes.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Class</th><th scope="col">Teachers</th><th scope="col">Pupils</th><th scope="col">Waiting to join</th><th scope="col"></th></tr></thead><tbody id="sa-member-classes">
${shown.map((c) => `<tr data-label="${esc(label(c))}"><td><a href="${base}?tab=members&amp;class=${c.id}">${esc(classLabel(c))}</a></td><td>${c.teachers}</td><td>${c.pupils}</td><td>${c.waiting ? `<strong>${c.waiting}</strong>` : "0"}</td><td>${iconLink(`${base}?tab=members&amp;class=${c.id}`, "people", "Members", `Members of ${classLabel(c)}`)}</td></tr>`).join("")}
</tbody></table></div>
<p class="lg-small" data-filter-none="sa-member-classes" hidden>No classes match.</p>` : classes.length ? `<p>No classes match "${esc(q)}".</p>` : `<p>No active classes. Make one in the Classes tab.</p>`}`;
    }
    const { class: c, members: list } = await op(req, "admin.read.class", { params: { id: classId } });
    if (c.school_id !== s.id) return `${picker}<p>That class is not at this school.</p>`;
    const role = req.query.role === "teacher" ? "teacher" : "pupil";
    // One box: start of a first or family name, or part of an email or username (Leroy, Dec 11 2026).
    const name = String(req.query.find ?? req.query.first_name ?? "").trim().slice(0, 254);
    const offset = Math.max(Number.parseInt(req.query.offset ?? "0", 10) || 0, 0);
    const { people } = await op(req, name ? "admin.read.people_search" : "admin.read.people",
      { query: { school_id: s.id, role, status: "active", limit: 200, offset, ...(name ? { text: name } : {}) } });
    const inClass = new Set(list.filter((m) => m.role === role).map((m) => m.person_id));
    const can = people.filter((p) => !inClass.has(p.person_id) && p.memberships.some((m) => m.school_id === s.id && m.role === role && m.status === "active"));
    // Email (or username) where it may show: staff only, never a pupil's or guardian's; otherwise the short id.
    const shownIds = [...new Set([...can.map((p) => p.person_id), ...list.map((m) => m.person_id)])];
    const loginOf = new Map(shownIds.length ? (await op(req, "admin.read.person_logins", { body: { person_ids: shownIds } }))
      .logins.map((x) => [x.person_id, x.email ?? x.username]) : []);
    const loginCell = (id) => loginOf.get(id) ? `<span class="sa-link">${esc(loginOf.get(id))}</span>` : `<code>${esc(id.slice(0, 8))}</code>`;
    const href = (o) => `${base}?tab=members&class=${classId}&role=${role}&find=${encodeURIComponent(name)}&offset=${o}`;
    const STATUS = { active: "In the class", pending: "Waiting for the teacher", left: "Left" };
    const table = (who) => {
      const rows = list.filter((m) => m.role === who);
      return rows.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Person</th><th scope="col">Email or id</th><th scope="col">Status</th><th scope="col"></th></tr></thead><tbody>
${rows.map((m) => `<tr><td><a href="${base}/users/${m.person_id}">${esc(m.name)}</a></td><td>${loginCell(m.person_id)}</td><td>${esc(STATUS[m.status] ?? m.status)}</td>
<td><span class="sa-actions">${m.status === "pending" ? ["approve", "reject"].map((v) => `<form method="post" action="${base}/members/decide">${csrf}${hidden("class_id", classId)}${hidden("person_id", m.person_id)}${hidden("decision", v)}
${v === "approve" ? iconSubmit("check", "Let in", `Let ${m.name} in`, "kp-primary") : iconSubmit("cross", "Turn down", `Turn down ${m.name}`)}</form>`).join("")
  : `<form method="post" action="${base}/members/remove">${csrf}${hidden("class_id", classId)}${hidden("person_id", m.person_id)}${hidden("role", m.role)}
${iconSubmit("remove", "Take out of the class", `Take ${m.name} out of the class`)}</form>`}</span></td></tr>`).join("")}
</tbody></table></div>` : `<p>None.</p>`;
    };
    return `<h2>Class membership</h2>${picker}
<h3>${esc(classLabel(c))}</h3>
${joinLinkBox(c)}
<p class="lg-small"><a href="${base}/classes/${c.id}">Edit the class</a>${c.status === "active" ? ` · <a href="${base}/classes/${c.id}/import">Import pupils from another class</a>` : ""}</p>
<h4>Teachers</h4>${table("teacher")}
<h4>Pupils</h4>${list.some((m) => m.status === "pending") ? `<p>Pupils who used the class link or code wait here until a teacher, or you, lets them in.</p>` : ""}${table("pupil")}
<h3>Add people</h3>
<p>Only people with that role at this school are listed. To add someone new, make them in the Users tab first.</p>
<form class="sa-filter" method="get" action="${base}">${hidden("tab", "members")}${hidden("class", classId)}
<label class="kp-label" for="m_role">Add as</label><select class="kp-input" id="m_role" name="role">
<option value="pupil"${role === "pupil" ? " selected" : ""}>Pupils</option><option value="teacher"${role === "teacher" ? " selected" : ""}>Teachers</option></select>
<label class="kp-label" for="m_first">First name, family name or email</label><input class="kp-input" id="m_first" name="find" type="search" value="${esc(name)}" maxlength="254" autocapitalize="none" spellcheck="false">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
${can.length ? `<form method="post" action="${base}/members/add">${csrf}${hidden("class_id", classId)}${hidden("role", role)}
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Add</th><th scope="col">Person</th><th scope="col">Email or id</th><th scope="col">Classes now</th></tr></thead><tbody>
${can.map((p) => `<tr><td><input type="checkbox" name="person" value="${p.person_id}" aria-label="${esc(p.name)}"></td><td>${esc(p.name)}</td><td>${loginCell(p.person_id)}</td><td>${esc((p.classes ?? []).map(classLabel).join(", ")) || "None"}</td></tr>`).join("")}
</tbody></table></div>
<button class="kp-btn kp-primary" type="submit">Add the ticked ${role === "teacher" ? "teachers" : "pupils"}</button></form>${pager(href, offset, people.length)}`
  : `<p>Nobody else to add${name ? " with that name" : ""}.</p>${pager(href, offset, people.length)}`}`;
  },
};

/** Fields shared by "make a class" and "edit a class". */
function classFields(c) {
  return `<div class="kp-field"><label class="kp-label" for="c_name">Name</label><input class="kp-input" id="c_name" name="name" required maxlength="120" value="${esc(c.name ?? "")}"></div>
<div class="kp-field"><label class="kp-label" for="c_code">Code (optional, unique in the school)</label><input class="kp-input" id="c_code" name="code" maxlength="40" value="${esc(c.code ?? "")}" placeholder="26-10-DT"></div>
<div class="kp-field"><label class="kp-label" for="c_subject">Subject (optional)</label><input class="kp-input" id="c_subject" name="subject" maxlength="80" value="${esc(c.subject ?? "")}"></div>
<div class="kp-field"><label class="kp-label" for="c_year">Year group (optional)</label><input class="kp-input" id="c_year" name="year_group" type="number" min="0" max="14" value="${esc(c.year_group ?? "")}"></div>
<div class="kp-field"><label class="kp-label" for="c_ay">Academic year it starts in (optional)</label><input class="kp-input" id="c_ay" name="academic_year" type="number" min="2000" max="2100" value="${esc(c.academic_year ?? "")}" placeholder="2026"></div>
<div class="kp-field"><label class="kp-label" for="c_join">Pupils joining with the code</label><select class="kp-input" id="c_join" name="join_policy">
${Object.entries(JOIN).map(([k, v]) => `<option value="${k}"${k === (c.join_policy ?? "approval") ? " selected" : ""}>${v}</option>`).join("")}</select></div>`;
}

// --- classes ----------------------------------------------------------------------

const classBody = (b) => ({ name: b.name, code: b.code, subject: b.subject, year_group: b.year_group, academic_year: b.academic_year, join_policy: b.join_policy });
const toTab = (req, tab, done, extra = "") => `${schoolBase(req)}?tab=${tab}${done ? `&done=${done}` : ""}${extra}`;

siteAdmin.post("/admin/schools/:id/classes", handle(async (req, res) => {
  const r = await op(req, "admin.class.create", { body: { school_id: req.params.id, ...classBody(req.body) } });
  // Straight on to "import pupils from another class" (Leroy, Dec 11 2026); it can be skipped.
  res.redirect(303, `${schoolBase(req)}/classes/${r.class.id}/import?done=class_new`);
}));

/** One class: edit it, disable it or enable it again. */
siteAdmin.get("/admin/schools/:id/classes/:cid", handle(async (req, res) => {
  if (!UUID.test(req.params.id) || !UUID.test(req.params.cid)) return problem(res, { status: 404, text: "No such class.", back: "/admin" });
  const { class: c, members } = await op(req, "admin.read.class", { params: { id: req.params.cid } });
  if (c.school_id !== req.params.id) return problem(res, { status: 404, text: "That class is not at this school.", back: schoolBase(req) });
  const base = schoolBase(req), csrf = csrfField(req), here = `${base}/classes/${c.id}`;
  const count = (role) => members.filter((m) => m.role === role && m.status === "active").length;
  page(res, { title: classLabel(c), body: `<p class="lg-small"><a href="${base}?tab=classes">${esc(await schoolName(req))}: classes</a></p>
<h1 class="lg-h1">${esc(classLabel(c))}</h1>
${notice(DONE[req.query.done])}
${joinLinkBox(c)}
${facts([["Status", c.status === "active" ? "Active" : "<strong>Disabled</strong>"], ["Teachers", String(count("teacher"))], ["Pupils", String(count("pupil"))],
  ["Members", `<a href="${base}?tab=members&amp;class=${c.id}">Members</a>${c.status === "active" ? ` · <a href="${here}/import">Import pupils from another class</a>` : ""}`],
  ["Class id", `<code>${esc(c.id)}</code>`]])}
<h2>Details</h2>
<form class="kp-form" method="post" action="${here}">${csrf}
${classFields(c)}
<button class="kp-btn kp-primary" type="submit">Save</button></form>
<h2>${c.status === "active" ? "Disable the class" : "Enable the class"}</h2>
<p>${c.status === "active" ? "A disabled class keeps its members and their work, but nobody can join it and apps stop listing it. You can enable it again." : "Its members and work come back in the apps."}</p>
<form method="post" action="${here}/status">${csrf}${hidden("status", c.status === "active" ? "archived" : "active")}
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">${c.status === "active" ? "Disable the class" : "Enable the class"}</button></form>` });
}));

siteAdmin.post("/admin/schools/:id/classes/:cid", handle(async (req, res) => {
  await classAtSchool(req);
  await op(req, "admin.class.update", { params: { id: req.params.cid }, body: classBody(req.body) });
  res.redirect(303, `${schoolBase(req)}/classes/${req.params.cid}?done=class_saved`);
}));

siteAdmin.post("/admin/schools/:id/classes/:cid/status", handle(async (req, res) => {
  const c = await classAtSchool(req);
  const status = req.body.status === "active" ? "active" : "archived";
  if (status === "archived" && confirmFirst(req, res, { title: "Disable the class?", back: `${schoolBase(req)}/classes/${c.id}`, button: "Disable it",
    lines: [`${classLabel(c)} is disabled. Its members and their work are kept, but nobody can join it and apps stop listing it. You can enable it again.`] })) return;
  await op(req, "admin.class.update", { params: { id: c.id }, body: { status } });
  res.redirect(303, `${schoolBase(req)}/classes/${c.id}?done=${status === "active" ? "class_on" : "class_off"}`);
}));

// --- import pupils from another class (Leroy, Dec 11 2026) --------------------------
// Pick a class of the same school, see who would come over, confirm. Pupils
// only by default; teachers too if ticked. People already in the class, and
// people who have left the school, are skipped. One audit row per import.

const importLabel = (c) => `${classLabel(c)}${c.status === "active" ? "" : " (disabled)"}`;
const whoLine = (list) => `${list.slice(0, 40).map((p) => p.name).join(", ")}${list.length > 40 ? ` and ${list.length - 40} more` : ""}`;

siteAdmin.get("/admin/schools/:id/classes/:cid/import", handle(async (req, res) => {
  const c = await classAtSchool(req);
  const base = schoolBase(req), here = `${base}/classes/${c.id}/import`;
  const { class: cls, members } = await op(req, "admin.read.class", { params: { id: c.id } });
  const { classes } = await op(req, "admin.read.classes", { query: { school_id: req.params.id, limit: 200 } });
  const others = classes.filter((x) => x.id !== c.id).sort((a, b) => (a.status === b.status ? 0 : a.status === "active" ? -1 : 1));
  const pupils = members.filter((m) => m.role === "pupil" && m.status === "active").length;
  const done = req.query.done === "imported"
    ? `Imported: ${plural(Number(req.query.added) || 0, "person", "people")} added.` : DONE[req.query.done];
  page(res, { title: `Import pupils into ${classLabel(c)}`, body: `<p class="lg-small"><a href="${base}?tab=classes">${esc(await schoolName(req))}: classes</a></p>
<h1 class="lg-h1">Import pupils into ${esc(classLabel(c))}</h1>
${notice(done)}
<p>${esc(classLabel(c))} has ${plural(pupils, "pupil")} now. Choose a class at this school to copy its pupils from. You see who comes over before anything changes.
Pupils already in this class, and pupils who have left the school, are skipped. Nobody is taken out of either class.</p>
${cls.status !== "active" ? `<p class="kp-alert kp-alert-warning">This class is disabled. Enable it before importing people into it.</p>`
  : others.length ? `<form class="kp-form" method="post" action="${here}">${csrfField(req)}
<fieldset class="sa-choose"><legend class="kp-label">Import from</legend>
<div class="kp-field"><label class="kp-label" for="imp_q">Find a class (name, code or subject)</label><input class="kp-input" id="imp_q" type="search" maxlength="100" data-filter-rows="sa-import-from" autocomplete="off"></div>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Class</th><th scope="col">Pupils</th><th scope="col">Teachers</th></tr></thead><tbody id="sa-import-from">
${others.map((x) => `<tr data-label="${esc([x.code, x.name, x.subject].filter(Boolean).join(" "))}"><td><label class="kp-check"><input class="kp-checkbox" type="radio" name="from_class_id" value="${x.id}" required${x.id === req.query.from ? " checked" : ""}><span>${esc(importLabel(x))}</span></label></td><td>${x.pupils}</td><td>${x.teachers}</td></tr>`).join("")}
</tbody></table></div>
<p class="lg-small" data-filter-none="sa-import-from" hidden>No classes match.</p></fieldset>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="teachers" value="yes"><span>Import its teachers too</span></label>
<button class="kp-btn kp-primary" type="submit">See who would be imported</button></form>`
  : `<p>There is no other class at this school to import from.</p>`}
<p><a class="kp-btn kp-secondary lg-inline-btn" href="${base}?tab=members&amp;class=${c.id}">${req.query.done === "class_new" ? "Skip this: go to the class's members" : "Go to the class's members"}</a></p>` });
}));

siteAdmin.post("/admin/schools/:id/classes/:cid/import", handle(async (req, res) => {
  const c = await classAtSchool(req);
  const here = `${schoolBase(req)}/classes/${c.id}/import`;
  const from = String(req.body.from_class_id ?? "");
  if (!UUID.test(from)) return problem(res, { text: "Choose a class to import from.", back: here });
  const roles = req.body.teachers === "yes" ? ["pupil", "teacher"] : ["pupil"];
  const plan = await op(req, "admin.read.class_import", { params: { id: c.id }, query: { from_class_id: from, roles } });
  const pupils = plan.to_add.filter((p) => p.role === "pupil"), teachers = plan.to_add.filter((p) => p.role === "teacher");
  const skipped = [plan.already_in ? `${plural(plan.already_in, "person", "people")} already in ${classLabel(c)}` : "",
    plan.not_at_school ? `${plural(plan.not_at_school, "person", "people")} no longer at the school in that role` : ""].filter(Boolean);
  if (plan.class.status !== "active") return problem(res, { status: 409, text: "This class is disabled. Enable it before importing people into it.", back: `${schoolBase(req)}/classes/${c.id}` });
  if (!plan.to_add.length) {
    return problem(res, { status: 200, title: "Nobody to import", back: `${here}?from=${from}`,
      text: `Nobody new to import from ${importLabel(plan.from_class)}${skipped.length ? `: ${skipped.join(" and ")} skipped` : roles.length > 1 ? ": it has no pupils or teachers" : ": it has no pupils"}.` });
  }
  if (confirmFirst(req, res, { title: `Import into ${classLabel(c)}?`, back: `${here}?from=${from}`, button: `Import ${plural(plan.to_add.length, "person", "people")}`, lines: [
    `From ${importLabel(plan.from_class)} into ${classLabel(c)}: ${[pupils.length ? plural(pupils.length, "pupil") : "", teachers.length ? plural(teachers.length, "teacher") : ""].filter(Boolean).join(" and ")}.`,
    ...(pupils.length ? [`Pupils: ${whoLine(pupils)}`] : []),
    ...(teachers.length ? [`Teachers: ${whoLine(teachers)}`] : []),
    ...(skipped.length ? [`Skipped: ${skipped.join("; ")}.`] : []),
    `They stay in ${classLabel(plan.from_class)} too. You can take anyone out again in the Class membership tab.`,
  ] })) return;
  const r = await op(req, "admin.class.import_members", { params: { id: c.id }, body: { from_class_id: from, roles } });
  res.redirect(303, `${schoolBase(req)}?tab=members&done=imported&added=${r.added}&class=${c.id}`);
}));

/** The class in the URL, if it belongs to the school in the URL (or a 404). */
async function classAtSchool(req) {
  const c = UUID.test(req.params.cid) && UUID.test(req.params.id)
    ? (await pool.query(`select id, code, name, school_id from class where id = $1 and school_id = $2`, [req.params.cid, req.params.id])).rows[0] : null;
  if (!c) throw Object.assign(new Error("That class is not at this school."), { status: 404 });
  return c;
}

// --- class membership -------------------------------------------------------------

siteAdmin.post("/admin/schools/:id/members/add", handle(async (req, res) => {
  req.params.cid = String(req.body.class_id ?? "");
  const c = await classAtSchool(req);
  const role = req.body.role === "teacher" ? "teacher" : "pupil";
  const ids = [req.body.person ?? []].flat().map(String).filter((x) => UUID.test(x)).slice(0, 200);
  if (!ids.length) return problem(res, { text: "Tick at least one person to add.", back: toTab(req, "members", "", `&class=${c.id}&role=${role}`) });
  for (const id of ids) await op(req, "admin.class.add_member", { params: { id: c.id }, body: { person_id: id, role } });
  res.redirect(303, toTab(req, "members", "member_added", `&class=${c.id}&role=${role}`));
}));

siteAdmin.post("/admin/schools/:id/members/decide", handle(async (req, res) => {
  req.params.cid = String(req.body.class_id ?? "");
  const c = await classAtSchool(req);
  const approve = req.body.decision === "approve";
  if (!approve && confirmFirst(req, res, { title: "Turn down the request?", back: toTab(req, "members", "", `&class=${c.id}`), button: "Turn it down",
    lines: [`They are not let into ${classLabel(c)}. They can ask again with the class link.`] })) return;
  await op(req, "admin.class.decide_join", { params: { id: c.id, personId: String(req.body.person_id ?? ""), verb: approve ? "approve" : "reject" } });
  res.redirect(303, toTab(req, "members", approve ? "join_approved" : "join_rejected", `&class=${c.id}`));
}));

siteAdmin.post("/admin/schools/:id/members/remove", handle(async (req, res) => {
  req.params.cid = String(req.body.class_id ?? "");
  const c = await classAtSchool(req);
  const role = req.body.role === "teacher" ? "teacher" : "pupil";
  if (confirmFirst(req, res, { title: "Take them out of the class?", back: toTab(req, "members", "", `&class=${c.id}`), button: "Take them out",
    lines: [`They leave ${classLabel(c)} as a ${role}. Their work is kept, and you can add them again.`] })) return;
  await op(req, "admin.class.remove_member", { params: { id: c.id, personId: String(req.body.person_id ?? "") }, query: { role } });
  res.redirect(303, toTab(req, "members", "member_removed", `&class=${c.id}`));
}));

// --- users ------------------------------------------------------------------------

siteAdmin.post("/admin/schools/:id/users", handle(async (req, res) => {
  const b = req.body ?? {};
  const r = await op(req, "admin.person.create", { body: { school_id: req.params.id, role: b.role, given_name: b.given_name, family_name: b.family_name,
    login: b.login, password: b.password, temporary: b.temporary === "yes" } });
  res.redirect(303, `${schoolBase(req)}/users/${r.person.person_id}?done=user_new`);
}));

/** One person, seen from this school: names, password, login on/off, roles here, classes here. */
siteAdmin.get("/admin/schools/:id/users/:pid", handle(async (req, res) => {
  if (!UUID.test(req.params.id) || !UUID.test(req.params.pid)) return problem(res, { status: 404, text: "No such person.", back: "/admin" });
  const r = await op(req, "admin.read.person", { params: { id: req.params.pid } });
  const p = r.person;
  const { login } = await op(req, "admin.read.person_login", { params: { id: req.params.pid } });
  const help = passwordHelp(login);
  const checked = (id) => (login.used_elsewhere ? `<label class="kp-check"><input class="kp-checkbox" type="checkbox" id="${id}" name="checked" value="yes" required><span>I have checked that this is the right person, and they can't reset it another way</span></label>
` : "");
  const sid = req.params.id;
  const here = r.memberships.filter((m) => m.school_id === sid);
  const usedHere = (await op(req, "admin.read.school_roles", { params: { id: sid } })).roles.filter((x) => x.used);
  const base = schoolBase(req), csrf = csrfField(req), me = `${base}/users/${p.person_id}`;
  const own = p.account_id === req.web.account.id;
  const MOVES = { pending: ["approve", "reject"], invited: ["reject"], active: ["suspend", "end"], suspended: ["reinstate", "end"] };
  const MOVE = { approve: "Approve", reject: "Reject", suspend: "Suspend", reinstate: "Reinstate", end: "End (leaves the school)" };
  const MOVE_ICON = { approve: "check", reject: "cross", suspend: "pause", reinstate: "reinstate", end: "leave" };
  const schoolLabel = await schoolName(req);
  const rolesHere = new Set(here.filter((m) => !["left", "rejected"].includes(m.status)).map((m) => m.role));
  page(res, { title: p.name, body: `<p class="lg-small"><a href="${base}?tab=users">${esc(schoolLabel)}: users</a></p>
<h1 class="lg-h1">${esc(p.name)}</h1>
${notice(DONE[req.query.done])}
${facts([["Person id", `<code>${esc(p.person_id)}</code>`], ["Status", esc(p.status)], ["Added", day(p.created_at)],
  ["Roles here", esc(here.map((m) => `${m.role_name ?? ROLE[m.role] ?? m.role}${m.status !== "active" ? ` (${m.status})` : ""}`).join(", ") || "None")],
  ["More", `<a href="/admin/people/${p.person_id}">Everything about this person</a>`]])}
${signInSection(login, { isPlatformAdmin: p.is_platform_admin, groups: p.groups_for_this_account })}
${!here.length ? `<p class="kp-alert kp-alert-warning">This person has no role at ${esc(schoolLabel)}.</p>` : ""}

<h2>Name</h2>
<p>Names show here as first name and family initial only. Type only what changes.${p.groups_for_this_account > 1 ? " The login's own name stays as it is, because it is used in other groups too." : ""}</p>
<form class="kp-form" method="post" action="${me}/names" autocomplete="off">${csrf}
<div class="kp-field"><label class="kp-label" for="n_given">New first name</label><input class="kp-input" id="n_given" name="given_name" maxlength="80" placeholder="Unchanged"></div>
<div class="kp-field"><label class="kp-label" for="n_family">New family name</label><input class="kp-input" id="n_family" name="family_name" maxlength="80" placeholder="Unchanged"></div>
<button class="kp-btn kp-secondary" type="submit">Save the name</button></form>

<h2>Password</h2>
${login.used_elsewhere && !own ? `<p class="kp-alert kp-alert-warning">This login is also used outside this school or class: a home account, a parent's link or another school, say. A new password or PIN opens that too. ${login.used_elsewhere === "mr_salih" ? "They have no other way to reset it, so check who is asking first." : `${esc(howToReset(login.used_elsewhere))} Set one here only if that doesn't work for them.`}</p>` : ""}
${own ? `<p>This is your own login. Change your password from your account.</p>` : p.account_status !== "active" ? `<p>The login is ${esc(p.account_status)}. Switch it on first.</p>` : `
${help.email ? `<form method="post" action="${me}/password">${csrf}${hidden("method", "email")}
<p>Email them a link to choose a new password (works for 24 hours).</p>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Email a password link</button></form>` : ""}${help.pin ? `<form method="post" action="${me}/password">${csrf}${hidden("method", "pin")}
<p>Pupils who sign in with a pupil card: make a new PIN. It is shown to you once.</p>
${checked("c_pin")}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Make a new PIN</button></form>` : ""}
<form class="kp-form" method="post" action="${me}/password" autocomplete="off">${csrf}${hidden("method", "set")}
<div class="kp-field"><label class="kp-label" for="p_new">Or set a new password (at least 8 characters)</label><input class="kp-input" id="p_new" name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password"></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="temporary" value="yes" checked><span>They choose their own password at their next sign-in</span></label>
${checked("c_set")}<button class="kp-btn kp-secondary" type="submit">Set the password</button></form>`}

<h2>Login</h2>
${own ? `<p>This is your own login.</p>` : ["active", "suspended"].includes(p.account_status) ? `<p>${p.account_status === "active" ? "Switching the login off stops them signing in to every app and every school." : "The login is switched off everywhere."}</p>
<form method="post" action="${me}/login">${csrf}${hidden("account_id", p.account_id)}${hidden("status", p.account_status === "active" ? "suspended" : "active")}
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">${p.account_status === "active" ? "Switch the login off" : "Switch the login on"}</button></form>` : `<p>The login is ${esc(p.account_status)}.</p>`}

<h2>Roles at this school</h2>
${here.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Since</th><th scope="col"></th></tr></thead><tbody>
${here.map((m) => `<tr><td>${esc(m.role_name ?? ROLE[m.role] ?? m.role)}</td><td>${esc(m.status)}</td><td>${day(m.started_at ?? m.requested_at)}</td>
<td><span class="sa-actions">${(MOVES[m.status] ?? []).map((a) => `<form method="post" action="${me}/membership">${csrf}${hidden("membership_id", m.membership_id)}${hidden("action", a)}
${iconSubmit(MOVE_ICON[a], MOVE[a], `${MOVE[a]}: ${m.role_name ?? ROLE[m.role] ?? m.role}`)}</form>`).join("")}</span></td></tr>`).join("")}
</tbody></table></div>` : "<p>None.</p>"}
${usedHere.filter((x) => !rolesHere.has(x.role)).length ? `<form class="sa-filter" method="post" action="${me}/roles">${csrf}
<label class="kp-label" for="r_role">Add a role</label><select class="kp-input" id="r_role" name="role">
${usedHere.filter((x) => !rolesHere.has(x.role)).map((x) => `<option value="${esc(x.role)}">${esc(x.label)}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Add</button></form>` : ""}

<h2>Classes</h2>
${r.classes.length ? `<ul>${r.classes.map((c) => `<li><a href="${base}?tab=members&amp;class=${c.class_id}">${esc(classLabel(c))}</a>: ${esc(c.role)}${c.status !== "active" ? ` (${esc(c.status)})` : ""}</li>`).join("")}</ul>` : "<p>None.</p>"}
<p class="lg-small">Add or take out classes in the <a href="${base}?tab=members">Class membership</a> tab.</p>` });
}));

const userPage = (req, done) => `${schoolBase(req)}/users/${req.params.pid}?done=${done}`;

siteAdmin.post("/admin/schools/:id/users/:pid/names", handle(async (req, res) => {
  await op(req, "admin.person.update", { params: { id: req.params.pid }, body: { given_name: req.body.given_name, family_name: req.body.family_name } });
  res.redirect(303, userPage(req, "user_saved"));
}));

siteAdmin.post("/admin/schools/:id/users/:pid/password", handle(async (req, res) => {
  const method = req.body.method;
  if (method === "email" && confirmFirst(req, res, { title: "Email a password link?", back: userPage(req, ""), button: "Send it",
    lines: ["UMS's sign-in service emails them a link to choose a new password. Their old password works until they do."] })) return;
  if (method === "pin" && confirmFirst(req, res, { title: "Make a new PIN?", back: userPage(req, ""), button: "Make it",
    lines: ["Their old PIN stops working straight away. The new one is shown to you once."] })) return;
  const r = await op(req, "admin.person.password", { params: { id: req.params.pid },
    body: { method, password: req.body.password, temporary: req.body.temporary === "yes", checked: req.body.checked === "yes" } });
  if (method === "pin") {
    return page(res, { title: "New PIN", body: `<h1 class="lg-h1">New PIN</h1>
<p class="kp-alert kp-alert-warning" role="status">Give this to the pupil. It is not shown again.</p>
<p>Pupil card: <code>${esc(r.username)}</code><br>PIN: <code class="sa-pin">${esc(r.pin)}</code></p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="${userPage(req, "")}">Back</a></p>` });
  }
  res.redirect(303, userPage(req, method === "email" ? "password_email" : "password_set"));
}));

siteAdmin.post("/admin/schools/:id/users/:pid/login", handle(async (req, res) => {
  const status = req.body.status === "active" ? "active" : "suspended";
  if (status === "suspended" && confirmFirst(req, res, { title: "Switch the login off?", back: userPage(req, ""), button: "Switch it off",
    lines: ["They can't sign in to any app or school until it is switched on again."] })) return;
  await op(req, "admin.account.change", { params: { id: String(req.body.account_id ?? "") }, body: { status } });
  res.redirect(303, userPage(req, status === "active" ? "login_on" : "login_off"));
}));

siteAdmin.post("/admin/schools/:id/users/:pid/membership", handle(async (req, res) => {
  const action = req.body.action;
  const text = { suspend: "They can't use this school's apps until reinstated.", end: "They leave the school and every class at it. Their work is kept.",
    reject: "Their request to join is turned down." }[action];
  if (text && confirmFirst(req, res, { title: "Change the membership?", back: userPage(req, ""), lines: [text] })) return;
  await op(req, "admin.membership.change", { params: { id: String(req.body.membership_id ?? "") }, body: { action } });
  res.redirect(303, userPage(req, "membership"));
}));

// Roles per school (Leroy, Dec 14-15 2026): add, rename, archive (asks first), restore.
const rolesTab = (req, done) => `${schoolBase(req)}?tab=roles&done=${done}`;
const roleParam = (req) => (isRoleKey(req.params.role) ? req.params.role : "");
siteAdmin.post("/admin/schools/:id/roles/add", handle(async (req, res) => {
  await op(req, "admin.school_role.add", { params: { id: req.params.id }, body: { label: req.body.label } });
  res.redirect(303, rolesTab(req, "role_added"));
}));
siteAdmin.post("/admin/schools/:id/roles/:role/rename", handle(async (req, res) => {
  await op(req, "admin.school_role.rename", { params: { id: req.params.id, role: roleParam(req) }, body: { label: req.body.label ?? "" } });
  res.redirect(303, rolesTab(req, "role_renamed"));
}));
siteAdmin.post("/admin/schools/:id/roles/:role/archive", handle(async (req, res) => {
  const p = await op(req, "admin.school_role.archive", { params: { id: req.params.id, role: roleParam(req) }, body: { confirm: req.body.confirm === "yes" } });
  if (p.needs_confirm) return confirmFirst(req, res, { title: "Archive the role?", back: `${schoolBase(req)}?tab=roles`, button: "Archive it", lines: previewLines(p) });
  res.redirect(303, rolesTab(req, "role_archived"));
}));
siteAdmin.post("/admin/schools/:id/roles/:role/restore", handle(async (req, res) => {
  await op(req, "admin.school_role.restore", { params: { id: req.params.id, role: roleParam(req) } });
  res.redirect(303, rolesTab(req, "role_restored"));
}));

siteAdmin.post("/admin/schools/:id/users/:pid/roles", handle(async (req, res) => {
  await op(req, "admin.membership.create", { body: { person_id: req.params.pid, school_id: req.params.id, role: req.body.role } });
  res.redirect(303, userPage(req, "role_given"));
}));

/** When UMS has no email settings: show the one-time link once, to send by hand. */
function sendYourself(res, req, { what, to, url }) {
  page(res, { title: "Send the link yourself", body: `<h1 class="lg-h1">Send the link yourself</h1>
<p class="kp-alert kp-alert-warning" role="status">UMS has no email settings, so ${esc(what)} was saved but not emailed. Send this link to ${esc(to)} yourself. It works once and is not shown again.</p>
<p><code class="sa-link">${esc(url)}</code></p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="${schoolBase(req)}">Back to the school</a></p>` });
}

const schoolBase = (req) => `/admin/schools/${req.params.id}`;
const schoolName = async (req) => (UUID.test(req.params.id) ? (await pool.query(`select name from school where id = $1`, [req.params.id])).rows[0]?.name : null);

// Archive a school (Leroy, Dec 11 2026; src/archive.js). Back to where the button was.
const backTo = (req, fallback) => (/^\/admin(\/schools\/[0-9a-f-]{36})?(\?[\w=&%.+-]*)?$/i.test(String(req.body?.back ?? "")) ? req.body.back : fallback);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

siteAdmin.post("/admin/schools/:id/archive", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  const p = await op(req, "admin.read.school_archive", { params: { id: req.params.id } });
  const back = backTo(req, "/admin");
  if (p.school.status === "archived") return problem(res, { status: 409, text: "This school is already archived.", back });
  const { roles: rl } = await op(req, "admin.read.school_roles", { params: { id: req.params.id } });
  const members = Object.entries(p.members).map(([k, n]) => plural(n, (rl.find((x) => x.role === k)?.label ?? ROLE[k] ?? k).toLowerCase())).join(", ");
  const { licences = [] } = await op(req, "admin.read.school", { params: { id: req.params.id } });
  const running = licences.filter((l) => l.state !== "lapsed");
  if (confirmFirst(req, res, { title: `Archive ${p.school.name}?`, back, button: "Archive it", lines: [
    `Its ${plural(p.classes, "class", "classes")} will be disabled and its memberships suspended${members ? ` (${members})` : ""}. Nobody can join it, and apps stop listing it.`,
    p.accounts_with_no_other_school
      ? `${plural(p.accounts_with_no_other_school, "login")} ${p.accounts_with_no_other_school === 1 ? "is" : "are"} in no other school, so ${p.accounts_with_no_other_school === 1 ? "it" : "they"} won't be able to sign in to any app. People who are also in another school keep that school.`
      : "Everyone in it is also in another school, and keeps that school.",
    ...(p.other_schools_in_group ? [`The other ${plural(p.other_schools_in_group, "school")} in its group carry on as before.`] : []),
    ...(running.length && !p.other_schools_in_group ? [`Its licence keeps running (${running.map(licenceLine).join("; ")}). Cancel it in Paddle if the school has left.`] : []),
    "Nothing is deleted, and the data agreement is not changed. The 12 months read-only, then deletion, only start if you end the agreement.",
    "You can unarchive it later: the same classes and memberships come back.",
  ] })) return;
  await op(req, "admin.school.archive", { params: { id: req.params.id }, body: { confirm: true, note: req.body.note || null } });
  res.redirect(303, back.startsWith("/admin/schools/") ? back : `/admin?done=archived&name=${encodeURIComponent(p.school.name)}`);
}));

siteAdmin.post("/admin/schools/:id/unarchive", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  const { school: s } = await op(req, "admin.read.school", { params: { id: req.params.id } });
  const back = backTo(req, "/admin?status=archived");
  if (s.status !== "archived") return problem(res, { status: 409, text: "This school is not archived.", back });
  if (confirmFirst(req, res, { title: `Unarchive ${s.name}?`, back, button: "Unarchive it", lines: [
    `${plural(s.classes_archived_with_school, "class", "classes")} and ${plural(s.members_archived_with_school, "membership")} that the archive switched off come back, and its people can use it again.`,
    "Classes and memberships that were already disabled, or that were ended while it was archived, stay as they are.",
  ] })) return;
  await op(req, "admin.school.unarchive", { params: { id: req.params.id } });
  res.redirect(303, back.startsWith("/admin/schools/") ? back : `/admin?done=unarchived&name=${encodeURIComponent(s.name)}`);
}));

siteAdmin.post("/admin/schools/:id/details", handle(async (req, res) => {
  await op(req, "admin.school.update", { params: { id: req.params.id }, body: { website: req.body.website ?? "", email_domain: req.body.email_domain ?? "" } });
  res.redirect(303, `${schoolBase(req)}?tab=school&done=details`);
}));

siteAdmin.post("/admin/schools/:id/email-check", handle(async (req, res) => {
  const name = await schoolName(req);
  if (confirmFirst(req, res, { title: "Send the email check?", back: schoolBase(req), button: "Send it",
    lines: [`UMS will email ${req.body.email} a link to confirm it is an address of ${name ?? "the school"}.`] })) return;
  const r = await op(req, "admin.school.email_check", { params: { id: req.params.id }, body: { email: req.body.email } });
  if (r.confirm_url) return sendYourself(res, req, { what: "the email check", to: r.email, url: r.confirm_url });
  res.redirect(303, `${schoolBase(req)}?tab=school&done=email_check&to=${encodeURIComponent(r.email)}`);
}));

siteAdmin.post("/admin/schools/:id/verification", handle(async (req, res) => {
  const name = await schoolName(req);
  const decision = req.body.decision;
  const text = { verified: `Mark ${name} as verified. You have checked its website and its email domain.`,
    rejected: `Reject ${name}. Its staff and pupils can't use it until it is verified${installation().schoolPilots ? " (or while a pilot runs)" : ""}.`,
    unverified: `Set ${name} back to not verified. Its staff and pupils can't use it${installation().schoolPilots ? " unless a pilot is running" : ""}.` }[decision];
  if (text && confirmFirst(req, res, { title: "Change verification?", back: schoolBase(req), lines: [text] })) return;
  await op(req, "admin.school.verify", { params: { id: req.params.id }, body: { decision, note: req.body.note } });
  res.redirect(303, `${schoolBase(req)}?tab=school&done=verification`);
}));

siteAdmin.post("/admin/schools/:id/rollout", handle(async (req, res) => {
  const name = await schoolName(req);
  const until = String(req.body.pilot_until ?? "").trim() || null;
  const text = req.body.rollout === "pilot"
    ? `${name} runs as a pilot ${until ? `until the end of ${until}` : "with no end date"}. All classes work without verification or an agreement until then.`
    : `${name} becomes school-wide. If it is not verified with a data agreement, its pupils lose access straight away.`;
  if (confirmFirst(req, res, { title: "Change the pilot setting?", back: schoolBase(req), lines: [text] })) return;
  await op(req, "admin.school.rollout", { params: { id: req.params.id }, body: { rollout: req.body.rollout, pilot_until: until } });
  res.redirect(303, `${schoolBase(req)}?tab=school&done=rollout`);
}));

siteAdmin.post("/admin/schools/:id/agreement", handle(async (req, res) => {
  const s = UUID.test(req.params.id) ? (await pool.query(`select name, group_id from school where id = $1 and not is_personal`, [req.params.id])).rows[0] : null;
  if (!s) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  if (confirmFirst(req, res, { title: "Record this agreement?", back: schoolBase(req), button: "Record it",
    lines: [`A data agreement for ${s.name}, version ${req.body.version}${req.body.interim === "yes" ? " (interim)" : ""}, signed ${req.body.signed_at || "today"} by the ${req.body.signer_role}.`,
      "It replaces any agreement in force, and brings back a read-only school's data."] })) return;
  await op(req, "admin.agreement.record", { params: { id: s.group_id }, body: { signer_person_id: req.body.signer_person_id, signer_role: req.body.signer_role,
    version: req.body.version, signed_at: req.body.signed_at || null, interim: req.body.interim === "yes", note: req.body.note } });
  res.redirect(303, `${schoolBase(req)}?tab=agreement&done=agreement`);
}));

siteAdmin.post("/admin/schools/:id/agreement/end", handle(async (req, res) => {
  const s = UUID.test(req.params.id) ? (await pool.query(`select name, group_id from school where id = $1 and not is_personal`, [req.params.id])).rows[0] : null;
  if (!s) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  if (confirmFirst(req, res, { title: "End the data agreement?", back: schoolBase(req), button: "End the agreement",
    lines: [`This ends the agreement for every school in ${s.name}'s group. The data becomes read-only for 12 months, then is deleted.`, `Reason: ${req.body.reason}`] })) return;
  await op(req, "admin.agreement.end", { params: { id: s.group_id }, body: { reason: req.body.reason } });
  res.redirect(303, `${schoolBase(req)}?tab=agreement&done=agreement_end`);
}));

siteAdmin.post("/admin/schools/:id/apps/:code", handle(async (req, res) => {
  const enabled = req.body.enabled === "yes";
  if (!enabled && confirmFirst(req, res, { title: "Switch the app off?", back: schoolBase(req), button: "Switch it off",
    lines: [`${req.params.code} is switched off for ${await schoolName(req)}. Its teachers and pupils can't use it until it is switched on again.`] })) return;
  await op(req, "admin.school_app.set", { params: { id: req.params.id, code: req.params.code }, body: { enabled } });
  res.redirect(303, `${schoolBase(req)}?tab=apps&done=app`);
}));

/** One tick in the grid, saved straight away; answers JSON for the page's script. */
siteAdmin.post("/admin/schools/:id/licensed-classes/tick", async (req, res, next) => {
  try {
    const lc = await op(req, "admin.read.licensed_classes", { params: { id: req.params.id } });
    const t = coverToggle(lc.apps, req.body);
    if (t.error) return res.status(t.status).json({ ok: false, error: t.error });
    const r = await op(req, "admin.licensed_classes.set", { params: { id: req.params.id, code: t.app.app }, body: { class_ids: t.class_ids } });
    res.json({ ok: true, app: t.app.app, count: r.class_ids.length, status: coverStatus(t.app, r.class_ids.length) });
  } catch (e) {
    if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
    next(e);
  }
});

/** The grid: every app's classes in one save (each app is its own admin action and audit row). */
siteAdmin.post("/admin/schools/:id/licensed-classes", handle(async (req, res) => {
  const lc = await op(req, "admin.read.licensed_classes", { params: { id: req.params.id } });
  const plan = coverPlan(lc.apps, req.body);
  if (plan.error) return problem(res, { status: 409, title: "Not saved", text: plan.error, back: `${schoolBase(req)}?tab=apps` });
  for (const c of plan.changes) {
    await op(req, "admin.licensed_classes.set", { params: { id: req.params.id, code: c.app }, body: { class_ids: c.class_ids } });
  }
  res.redirect(303, `${schoolBase(req)}?tab=apps&done=classes`);
}));

siteAdmin.post("/admin/schools/:id/licensed-classes/:code", handle(async (req, res) => {
  const ids = req.body.reset === "yes" ? null : [req.body.class ?? []].flat().map(String);
  await op(req, "admin.licensed_classes.set", { params: { id: req.params.id, code: req.params.code }, body: { class_ids: ids } });
  res.redirect(303, `${schoolBase(req)}?tab=apps&done=classes`);
}));

siteAdmin.post("/admin/schools/:id/invitations", handle(async (req, res) => {
  const { roles } = await op(req, "admin.read.school_roles", { params: { id: req.params.id } });
  const role = roles.find((x) => x.role === req.body.role)?.label ?? ROLE[req.body.role] ?? req.body.role;
  if (confirmFirst(req, res, { title: "Send the invitation?", back: schoolBase(req), button: "Send it",
    lines: [`UMS will email ${req.body.email} an invitation to join ${await schoolName(req)} as ${String(role).toLowerCase()}.`] })) return;
  const r = await op(req, "admin.invitation.create", { body: { school_id: req.params.id, email: req.body.email, role: req.body.role } });
  if (r.invite_url) return sendYourself(res, req, { what: "the invitation", to: r.email, url: r.invite_url });
  res.redirect(303, `${schoolBase(req)}?tab=staff&done=invite&to=${encodeURIComponent(r.email)}`);
}));

siteAdmin.post("/admin/schools/:id/invitations/:inv/revoke", handle(async (req, res) => {
  if (confirmFirst(req, res, { title: "Withdraw the invitation?", back: schoolBase(req), button: "Withdraw it",
    lines: ["The link in the email stops working. You can send a new invitation later."] })) return;
  await op(req, "admin.invitation.revoke", { params: { id: req.params.inv } });
  res.redirect(303, `${schoolBase(req)}?tab=staff&done=revoke`);
}));

// --- approved apps --------------------------------------------------------------

/** Rule 7: free or paid pupil sign-up for an app (paid = bought by a parent or the school). */
const pupilSignupField = (key, value) => `<fieldset class="kp-field"><legend class="kp-label">Pupil sign-up</legend>
${[["free", "Free for pupils"], ["paid", "Paid: bought by a parent or the school, never by a pupil"]].map(([v, t]) => `<label class="kp-check"><input type="radio" name="pupil_signup" value="${v}" id="ps-${esc(key)}-${v}"${value === v ? " checked" : ""}><span>${t}</span></label>`).join("")}
</fieldset>`;

siteAdmin.get("/admin/apps", handle(async (req, res) => {
  const { apps } = await op(req, "admin.read.apps");
  const csrf = csrfField(req);
  const done = { saved: "Saved.", added: "App added. Schools can switch it on once it is approved." }[req.query.done] ?? "";
  page(res, { title: "Apps", body: `<h1 class="lg-h1">Approved apps</h1>
${notice(done)}
<p>Schools can switch on only approved apps. An approved app needs a purpose and the data it uses: school admins see both. Apps that keep no personal data are not on the list.</p>
${apps.map((a) => `<section class="sa-app"><h2>${esc(a.name)} <span class="lg-small">${esc(a.code)}</span></h2>
<p>${a.approved ? "<strong>Approved</strong>" : "Not approved"} · ${a.data_mode === "school_agreement" ? "keeps personal data under a school agreement" : "keeps no personal data"} · ${esc(a.status)} · switched on at ${a.schools_on} school${a.schools_on === 1 ? "" : "s"}</p>
<p class="lg-small">Sign-in flows: ${esc(FLOWS.filter((f) => flowWorks(a, f)).map((f) => f.name).join(", ") || "none")}. Change them at <a href="/admin/sign-in-flows">Sign In Flows</a>.</p>
${a.data_mode === "school_agreement" ? `<form class="kp-form" method="post" action="/admin/apps/${encodeURIComponent(a.code)}">${csrf}
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="approved" value="yes"${a.approved ? " checked" : ""}><span>Approved for schools</span></label>
<div class="kp-field"><label class="kp-label" for="purpose-${esc(a.code)}">Purpose</label><textarea class="kp-input" id="purpose-${esc(a.code)}" name="purpose" maxlength="500" rows="2">${esc(a.purpose ?? "")}</textarea></div>
<div class="kp-field"><label class="kp-label" for="data-${esc(a.code)}">Data used</label><textarea class="kp-input" id="data-${esc(a.code)}" name="data_used" maxlength="1000" rows="3">${esc(a.data_used ?? "")}</textarea></div>
${pupilSignupField(a.code, a.pupil_signup)}
<details><summary>Sign-in settings</summary>
<div class="kp-field"><label class="kp-label" for="client-${esc(a.code)}">Keycloak client id</label><input class="kp-input" id="client-${esc(a.code)}" name="keycloak_client_id" maxlength="80" value="${esc(a.keycloak_client_id ?? "")}"></div>
<div class="kp-field"><label class="kp-label" for="urls-${esc(a.code)}">Addresses UMS may send people back to after sign-up (one per line)</label><textarea class="kp-input" id="urls-${esc(a.code)}" name="return_urls" rows="2">${esc((a.return_urls ?? []).join("\n"))}</textarea></div>
<div class="kp-field"><label class="kp-label" for="export-${esc(a.code)}">Export address (UMS asks here for the app's work when a school or teacher opens an export link; blank = it doesn't ask)</label><input class="kp-input" id="export-${esc(a.code)}" name="export_url" type="url" maxlength="200" value="${esc(a.export_url ?? "")}" placeholder="https://app.mr-salih.org/api/ums/export"></div>
</details>
<button class="kp-btn kp-secondary" type="submit">Save</button></form>` : ""}</section>`).join("")}

<section class="sa-app" id="add"><h2>Add an app</h2>
<p>For an app that signs people in through UMS. Make its Keycloak client in the <code>mrsalih</code> realm first (confidential, standard flow, PKCE). Its context tokens use the app code as <code>aud</code>. Schools see it only once it is approved, and then each school admin switches it on.</p>
<form class="kp-form" method="post" action="/admin/apps">${csrf}
<div class="kp-field"><label class="kp-label" for="new-code">App code</label><input class="kp-input" id="new-code" name="code" required maxlength="40" pattern="[a-z][a-z0-9\\-]{1,39}" placeholder="db-sim"></div>
<div class="kp-field"><label class="kp-label" for="new-name">Name schools see</label><input class="kp-input" id="new-name" name="name" required maxlength="80"></div>
<div class="kp-field"><label class="kp-label" for="new-client">Keycloak client id (blank = the app code)</label><input class="kp-input" id="new-client" name="keycloak_client_id" maxlength="80"></div>
<div class="kp-field"><label class="kp-label" for="new-url">The app's address (UMS sends people back here after sign-up)</label><input class="kp-input" id="new-url" name="return_url" type="url" maxlength="200" placeholder="https://app.mr-salih.org/"></div>
<div class="kp-field"><label class="kp-label" for="new-purpose">Purpose</label><textarea class="kp-input" id="new-purpose" name="purpose" maxlength="500" rows="2"></textarea></div>
<div class="kp-field"><label class="kp-label" for="new-data">Data used</label><textarea class="kp-input" id="new-data" name="data_used" maxlength="1000" rows="3"></textarea></div>
${pupilSignupField("new", "free")}
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="approved" value="yes"><span>Approved for schools (needs purpose and data used)</span></label>
<button class="kp-btn kp-primary" type="submit">Add the app</button></form></section>` });
}));

siteAdmin.post("/admin/apps", handle(async (req, res) => {
  const b = req.body ?? {};
  try {
    await op(req, "admin.app.create", { body: { code: b.code, name: b.name, keycloak_client_id: b.keycloak_client_id, return_url: b.return_url,
      purpose: b.purpose, data_used: b.data_used, approved: b.approved === "yes", pupil_signup: b.pupil_signup } });
  } catch (e) {
    if (e.status && e.status < 500) return problem(res, { status: e.status, text: e.message, back: "/admin/apps#add" });
    throw e;
  }
  res.redirect(303, "/admin/apps?done=added");
}));

siteAdmin.post("/admin/apps/:code", handle(async (req, res) => {
  const approved = req.body.approved === "yes";
  const cur = (await pool.query(`select name, approved from app where code = $1`, [req.params.code])).rows[0];
  if (cur?.approved && !approved && confirmFirst(req, res, { title: "Take the app off the approved list?", back: "/admin/apps", button: "Take it off",
    lines: [`Schools can no longer switch on ${cur.name}.`] })) return;
  const body = { approved, purpose: req.body.purpose ?? "", data_used: req.body.data_used ?? "" };
  if (typeof req.body.pupil_signup === "string") body.pupil_signup = req.body.pupil_signup;
  if (typeof req.body.keycloak_client_id === "string") body.keycloak_client_id = req.body.keycloak_client_id;
  if (typeof req.body.export_url === "string") body.export_url = req.body.export_url;
  if (typeof req.body.return_urls === "string") body.return_urls = req.body.return_urls.split(/\s+/).filter(Boolean);
  try {
    await op(req, "admin.app.update", { params: { code: req.params.code }, body });
  } catch (e) {
    if (e.status && e.status < 500) return problem(res, { status: e.status, text: e.message, back: "/admin/apps" });
    throw e;
  }
  res.redirect(303, "/admin/apps?done=saved");
}));

// --- people ---------------------------------------------------------------------

siteAdmin.get("/admin/people", handle(async (req, res) => {
  const name = String(req.query.first_name ?? "").trim().slice(0, 60);
  const schoolId = UUID.test(req.query.school_id ?? "") ? req.query.school_id : "";
  const role = ROLE[req.query.role] ? req.query.role : "";
  const id = String(req.query.id ?? "").trim();
  if (UUID.test(id)) return res.redirect(303, `/admin/people/${id}`);
  const { schools } = await op(req, "admin.read.schools", { query: { limit: 200 } });
  const email = String(req.query.email ?? "").trim().slice(0, 254);
  const byEmail = email.length >= 3;
  const searched = Boolean(name || schoolId || byEmail);
  const people = searched ? (await op(req, byEmail ? "admin.read.people_by_login" : "admin.read.people",
    { query: { first_name: name, school_id: schoolId, role, limit: 200, ...(byEmail ? { login: email } : {}) } })).people : [];
  const schoolOf = new Map(schools.map((s) => [s.id, s.name]));
  page(res, { title: "People", body: `<h1 class="lg-h1">Find people</h1>
<p>People show as their id, first name and family initial only. Emails, usernames, PINs and full names stay in UMS.</p>
<form class="sa-filter" method="get" action="/admin/people">
<label class="kp-label" for="first_name">First name starts with</label><input class="kp-input" id="first_name" name="first_name" value="${esc(name)}" maxlength="60">
<label class="kp-label" for="email">Email or username contains</label><input class="kp-input" id="email" name="email" type="search" value="${esc(email)}" maxlength="254" autocapitalize="none" spellcheck="false">
<label class="kp-label" for="school_id">School</label><select class="kp-input" id="school_id" name="school_id"><option value="">Any</option>
${schools.map((s) => `<option value="${s.id}"${s.id === schoolId ? " selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
<label class="kp-label" for="role">Role</label><select class="kp-input" id="role" name="role"><option value="">Any</option>
${Object.entries(ROLE).map(([k, v]) => `<option value="${k}"${k === role ? " selected" : ""}>${v}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
<form class="sa-filter" method="get" action="/admin/people"><label class="kp-label" for="id">Or a person id</label><input class="kp-input" id="id" name="id" maxlength="36">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Open</button></form>
${!searched ? `<p class="lg-small">Pick a school, type at least 2 letters of a first name, or at least 3 characters of an email or username.</p>`
  : people.length ? `<p class="lg-small">${people.length}${people.length === 200 ? "+" : ""} found.</p><div class="lg-tablewrap"><table><thead><tr><th scope="col">Person</th><th scope="col">Id</th><th scope="col">Roles</th><th scope="col">Status</th><th scope="col">Sign-in</th></tr></thead><tbody>
${people.map((p) => `<tr><td><a href="/admin/people/${p.person_id}">${esc(p.name)}</a></td><td><code>${esc(p.person_id)}</code></td>
<td>${esc(p.memberships.map((m) => `${m.role_name ?? ROLE[m.role] ?? m.role}${m.status !== "active" ? ` (${m.status})` : ""}${schoolId ? "" : `, ${schoolOf.get(m.school_id) ?? "personal"}`}`).join("; "))}${p.children ? `${p.memberships.length ? "; " : ""}Guardian of ${p.children}` : ""}</td>
<td>${esc(p.status)}${p.account_status !== "active" ? `, login ${esc(p.account_status)}` : ""}</td><td>${esc(SIGN_IN_LABEL[p.sign_in] ?? p.sign_in)}</td></tr>`).join("")}
</tbody></table></div>` : `<p>Nobody found.</p>`}` });
}));

siteAdmin.get("/admin/people/:id", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const r = await op(req, "admin.read.person", { params: { id: req.params.id } });
  const p = r.person;
  const { login } = await op(req, "admin.read.person_login", { params: { id: req.params.id }, query: { login: "no" } });
  const rights = await op(req, "admin.read.person_rights", { params: { id: req.params.id } });
  const { alone } = await op(req, "admin.read.signed_up_alone", { params: { id: req.params.id } });
  page(res, { title: p.name, body: `<p class="lg-small"><a href="/admin/people">Find people</a></p>
<h1 class="lg-h1">${esc(p.name)}</h1>
<p><code>${esc(p.person_id)}</code> · ${esc(p.status)}${p.left_at ? ` (left ${day(p.left_at)})` : ""} · added ${day(p.created_at)}</p>
${signInSection(login, { isPlatformAdmin: p.is_platform_admin, groups: p.groups_for_this_account })}
${r.home ? homeSection(req, p, r.home) : ""}
${alone ? aloneSection(req, p, alone) : ""}
${r.group_roles.length ? `<p>Group roles: ${esc(r.group_roles.join(", "))}</p>` : ""}
<h2>Schools</h2>
${r.memberships.length ? `<ul>${r.memberships.map((m) => `<li>${m.school_id ? `<a href="/admin/schools/${m.school_id}">${esc(m.school)}</a>` : esc(m.school)}: ${esc(m.role_name ?? ROLE[m.role] ?? m.role)}, ${esc(m.status)}${m.year_group ? `, year ${esc(m.year_group)}` : ""}</li>`).join("")}</ul>` : "<p>None.</p>"}
<h2>Classes</h2>
${r.classes.length ? `<ul>${r.classes.map((c) => `<li>${esc(c.code ?? "")} ${esc(c.name)}: ${esc(c.role)}${c.status !== "active" ? ` (${esc(c.status)})` : ""}</li>`).join("")}</ul>` : "<p>None.</p>"}
${r.guardians.length ? `<h2>Guardians</h2><ul>${r.guardians.map((g) => `<li><a href="/admin/people/${g.person_id}">${esc(g.name)}</a>, ${esc(g.relationship ?? "guardian")}, ${esc(g.status)}</li>`).join("")}</ul>` : ""}
${r.children.length ? `<h2>Children</h2><ul>${r.children.map((g) => `<li><a href="/admin/people/${g.person_id}">${esc(g.name)}</a>, ${esc(g.status)}</li>`).join("")}</ul>` : ""}
${rightsSection(req, p, rights)}` });
}));

// --- rights requests (GDPR rule 21; src/rights.js) ------------------------------

const PERSON_DONE = { data_link: "Email sent: a link to sign in and download their data.", data_link_unsent: "Email is not set up on this server, so nothing was sent.",
  name: "Name saved.", totals_out: "Saved: this pupil is left out of anonymous totals.", totals_in: "Saved: this pupil no longer objects to anonymous totals.", paused: "The account is paused. The child can't sign in, and nothing is deleted until you restart it.",
  restarted: "The account is restarted. The child can sign in again.", restarted_ended: "The pause is over. The parent has ended their permission, so the child still can't sign in." };

function rightsSection(req, p, r) {
  const me = `/admin/people/${p.person_id}`, csrf = csrfField(req);
  const h = r.holds;
  return `<h2 id="rights">Rights request</h2>
${HOME_DONE.includes(req.query.done) || Object.hasOwn(ALONE_DONE, req.query.done ?? "") ? "" : notice(PERSON_DONE[req.query.done])}
<p>For a request from this person (school pupils ask through their school). UMS holds: ${esc([
    `${h.memberships} school role${h.memberships === 1 ? "" : "s"}`, `${h.class_places} class place${h.class_places === 1 ? "" : "s"}`,
    `${h.guardian_links} guardian link${h.guardian_links === 1 ? "" : "s"}`, `${h.activity_events} activity event${h.activity_events === 1 ? "" : "s"}`,
    `${h.pupil_fields} pupil field${h.pupil_fields === 1 ? "" : "s"}`, `${h.accepted_terms} accepted terms`].join(", "))}.</p>
<p>Apps that may hold a copy: ${r.apps_that_may_hold_a_copy.length ? esc(r.apps_that_may_hold_a_copy.join(", ")) : "none"}. They are told through the apps' archived and removed feed.</p>
<h3>Send them their data</h3>
${r.login.has_email ? `<form method="post" action="${me}/data-link">${csrf}
<p>Emails their own address a link to sign in and download their data. The email holds no data.</p>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Email a link to their data</button></form>`
    : `<p>Their login has no email address: their school admin exports their data from the school page.</p>`}
<h3>Correct their name</h3>
<form class="kp-form" method="post" action="${me}/names" autocomplete="off">${csrf}
<div class="kp-field"><label class="kp-label" for="r_given">New first name</label><input class="kp-input" id="r_given" name="given_name" maxlength="80" placeholder="Unchanged"></div>
<div class="kp-field"><label class="kp-label" for="r_family">New family name</label><input class="kp-input" id="r_family" name="family_name" maxlength="80" placeholder="Unchanged"></div>
<button class="kp-btn kp-secondary" type="submit">Save the name</button></form>
<p class="lg-small">Roles and classes are corrected on their page at each school.</p>
<h3>Anonymous totals</h3>
<form method="post" action="${me}/totals">${csrf}
<p>${r.no_anonymous_totals ? "This pupil, or their parent, objected: they are left out of future anonymous totals."
    : "If this pupil, or their parent, objects to anonymous totals, leave them out. Totals are only made for schools that opted in."}</p>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit" name="objects" value="${r.no_anonymous_totals ? "no" : "yes"}">${r.no_anonymous_totals ? "They no longer object" : "Leave them out of totals"}</button></form>
<h3>Delete everywhere</h3>
<p>Deletes this person from UMS and tells every app to delete its copy. It can't be undone.</p>
<p><a class="kp-btn kp-secondary lg-inline-btn" href="${me}/erase">Check what would be deleted</a></p>`;
}

// --- a child under 13 who signed up alone (src/underthirteen.js) ------------------

const ALONE_DONE = { under13_suspended: "The account is suspended. The child sees why at their next sign-in.",
  under13_unsuspended: "The pupil can sign in again and finds their work. Nothing will be deleted." };

function aloneSection(req, p, s) {
  const button = (what, label) => `<form method="post" action="/admin/people/${p.person_id}/under-13/${what}">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">${label}</button></form>`;
  return `<h2 id="alone">Signed up alone</h2>
${notice(Object.hasOwn(ALONE_DONE, req.query.done ?? "") ? ALONE_DONE[req.query.done] : "")}
${s.suspended_at ? `<p class="kp-alert kp-alert-warning">Suspended on ${day(s.suspended_at)} because the pupil is under 13. They can't sign in. If nobody unsuspends the account, it and the work are deleted on ${longDay(new Date(s.delete_after).toISOString().slice(0, 10))}.</p>
${button("unsuspend", "Unsuspend the account")}`
    : s.closed_at ? `<p>This pupil closed their account on ${day(s.closed_at)}.</p>`
      : `<p>Pupils must be 13 or over to make an account alone. If you find out that this pupil is under 13, suspend the account.</p>
${button("suspend", "Suspend: the pupil is under 13")}`}`;
}

const UNDER_13 = {
  suspend: { op: "admin.under_13.suspend", done: "under13_suspended", title: "Suspend this account?", button: "Suspend it",
    lines: ["The child can't sign in, here or in any app, until you unsuspend the account. When they try, they see why.",
      `The account, the email address and the work are kept for ${HOME_END_DAYS} days. If nobody unsuspends the account by then, they are deleted.`, "UMS emails nobody."] },
  unsuspend: { op: "admin.under_13.unsuspend", done: "under13_unsuspended", title: "Unsuspend this account?", button: "Unsuspend it",
    lines: ["Only if the pupil is 13 or over. They sign in as before and find their work. If they forgot their password, \"Forgot your password?\" emails them.", "The account is no longer due to be deleted."] },
};

siteAdmin.post("/admin/people/:id/under-13/:what", handle(async (req, res) => {
  const w = Object.hasOwn(UNDER_13, req.params.what) ? UNDER_13[req.params.what] : null;
  if (!w || !UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  if (confirmFirst(req, res, { ...w, back: `/admin/people/${req.params.id}#alone` })) return;
  await op(req, w.op, { params: { id: req.params.id } });
  res.redirect(303, `/admin/people/${req.params.id}?done=${w.done}#alone`);
}));

// --- pausing a child's home account in a dispute (src/homeaccounts.js) ------------

const HOME_DONE = ["paused", "restarted", "restarted_ended"];

function homeSection(req, p, h) {
  const me = `/admin/people/${p.person_id}`;
  return `<h2 id="home">Home account</h2>
${HOME_DONE.includes(req.query.done) ? notice(PERSON_DONE[req.query.done]) : ""}
<p>A parent made this account for a child.${h.ended_at ? ` The parent ended their permission on ${day(h.ended_at)}. ${h.paused_at ? "It is not deleted while it is paused." : `It is deleted on ${day(h.delete_after)}.`}` : ""}</p>
${h.paused_at ? `<p class="kp-alert kp-alert-warning">Paused since ${when(h.paused_at)}. The child can't sign in, and nothing is deleted.</p>
<form method="post" action="${me}/restart">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Restart the account</button></form>`
    : `<p>If someone says the adult who gave permission was not entitled to, pause the account while you find out.</p>
<form method="post" action="${me}/pause">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Pause the account</button></form>`}`;
}

siteAdmin.post("/admin/people/:id/pause", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const back = `/admin/people/${req.params.id}#home`;
  if (confirmFirst(req, res, { title: "Pause this account?", back, button: "Pause it",
    lines: ["The child can't sign in, here or in any app, until you restart the account.",
      "Nothing is deleted while it is paused, even if the parent ends their permission.",
      "UMS emails nobody. Write to both adults yourself, and note what happened in the rights request log."] })) return;
  await op(req, "admin.home.pause", { params: { id: req.params.id } });
  res.redirect(303, `/admin/people/${req.params.id}?done=paused#home`);
}));

siteAdmin.post("/admin/people/:id/restart", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const back = `/admin/people/${req.params.id}#home`;
  const { home } = await op(req, "admin.read.person", { params: { id: req.params.id } });
  if (confirmFirst(req, res, { title: "Restart this account?", back, button: "Restart it",
    lines: home?.ended_at ? ["The parent ended their permission, so the child still can't sign in.",
      `The account and its data are deleted on ${day(home.delete_after)}, or within a day if that date has passed. That can't be undone.`]
      : ["The child can sign in again, with the same username and password."] })) return;
  const r = await op(req, "admin.home.restart", { params: { id: req.params.id } });
  res.redirect(303, `/admin/people/${req.params.id}?done=${r.sign_in ? "restarted" : "restarted_ended"}#home`);
}));

siteAdmin.post("/admin/people/:id/data-link", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  if (confirmFirst(req, res, { title: "Email a link to their data?", back: `/admin/people/${req.params.id}#rights`, button: "Send it",
    lines: ["UMS emails the login's own address a link to sign in and download their data. Send it only for a request from this person."] })) return;
  const r = await op(req, "admin.person.data_link", { params: { id: req.params.id } });
  res.redirect(303, `/admin/people/${req.params.id}?done=${r.sent ? "data_link" : "data_link_unsent"}#rights`);
}));

siteAdmin.post("/admin/people/:id/totals", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const objects = req.body.objects === "yes";
  await op(req, "admin.person.totals_objection", { params: { id: req.params.id }, body: { objects } });
  res.redirect(303, `/admin/people/${req.params.id}?done=${objects ? "totals_out" : "totals_in"}#rights`);
}));

siteAdmin.post("/admin/people/:id/names", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  await op(req, "admin.person.update", { params: { id: req.params.id }, body: { given_name: req.body.given_name, family_name: req.body.family_name } });
  res.redirect(303, `/admin/people/${req.params.id}?done=name#rights`);
}));

siteAdmin.get("/admin/people/:id/erase", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const plan = await op(req, "admin.read.person_removal", { params: { id: req.params.id } });
  const rights = await op(req, "admin.read.person_rights", { params: { id: req.params.id } });
  const me = `/admin/people/${req.params.id}`;
  const rm = plan.removes;
  page(res, { title: "Delete everywhere", body: `<p class="lg-small"><a href="${me}">${esc(plan.person.name)}</a></p>
<h1 class="lg-h1">Delete ${esc(plan.person.name)} everywhere?</h1>
<ul><li>The person, ${rm.memberships} school role${rm.memberships === 1 ? "" : "s"}, ${rm.class_places} class place${rm.class_places === 1 ? "" : "s"}, ${rm.guardian_links} guardian link${rm.guardian_links === 1 ? "" : "s"} and ${rm.activity_events} activity event${rm.activity_events === 1 ? "" : "s"}.</li>
<li>Their login: ${esc(plan.account.action === "delete" ? "deleted, with its sign-in" : "kept, because another of their records uses it")}.</li>
<li>Apps told to delete their copy: ${rights.apps_that_may_hold_a_copy.length ? esc(rights.apps_that_may_hold_a_copy.join(", ")) : "none"}.</li>
<li>The audit log keeps ids and counts only, for 6 years.</li></ul>
${plan.can_remove ? `<form method="post" action="${me}/erase">${csrfField(req)}
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="sure" value="yes" required><span>This person (or their school) asked for their data to be deleted.</span></label>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Delete everywhere</button>
<a class="kp-btn kp-secondary lg-inline-btn" href="${me}">Cancel</a></form>`
    : `<p class="kp-alert kp-alert-warning">It can't be deleted yet:</p><ul>${plan.blockers.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>
<p><a class="kp-btn kp-secondary lg-inline-btn" href="${me}">Back</a></p>`}` });
}));

siteAdmin.post("/admin/people/:id/erase", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  if (req.body.sure !== "yes") return res.redirect(303, `/admin/people/${req.params.id}/erase`);
  await op(req, "admin.person.remove", { params: { id: req.params.id }, body: { confirm: true, reason: "rights_request" } });
  page(res, { title: "Deleted", body: `<h1 class="lg-h1">Deleted</h1>
<p>The person is deleted from UMS. Every app that may hold a copy reads this from the apps' feed and deletes theirs.</p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="/admin/people">Find people</a></p>` });
}));

// --- emails to parents about a change (GDPR rule 25; src/parentemails.js) ----------

async function parentEmailsPage(req, res, { typed = {}, error = null, status = 200 } = {}) {
  const { emails, parents } = await op(req, "admin.read.parent_emails");
  const kind = (v, label, hint) => `<label class="kp-check"><input type="radio" name="kind" value="${v}" required${typed.kind === v ? " checked" : ""}><span><strong>${label}</strong><br>${hint}</span></label>`;
  page(res, { status, title: "Emails to parents", body: `<h1 class="lg-h1">Emails to parents</h1>
${notice(req.query.done === "sent" ? "The email is on its way. Reload this page to see how many have gone." : "")}
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<p>Tell parents about a change to our terms, our privacy statement or the apps. The email goes to every parent with an open account who agreed to our terms: ${plural(parents, "parent", "parents")} now. Never use it for adverts.</p>
<form class="kp-form" method="post" action="/admin/parent-emails">${csrfField(req)}${hidden("id", typed.id ?? randomUUID())}
<fieldset class="kp-field"><legend class="kp-label">How big is the change?</legend>
${kind("small", "Small", "It can start at any time.")}
${kind("important", "Important", `An important change to the terms. It must start at least ${NOTICE_DAYS} days after the email.`)}</fieldset>
<div class="kp-field"><label class="kp-label" for="starts_on">Starts on</label><input class="kp-input" id="starts_on" name="starts_on" type="date" value="${esc(typed.starts_on)}" aria-describedby="starts_on-h">
<span class="kp-hint" id="starts_on-h">Needed for an important change: ${longDay(earliestStart())} or later. The email says this date.</span></div>
<div class="kp-field"><label class="kp-label" for="subject">Subject</label><input class="kp-input" id="subject" name="subject" required maxlength="120" value="${esc(typed.subject)}"></div>
<div class="kp-field"><label class="kp-label" for="body">What changes</label><textarea class="kp-input" id="body" name="body" rows="10" required maxlength="5000" aria-describedby="body-h">${esc(typed.body)}</textarea>
<span class="kp-hint" id="body-h">Plain words. The start date, how to reach us and why they get this email are added below it.</span></div>
<button class="kp-btn kp-primary" type="submit">Check the email</button></form>
<h2>Sent before</h2>
${emails.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">When</th><th scope="col">Subject</th><th scope="col">Change</th><th scope="col">Starts on</th><th scope="col">Sent</th><th scope="col">Waiting</th><th scope="col">Failed</th></tr></thead><tbody>
${emails.map((e) => `<tr><td>${when(e.created_at)}</td><td>${esc(e.subject)}</td><td>${e.important ? "Important" : "Small"}</td><td>${esc(e.starts_on ?? "")}</td><td>${e.sent}</td><td>${e.waiting}</td><td>${e.failed}</td></tr>`).join("")}
</tbody></table></div>
<p class="lg-small">An email that can't be sent is tried ${MAX_TRIES} times, ${RETRY_MINUTES} minutes apart, and then counts as failed.</p>` : "<p>None yet.</p>"}` });
}

siteAdmin.get("/admin/parent-emails", handle((req, res) => parentEmailsPage(req, res)));

siteAdmin.post("/admin/parent-emails", handle(async (req, res) => {
  const { id, kind, starts_on, subject, body } = req.body;
  const typed = { id, kind, starts_on, subject, body };
  try {
    if (req.body.confirm !== "yes") {
      const c = await op(req, "admin.parent_email.check", { body: typed });
      if (!c.parents) return await parentEmailsPage(req, res, { typed, status: 409, error: "There are no parents to email." });
      confirmFirst(req, res, { title: `Send this to ${plural(c.parents, "parent", "parents")}?`, back: "/admin/parent-emails", button: "Send it",
        lines: ["It can't be called back once it is sent.", `Subject: ${c.email.subject}`, ...c.text.trim().split(/\n+/)] });
      return;
    }
    await op(req, "admin.parent_email.send", { body: typed });
  } catch (e) {
    if (!e.status || e.status >= 500) throw e;
    return await parentEmailsPage(req, res, { typed: e.code === "already_sent" ? {} : typed, status: e.status, error: e.message });
  }
  sendSoon();
  res.redirect(303, "/admin/parent-emails?done=sent");
}));

// --- retention (GDPR rule 13; src/retentionjobs.js) --------------------------------

siteAdmin.get("/admin/retention", handle(async (req, res) => {
  const r = await op(req, "admin.read.retention");
  page(res, { title: "Retention", body: `<h1 class="lg-h1">Retention</h1>
<p>What each retention job would delete now. ${r.mode === "delete"
    ? "The jobs are <strong>on</strong>: they delete what is due every few hours."
    : "The jobs are in <strong>preview</strong>: they only count what is due and delete nothing. <code>UMS_RETENTION_JOBS=delete</code> in the server's settings file turns them on."}</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Job</th><th scope="col">Kept for</th><th scope="col">Due now</th><th scope="col">Note</th></tr></thead><tbody>
${r.jobs.map((j) => `<tr><td>${esc(j.label)}</td><td>${esc(j.rule)}</td><td>${esc(j.due)}</td><td>${esc(j.note ?? "")}</td></tr>`).join("")}
</tbody></table></div>
<h2>Recent runs</h2>
${r.recent_runs.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">When</th><th scope="col">Mode</th><th scope="col">Deleted or flagged</th></tr></thead><tbody>
${r.recent_runs.map((x) => `<tr><td>${when(x.ran_at)}</td><td>${esc(x.mode)}</td><td>${esc(Object.entries(x.results).map(([k, v]) => {
    const did = (v.deleted ?? 0) + (v.flagged ?? 0);
    return x.mode === "delete" ? (did || v.blocked ? `${k} ${did}${v.blocked ? ` (${v.blocked} blocked)` : ""}` : "") : (v.due ? `${k} ${v.due} due` : "");
  }).filter(Boolean).join(", ") || "nothing")}</td></tr>`).join("")}
</tbody></table></div>` : "<p>None yet.</p>"}` });
}));

// --- sign in flows --------------------------------------------------------------

// A matrix of the sign-in flows and the apps (Leroy, Dec 29 2026). "All apps"
// allows a flow; each app then has its own switch. Off for all apps is off in
// every app, whatever its own switch says. Changes apply at once.
const FLOW_TEXT = {
  // name, what it is, for all apps going on, for all apps going off
  guest: ["Guest", "People use an app with no account.", null, null],
  pupil: ["Pupil", "A pupil makes an account on their own.",
    (w) => `Pupil accounts: anyone who says they are ${w.minSignupAge} or over can make one.`, "Pupil accounts: nobody can make one."],
  pupil_parent: ["Pupil + Parent", "A parent makes an account at home for a child under 13.",
    () => "Pupil + Parent accounts: any parent can make one for a child.", "Pupil + Parent accounts: nobody can make one."],
  teacher: ["Teacher (joining a school's class)", "Pupils join a class in their school with a class link, class code or pupil card. After that they sign in with School.",
    () => "Joining a school's class: class links, class codes and new pupil cards work.", "Joining a school's class: class links, class codes and new pupil cards stop working in every school."],
  school: ["School", "Staff, pupils and parents of a school. Schools sign up and invite their staff.",
    () => "Schools: new schools can sign up, and schools can invite staff.", "Schools: no new schools, staff invitations stop working (also those already sent), and no new users are made."],
  teacher_no_school: ["Teacher without a school", "A teacher makes a class of made-up names with PINs, with no school behind it (GDPR rule 25).",
    () => "Teacher without a school: any adult with an email address can make classes of made-up names.",
    "Teacher without a school: no new teachers, classes or pupils. A class nobody uses for 90 days is still deleted, also while this is off."],
};
const FLOWS = SIGN_IN_FLOWS.map((f) => { const [name, hint, on, off] = FLOW_TEXT[f.api]; return { ...f, name, hint, on, off }; });
const flowField = (app, flow) => `app:${app.code}:${flow.api}`;

siteAdmin.get("/admin/sign-in-flows", handle(async (req, res) => {
  const inst = installation();
  const { saved_at: savedAt, apps } = await op(req, "admin.read.sign_in_flows");
  const box = (name, on, label) => `<label class="sf-cell"><input type="checkbox" name="${esc(name)}" value="yes"${on ? " checked" : ""} aria-label="${esc(label)}"></label>`;
  page(res, { title: "Sign In Flows", body: `<h1 class="lg-h1">Sign In Flows</h1>
${notice(req.query.done === "saved" ? "Saved. The change is already working." : "")}
<p>Choose how people get into each app. <strong>All apps</strong> on allows a flow, and then you tick the apps that use it. <strong>All apps</strong> off switches the flow off in every app, and the ticks are kept for later.</p>
<p>Off stops everyone who uses that flow, also people who already have an account. They can still open UMS itself.</p>
<p class="lg-small">${savedAt ? `Last saved ${when(savedAt)}.` : "Nobody has saved this page yet. Every flow stays off until you switch it on here."}</p>
<form method="post" action="/admin/sign-in-flows">${csrfField(req)}
<p class="sf-swipe">Swipe the table sideways to see every app.</p>
<div class="lg-tablewrap"><table class="sf-matrix"><thead><tr><th scope="col">Flow</th><th scope="col" class="sf-all">All apps</th>${apps.map((a) =>
    `<th scope="col">${esc(a.name)}${a.data_mode === "school_agreement" && !a.approved ? `<br><span class="adm-badge is-warn">Not approved</span>` : ""}</th>`).join("")}</tr></thead><tbody>
${FLOWS.map((f) => `<tr><th scope="row">${esc(f.name)}<span class="sf-hint">${esc(f.hint)}</span></th><td class="sf-all">${box(`all:${f.api}`, inst[f.key], `${f.name}: all apps`)}</td>${apps.map((a) =>
    `<td>${flowFits(a, f) ? box(flowField(a, f), a[f.column], `${f.name}: ${a.name}`) : `<span title="Keeps no personal data, so nobody signs in">–</span>`}</td>`).join("")}</tr>`).join("\n")}
</tbody></table></div>
<p class="kp-alert kp-alert-warning"><strong>Before you tick Guest for an app:</strong> it must already show guests the Childline notice and the line that nothing is saved, and clear their work when they leave. If it uses AI, its AI settings must be finished too (GDPR rule 27).</p>
<h2>Pupil accounts</h2>
<div class="kp-form">
<div class="kp-field"><label class="kp-label" for="min-age">Youngest age for Pupil</label><select class="kp-input" id="min-age" name="self_signup_min_age">
${[13, 14, 15, 16, 17, 18].map((n) => `<option value="${n}"${n === inst.minSignupAge ? " selected" : ""}>${n}</option>`).join("")}</select></div>
<div class="kp-field"><label class="kp-check"><input class="kp-checkbox" type="checkbox" name="school_pick_list" value="yes"${inst.schoolPickList ? " checked" : ""} aria-describedby="pick-hint"><span><strong>School pick-list for Pupil accounts</strong></span></label>
<p class="kp-hint" id="pick-hint">The pupil may choose their school from a list. You see only counts, for schools with 10 or more. Does nothing while Pupil is off.</p></div>
<button class="kp-btn kp-primary" type="submit">Save</button></div></form>
<h2>Good to know</h2>
<ul><li>An app opens only the flows it has built, whatever is ticked here.</li>
<li>UMS refuses sign-ins itself. Guests never reach UMS, so each app has to follow the Guest tick.</li>
<li>Every flow except Guest also needs the app to be approved at <a href="/admin/apps">Apps</a>. For School, each school also switches the app on.</li>
<li>What people can do once they are in is set at <a href="/admin/functions">Functions</a>.</li>
<li>Site admins can always sign in to UMS.</li></ul>` });
}));

const nameList = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

siteAdmin.post("/admin/sign-in-flows", handle(async (req, res) => {
  const b = req.body, inst = installation();
  const { apps } = await op(req, "admin.read.sign_in_flows");
  const want = { minSignupAge: Number(b.self_signup_min_age), schoolPickList: b.school_pick_list === "yes",
    ...Object.fromEntries(FLOWS.map((f) => [f.key, b[`all:${f.api}`] === "yes"])),
    apps: Object.fromEntries(apps.map((a) => [a.code, Object.fromEntries(FLOWS.filter((f) => flowFits(a, f)).map((f) => [f.api, b[flowField(a, f)] === "yes"]))])) };
  // What changes for people, flow by flow: a tick alone may change nothing yet.
  const lines = FLOWS.flatMap((f) => {
    const opens = [], closes = [], waits = [];
    for (const a of apps.filter((x) => flowFits(x, f))) {
      const next = { ...a, [f.column]: want.apps[a.code][f.api] };
      const was = flowWorks(a, f, inst), will = flowWorks(next, f, want);
      if (was !== will) (will ? opens : closes).push(a.name);
      else if (!will && next[f.column] && !a[f.column]) waits.push(a.name);
    }
    return [
      want[f.key] !== inst[f.key] && (want[f.key] ? f.on?.(want) : f.off),
      opens.length && `${f.name} goes on in ${nameList(opens)}.`,
      opens.length && f.key === "guest" && `Check first that ${nameList(opens)} already shows guests the Childline notice and the line that nothing is saved, and clears their work (GDPR rule 27).`,
      closes.length && `${f.name} goes off in ${nameList(closes)}${f.key === "guest" || f.key === "teacher" ? "" : ", also for people who already have an account"}.`,
      want[f.key] && !inst[f.key] && !opens.length && `${f.name} is allowed, but no app uses it yet.`,
      waits.length && `${f.name} is ticked for ${nameList(waits)}, but stays off until ${want[f.key] ? "the app is approved" : "All apps is on"}.`,
    ].filter(Boolean);
  });
  if (lines.length && confirmFirst(req, res, { title: "Change the sign-in flows?", lines: [...lines, "This works at once."], back: "/admin/sign-in-flows", button: "Yes, change it" })) return;
  await op(req, "admin.installation.update", { body: want });
  await loadInstallation(pool);
  res.redirect(303, "/admin/sign-in-flows?done=saved");
}));

// --- functions --------------------------------------------------------------------

// What people can do once they are in an app (company design rule 38; src/functions.js):
// each app's own list, from its latest release, with a switch for each flow.
const FN_FLOWS = FUNCTION_FLOWS.map((api) => ({ api, name: FLOW_TEXT[api][0] }));
const fnField = (fn, flow) => `fn:${fn}:${flow}`;

siteAdmin.get("/admin/functions", handle(async (req, res) => {
  const { apps, shared, all_off: allOff } = await op(req, "admin.read.functions");
  const box = (name, on, label) => `<label class="sf-cell"><input type="checkbox" name="${esc(name)}" value="yes"${on ? " checked" : ""} aria-label="${esc(label)}"></label>`;
  const never = `<span title="This way in can never have it">–</span>`;
  const table = (first, open, rows) => `<p class="sf-swipe">Swipe the table sideways to see every way in.</p>
<div class="lg-tablewrap"><table class="sf-matrix fn-matrix"><thead><tr><th scope="col">${first}</th>${FN_FLOWS.map((f) =>
    `<th scope="col">${esc(f.name)}${open && !open.includes(f.api) ? `<br><span class="adm-badge">Closed</span>` : ""}</th>`).join("")}</tr></thead><tbody>${rows.join("\n")}</tbody></table></div>`;
  // A form for each app: a tick changed in one app's table can't be lost or saved with another's.
  const form = (app, name, body) => `<form method="post" action="/admin/functions">${csrfField(req)}${hidden("app", app)}
${body}<button class="kp-btn kp-primary lg-inline-btn" type="submit" aria-label="Save ${esc(name)}">Save</button></form>`;
  const nameOf = (code) => apps.find((a) => a.code === code)?.name ?? code;
  const section = (a) => {
    const listed = a.functions.filter((f) => f.listed), old = a.functions.filter((f) => !f.listed);
    return `<h2 id="app-${esc(a.code)}">${esc(a.name)}</h2>
${a.functions_sent_at ? `<p class="lg-small">List from version <code>${esc(a.functions_release)}</code>, sent ${when(a.functions_sent_at)}.</p>` : `<p>This app has not sent its list of functions yet. It does that by itself with its next release.</p>`}
${listed.length ? form(a.code, a.name, table("Function", openFlows(a), listed.map((f) => `<tr><th scope="row">${esc(f.name)}<span class="sf-hint">${esc(f.description)}</span>${hidden(`has:${f.code}`, "yes")}</th>${FN_FLOWS.map((fl) =>
      `<td>${f.flows.includes(fl.api) ? box(fnField(f.code, fl.api), f.on_flows.includes(fl.api), `${f.name} in ${a.name}: ${fl.name}`)
        + ((allOff[f.code] ?? []).includes(fl.api) ? `<span class="fn-off">Off in all apps</span>` : "") : never}</td>`).join("")}</tr>`))) : ""}
${old.length ? `<p class="lg-small">No longer in the app, so off: ${esc(old.map((f) => f.name).join(", "))}. The switches are kept in case the app goes back to an earlier version.</p>` : ""}`;
  };
  page(res, { title: "Functions", body: `<h1 class="lg-h1">Functions</h1>
${notice(req.query.done === "saved" ? "Saved. The apps follow within 30 seconds." : "")}
<p>Choose what people can do once they are in an app, for each way in. Every function starts off, and each app sends its own list.</p>
<p><strong>Closed</strong> means that nobody can come into the app that way now. Its ticks here do nothing until you open it at <a href="/admin/sign-in-flows">Sign In Flows</a>.</p>
${shared.length ? `<h2 id="all-apps">All apps</h2>
<p>These functions are in more than one app. Untick one here to switch it off in all of them. A tick here only allows it: each app's own tick below decides.</p>
${form("", "All apps", table("Function", null, shared.map((s) => `<tr><th scope="row">${esc(s.name)}<span class="sf-hint">${esc(nameList(s.apps.map(nameOf)))}</span>${hidden(`has:${s.code}`, "yes")}</th>${FN_FLOWS.map((fl) =>
    `<td>${s.flows.includes(fl.api) ? box(fnField(s.code, fl.api), !s.off_flows.includes(fl.api), `${s.name} in all apps: ${fl.name}`) : never}</td>`).join("")}</tr>`)))}` : ""}
${apps.map(section).join("\n")}
<h2>Good to know</h2>
<ul><li>A dash means that this way in can never have the function, because a design rule or the app itself rules it out.</li>
<li>Pupils who join a school's class with a link, code or card then use the app with School. So do the parents of school pupils.</li>
<li>Where a school has its own setting, such as leaderboards, the school must switch it on too.</li>
<li>If UMS stops answering, an app keeps its last switches for up to 10 minutes, and then everything is off. To stop a function at once while UMS is down, stop that app's own server.</li>
<li>Protections have no switch: the Childline notice, Report a concern, the sign that a parent can see progress, and the links to the privacy notices.</li></ul>` });
}));

siteAdmin.post("/admin/functions", handle(async (req, res) => {
  const b = req.body;
  const { apps, shared, all_off: allOff } = await op(req, "admin.read.functions");
  // Only what the page showed: a function that a release added since then isn't unticked.
  const want = { apps: {}, all_off: {} };
  const app = String(b.app ?? ""); // "" = the All apps table
  for (const s of shared) if (!app && b[`has:${s.code}`] === "yes") {
    want.all_off[s.code] = FUNCTION_FLOWS.filter((fl) => (s.flows.includes(fl) ? b[fnField(s.code, fl)] !== "yes" : s.off_flows.includes(fl)));
  }
  const lines = [];
  for (const a of apps) for (const f of a.functions.filter((x) => x.listed)) {
    const shown = app === a.code && b[`has:${f.code}`] === "yes";
    const next = shown ? FUNCTION_FLOWS.filter((fl) => (f.flows.includes(fl) ? b[fnField(f.code, fl)] === "yes" : f.on_flows.includes(fl))) : f.on_flows;
    if (shown) (want.apps[a.code] ??= {})[f.code] = next;
    const open = openFlows(a), offNow = allOff[f.code] ?? [], offNext = want.all_off[f.code] ?? offNow;
    const goes = { on: [], off: [], waits: [], blocked: [] };
    for (const fl of FN_FLOWS) {
      const was = functionWorks(f, fl.api, open, offNow), will = functionWorks({ ...f, on_flows: next }, fl.api, open, offNext);
      if (was !== will) goes[will ? "on" : "off"].push(fl.name);
      else if (!will && next.includes(fl.api) && !f.on_flows.includes(fl.api)) goes[offNext.includes(fl.api) ? "blocked" : "waits"].push(fl.name);
    }
    if (goes.on.length) lines.push(`${f.name} goes on in ${a.name} for ${nameList(goes.on)}.`);
    if (goes.off.length) lines.push(`${f.name} goes off in ${a.name} for ${nameList(goes.off)}, also for people using it now.`);
    if (goes.waits.length) lines.push(`${f.name} is ticked in ${a.name} for ${nameList(goes.waits)}, but does nothing until that way in is open.`);
    if (goes.blocked.length) lines.push(`${f.name} is ticked in ${a.name} for ${nameList(goes.blocked)}, but stays off while it is off in all apps.`);
  }
  if (lines.length && confirmFirst(req, res, { title: "Change the functions?", lines: [...lines, "The apps follow within 30 seconds."], back: "/admin/functions", button: "Yes, change it" })) return;
  await op(req, "admin.functions.update", { body: want });
  res.redirect(303, "/admin/functions?done=saved");
}));

/** Where alerts go, or that they have nowhere to go. */
function alertsLine({ on, problems, waiting }) {
  const n = waiting === 1 ? "1 alert is" : `${waiting} alerts are`;
  const wrong = problems.length ? ` ${problems.map((p) => `${esc(p[0].toUpperCase() + p.slice(1))}.`).join(" ")}` : "";
  return on.length ? `<p>Alerts go to: <strong>${on.join(", ")}</strong>.${waiting ? ` ${n} waiting to be sent; UMS tries every ${config.alerts.sendSeconds} seconds.` : ""}${wrong}</p>`
    : `<p class="kp-alert kp-alert-warning" role="status"><strong>Alerts have nowhere to go.</strong> Nobody is told when something is wrong. Set up ntfy (<code>UMS_NTFY_URL</code>, <code>UMS_NTFY_TOPIC</code>, <code>UMS_NTFY_TOKEN</code>) or <code>UMS_ALERT_EMAIL</code> on the server. ${waiting ? `${n} waiting and will be sent then.` : "None are waiting."}${wrong}</p>`;
}

// --- installation ---------------------------------------------------------------

// What this installation is (src/installation.js). The switches that protect
// the data itself are shown, but set only in the server's deploy/.env.
siteAdmin.get("/admin/installation", handle(async (req, res) => {
  const inst = installation();
  const alerts = await alertChannels(pool);
  const canaries = await listCanaries(pool), used = await canaryUses(pool);
  const report = inst.schoolPickList ? await pickReport(pool) : null;
  page(res, { title: "Installation", body: `<h1 class="lg-h1">Installation</h1>
<p>UMS runs once per country. These settings are for the whole installation, never for one school.</p>
${facts([["Installation", esc(inst.name === "uk" ? "United Kingdom (uk)" : inst.name === "sa" ? "Saudi Arabia (sa)" : inst.name)], ["Data region", esc(inst.dataRegion)]])}
<p>How people get into the apps is set at <a href="/admin/sign-in-flows">Sign In Flows</a>.</p>
<h2 id="server-settings">Set on the server only</h2>
<p>These protect the data, so they are changed only in the server's settings file (<code>deploy/.env</code>), followed by a redeploy.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Switch</th><th scope="col">Here</th><th scope="col">GDPR rule</th><th scope="col">Setting</th></tr></thead><tbody>
${describe(inst).filter(([, , , , editable]) => !editable).map(([label, value, keys, rule]) => `<tr><td>${esc(label)}</td><td>${esc(value)}</td><td>${esc(rule)}</td><td><code>${esc(keys)}</code></td></tr>`).join("")}
</tbody></table></div>
${report ? `<h2 id="school-picks">Schools chosen by pupils who signed up alone</h2>
<p>Only counts, and only for schools that ${report.min} or more pupils chose (GDPR rule 18). Nothing here says who chose them. We contact the school, never the pupils.</p>
${report.schools.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">School</th><th scope="col">Town</th><th scope="col">List id</th><th scope="col">Pupils</th></tr></thead><tbody>
${report.schools.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.town ?? "")}</td><td><code>${esc(r.ref)}</code></td><td>${r.pupils}</td></tr>`).join("")}
</tbody></table></div>` : `<p>No school has ${report.min} or more yet.</p>`}` : ""}
<h2 id="admin-login">Site admin sign-in</h2>
${facts([["One-time code needed", config.admin.twoStep ? "On" : "Off (UMS_ADMIN_TWO_STEP)"], ["Separate admin login needed", config.admin.separateLogin ? "On" : "Off (UMS_ADMIN_SEPARATE_LOGIN)"],
  ["This sign-in", esc(req.web?.twoStep ? "With a one-time code" : "Password only")]])}
<h2 id="alerts">Alerts</h2>
${alertsLine(alerts)}
<h2 id="canaries">Canaries</h2>
<p>Made-up keys and logins planted where a thief would look. Nothing legitimate uses them, so any use is refused and raises an alert
(audit log action <code>canary.tripped</code>). Plant them with <code>scripts/plant-canaries.js</code>.</p>
${canaries.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Kind</th><th scope="col">Label</th><th scope="col">Planted</th><th scope="col">Used</th></tr></thead><tbody>
${canaries.map((c) => `<tr><td>${esc(c.kind)}</td><td>${esc(c.label)}</td><td>${when(c.created_at)}</td><td>${c.seen_count ? `<strong>${c.seen_count} times, last ${when(c.last_seen_at)}</strong>` : "Never"}</td></tr>`).join("")}
</tbody></table></div>` : `<p><strong>None planted yet.</strong></p>`}
${used.length ? `<h3 id="canary-uses">Latest uses</h3>
<p>Alerts leave out the address, so it is only here. Follow the breach plan.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">When</th><th scope="col">Kind</th><th scope="col">Label</th><th scope="col">Asked for</th><th scope="col">From address</th></tr></thead><tbody>
${used.map((u) => `<tr><td>${when(u.occurred_at)}</td><td>${esc(u.kind ?? "")}</td><td>${esc(u.label ?? "")}</td><td>${esc(u.where ?? "")}</td><td>${esc(u.ip ?? "Not known")}</td></tr>`).join("")}
</tbody></table></div>` : ""}` });
}));

// --- what's new -----------------------------------------------------------------

// A line for each change to UMS, from the files in whats-new/ (src/whatsnew.js).
siteAdmin.get("/admin/whats-new", handle(async (_req, res) => {
  page(res, { title: "What's new", body: `<h1 class="lg-h1">What&#39;s new</h1>
<p>Changes to UMS, newest first. This server has every change listed here. The date is when the change was finished, so this server may have got it later.</p>
${whatsNew.map((d) => `<h2>${esc(longDay(d.date))}</h2>
<ul>${d.lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`).join("\n")}` });
}));

// --- audit log ------------------------------------------------------------------

siteAdmin.get("/admin/audit", handle(async (req, res) => {
  const action = String(req.query.action ?? "").trim().slice(0, 60);
  const outcome = ["ok", "refused", "error"].includes(req.query.outcome) ? req.query.outcome : "";
  const flag = ["any", "warn", "high"].includes(req.query.flag) ? req.query.flag : "";
  const { entries } = await op(req, "admin.read.audit", { query: { action, outcome, flag, limit: 100 } });
  const hb = await heartbeatStatus(pool);
  const stale = await appsNotSyncing(pool);
  const flagWord = (e) => (e.flag === "warn" ? "Warning" : e.alerted_at ? "High: alerted" : "High: not sent yet");
  const alerts = await alertChannels(pool);
  page(res, { title: "Audit log", body: `<h1 class="lg-h1">Audit log</h1>
<p>The latest 100 changes (page views and app sign-ins are logged too, but not listed here unless flagged; for sign-ins, filter by keycloak.). Details stay in UMS.</p>
<p class="kp-alert ${hb.ok ? "kp-alert-success" : "kp-alert-warning"}" role="status">${hb.ok
    ? `The log is writing: newest entry ${when(hb.last_event_at)}. UMS adds a heartbeat entry every 15 minutes.`
    : `There has been no heartbeat${hb.last_heartbeat_at ? ` since ${when(hb.last_heartbeat_at)}` : " yet"}. A gap of 30 minutes is a high alert.`}</p>
${stale.length ? `<p class="kp-alert kp-alert-warning" role="status">Apps that have not read the archived accounts for 24 hours: <strong>${stale.map((a) => esc(a.name)).join(", ")}</strong>.</p>
` : ""}<p>Warning signs are flagged as they are written: bulk exports (high from the second one from a school in 24 hours), people read across schools, refused site admin sign-ins, sign-ins from a new address, many failed sign-ins from one address, locked accounts, apps that stop reading the archived accounts, changes made straight in Keycloak, mass changes and deletions. High ones, and new schools signing up, are sent at once.</p>
${alertsLine(alerts)}
<form class="sa-filter" method="get" action="/admin/audit">
<label class="kp-label" for="action">Action starts with</label><input class="kp-input" id="action" name="action" value="${esc(action)}" maxlength="60" placeholder="admin.school">
<label class="kp-label" for="outcome">Outcome</label><select class="kp-input" id="outcome" name="outcome">
${["", "ok", "refused", "error"].map((v) => `<option value="${v}"${v === outcome ? " selected" : ""}>${v || "Any"}</option>`).join("")}</select>
<label class="kp-label" for="flag">Warning signs</label><select class="kp-input" id="flag" name="flag">
${[["", "All entries"], ["any", "Warning signs only"], ["high", "High only"]].map(([v, l]) => `<option value="${v}"${v === flag ? " selected" : ""}>${l}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Show</button></form>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">Outcome</th><th scope="col">Warning sign</th><th scope="col">By (account)</th><th scope="col">How</th><th scope="col">Target</th></tr></thead><tbody>
${entries.map((e) => `<tr><td>${when(e.occurred_at)}</td><td>${esc(e.action)}</td><td>${esc(e.outcome)}</td><td>${e.flag ? `<strong>${flagWord(e)}</strong>: ${esc(e.flag_reason ?? "")}` : ""}</td><td><code>${esc(String(e.actor_account_id ?? "").slice(0, 8))}</code></td>
<td>${esc(e.via_app ?? "")}${e.capacity ? `, ${esc(e.capacity)}` : ""}</td><td>${esc(e.target_type ?? "")} ${e.target_type === "person" ? `<a href="/admin/people/${e.target_id}"><code>${esc(String(e.target_id).slice(0, 8))}</code></a>`
  : e.target_type === "school" ? `<a href="/admin/schools/${e.target_id}"><code>${esc(String(e.target_id).slice(0, 8))}</code></a>` : `<code>${esc(String(e.target_id ?? "").slice(0, 8))}</code>`}</td></tr>`).join("")}
</tbody></table></div>` });
}));
