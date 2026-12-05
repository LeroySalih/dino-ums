// UMS site admin pages, /admin (Leroy, Dec 5 2026). Only for accounts with
// is_platform_admin (granted with scripts/make-platform-admin.js).
//
//   /admin                    overview and every school with its status and licence
//   /admin/schools/:id        verify, pilot, data agreement, licences, apps, staff invitations
//   /admin/apps               the approved-app list
//   /admin/people             find people (id + first name + family initial only)
//   /admin/people/:id         one person
//   /admin/audit              recent changes
//
// Every read and change runs through adminOp() in src/admin.js: the same
// code, checks, redaction and audit rows as the Claude connector, with
// via_app 'ums-admin-web'. Like the connector, these pages show people only
// as id + "Sara A.": no full names, emails, usernames or PINs.
// Changes that are hard to undo, or that send email, ask to confirm first.
// No Keycloak admin features here.
import express from "express";
import { pool } from "./db.js";
import { shell } from "./legal.js";
import { readWebSession } from "./websession.js";
import { adminOp, WEB_VIA } from "./admin.js";
import { audit } from "./people.js";
import { classChoiceSection, schoolStatus } from "./web.js";
import { isPlaceholderVersion } from "./agreements.js";
import { isSchoolOpen } from "./pilot.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const day = (d) => (d ? (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000) : new Date(d)).toISOString().slice(0, 10) : "");
const when = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE = { school_admin: "School admin", teacher: "Teacher", technician: "Technician", pupil: "Pupil", guardian: "Guardian" };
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

const nav = `<nav class="sa-nav" aria-label="Site admin"><a href="/admin">Schools</a><a href="/admin/apps">Apps</a><a href="/admin/people">People</a><a href="/admin/audit">Audit log</a></nav>`;
const page = (res, { title, body, status = 200 }) =>
  shell(res, { title: `${title} · Site admin`, signedIn: true, wide: true, status, body: `<article class="lg-doc sa">${nav}${body}</article>` });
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
    if (!s.account.is_platform_admin) {
      await audit(pool, { actorAccount: s.account.id, via: WEB_VIA, action: "admin.auth", outcome: "refused", after: { reason: "not_platform_admin", path: req.path } });
      return shell(res, { status: 403, signedIn: true, title: "Site admins only", body: `<article class="lg-doc"><h1 class="lg-h1">Site admins only</h1>
<p>This part of mr-salih.org is for its site admins.</p><p><a class="kp-btn kp-primary lg-inline-btn" href="/account">My account</a></p></article>` });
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
      const back = req.method === "POST" ? (req.originalUrl.match(/^\/admin\/(schools\/[0-9a-f-]{36}|apps)/i)?.[0] ?? "/admin") : "/admin";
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

siteAdmin.get("/admin", handle(async (req, res) => {
  const q = String(req.query.q ?? "").trim().slice(0, 100);
  const verification = ["unverified", "verified", "rejected"].includes(req.query.verification) ? req.query.verification : "";
  const [overview, { schools }] = [await op(req, "admin.read.overview"), await op(req, "admin.read.schools", { query: { q, verification, limit: 200 } })];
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
<form class="sa-filter" method="get" action="/admin">
<label class="kp-label" for="q">Name or code</label><input class="kp-input" id="q" name="q" value="${esc(q)}" maxlength="100">
<label class="kp-label" for="verification">Verification</label><select class="kp-input" id="verification" name="verification">
${["", "unverified", "verified", "rejected"].map((v) => `<option value="${v}"${v === verification ? " selected" : ""}>${v ? esc(v[0].toUpperCase() + v.slice(1)) : "Any"}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Show</button></form>
${schools.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">School</th><th scope="col">Pilot or school-wide</th><th scope="col">Verified</th><th scope="col">Data agreement</th><th scope="col">Licence</th><th scope="col">Members</th></tr></thead><tbody>
${schools.map((s) => `<tr><td><a href="/admin/schools/${s.id}">${esc(s.name)}</a><br><span class="lg-small">${esc(s.short_code)}</span></td>
<td>${esc(statusOf(s).split(" · ")[0])}</td><td>${esc(ver(s))}</td>
<td>${esc(DATA[s.data_agreement.state] ?? s.data_agreement.state)}${s.data_agreement.state === "active" && s.data_agreement.is_interim ? " (interim)" : ""}</td>
<td>${s.licences.length ? s.licences.map((l) => (l.state === "lapsed" ? esc(licenceLine(l)) : `<strong>${esc(licenceLine(l))}</strong>`)).join("<br>") : "Free"}</td>
<td>${s.active_members}${s.pending_members ? `, ${s.pending_members} waiting` : ""}</td></tr>`).join("")}
</tbody></table></div>` : `<p>No schools match.</p>`}` });
}));

siteAdmin.get("/admin/schools/:id", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  const r = await op(req, "admin.read.school", { params: { id: req.params.id } });
  const { school: s, data_agreement: ag } = r;
  const base = `/admin/schools/${s.id}`;
  const csrf = csrfField(req);
  const done = { details: "Saved.", email_check: `Email check sent${req.query.to ? ` to ${req.query.to}` : ""}.`, verification: "Verification saved.",
    rollout: "Pilot setting saved.", agreement: "Agreement recorded.", agreement_end: "Agreement ended.", app: "App saved.",
    invite: `Invitation sent${req.query.to ? ` to ${req.query.to}` : ""}.`, revoke: "Invitation withdrawn.", classes: "Classes saved." }[req.query.done];
  const lc = await op(req, "admin.read.licensed_classes", { params: { id: req.params.id } });
  const members = Object.entries(s.members_by_role ?? {}).map(([k, n]) => `${n} ${(ROLE[k] ?? k).toLowerCase()}${n === 1 ? "" : "s"}`).join(", ") || "no members yet";
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  page(res, { title: s.name, body: `<p class="lg-small"><a href="/admin">All schools</a></p>
<h1 class="lg-h1">${esc(s.name)}</h1>
${notice(done)}
<p class="lg-meta">${esc(statusOf({ ...s, data_agreement: { state: ag.state, is_interim: ag.current?.is_interim, read_only_until: ag.read_only_until } }))}</p>
<p>Code <code>${esc(s.short_code)}</code> · ${esc(s.city ?? "")}${s.city ? ", " : ""}${esc(s.country_code)} · ${s.classes} classes · ${esc(members)}${s.pending_members ? ` · ${s.pending_members} waiting for approval` : ""}
<br><span class="lg-small">School id ${esc(s.id)} · group ${esc(s.group_id)}${s.schools_in_group > 1 ? ` (${esc(s.group_name)}, ${s.schools_in_group} schools)` : ""}</span></p>

<h2>Verification</h2>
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

<h2>Pilot or school-wide</h2>
<p>During a pilot, all classes work as normal without verification or a data agreement. After its last day, the school needs both.</p>
<form class="kp-form" method="post" action="${base}/rollout">${csrf}
<fieldset class="sa-radios"><legend class="kp-label">Status</legend>
<label class="kp-check"><input type="radio" name="rollout" value="pilot"${s.rollout === "pilot" ? " checked" : ""}><span>Pilot</span></label>
<label class="kp-check"><input type="radio" name="rollout" value="school_wide"${s.rollout !== "pilot" ? " checked" : ""}><span>School-wide</span></label></fieldset>
<div class="kp-field"><label class="kp-label" for="pilot_until">Last day of the pilot (blank = no end date)</label><input class="kp-input" id="pilot_until" name="pilot_until" type="date" value="${esc(day(s.pilot_until))}" min="${today}"></div>
<button class="kp-btn kp-primary" type="submit">Save</button></form>

<h2>Data agreement</h2>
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
  : `<p>The school has no active school admin yet. Invite one below first.</p>`}</details>
${ag.state === "active" ? `<details><summary>End the agreement</summary>
<p>The school's data becomes read-only for 12 months, then is deleted. Recording or signing again in that time brings it all back.</p>
<form class="kp-form" method="post" action="${base}/agreement/end">${csrf}
<div class="kp-field"><label class="kp-label" for="reason">Reason</label><input class="kp-input" id="reason" name="reason" required maxlength="300"></div>
<button class="kp-btn kp-secondary" type="submit">End the agreement</button></form></details>` : ""}

<h2>Licences</h2>
${r.licences.length ? `<p>Licences belong to the school's group${s.schools_in_group > 1 ? `, so they cover all ${s.schools_in_group} of its schools` : ""}. One per app; the latest is shown, running or not.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">App</th><th scope="col">Plan</th><th scope="col">Status</th><th scope="col">How</th><th scope="col">Started</th><th scope="col">Ends</th></tr></thead><tbody>
${r.licences.map((l) => `<tr><td>${esc(l.app ? l.app_name : "All apps")}</td><td>${esc(l.plan_name)} <span class="lg-small">${esc(l.plan_code)}</span></td>
<td>${l.state === "lapsed" ? esc(LICENCE[l.state]) : `<strong>${esc(LICENCE[l.state] ?? l.state)}</strong>`}${l.ended_reason && l.state !== "paused" ? `<br><span class="lg-small">${esc(ENDED[l.ended_reason] ?? l.ended_reason)}</span>` : ""}</td>
<td>${esc(HOW[l.source] ?? l.source)}</td><td>${day(l.starts_at)}</td><td>${l.ends_at ? day(l.ends_at) : "No end date"}</td></tr>`).join("")}
</tbody></table></div>` : `<p>No licence: the school is on the free plan for every app.</p>`}

<h2>Apps</h2>
${r.apps.length ? `<p>The school's admins switch apps on. You can too. Only approved apps are listed.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">App</th><th scope="col">Status</th><th scope="col">Since</th><th scope="col"></th></tr></thead><tbody>
${r.apps.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.enabled ? "<strong>On</strong>" : "Off"}</td><td>${day(a.changed_at)}</td>
<td><form method="post" action="${base}/apps/${encodeURIComponent(a.app)}">${csrf}<input type="hidden" name="enabled" value="${a.enabled ? "no" : "yes"}">
<button class="kp-btn kp-secondary sa-small-btn" type="submit">${a.enabled ? "Switch off" : "Switch on"}</button></form></td></tr>`).join("")}
</tbody></table></div>` : `<p>No apps are approved yet. <a href="/admin/apps">Approve apps</a>.</p>`}

${classChoiceSection(s, lc.apps, lc.classes, csrf, (a) => `${base}/licensed-classes/${encodeURIComponent(a.app)}`)}
<h2>School admins and staff invitations</h2>
<p>School admins: ${r.school_admins.length ? r.school_admins.map((p) => `<a href="/admin/people/${esc(p.person_id)}">${esc(p.name)}</a>`).join(", ") : "none yet"}.</p>
${!isSchoolOpen(s) ? `<p class="kp-alert kp-alert-warning">Verify the school, or start its pilot, before inviting staff.</p>` : `<form class="kp-form" method="post" action="${base}/invitations">${csrf}
<div class="kp-field"><label class="kp-label" for="inv_email">Email (on the school's domain where it has one)</label><input class="kp-input" id="inv_email" name="email" type="email" required maxlength="200"></div>
<div class="kp-field"><label class="kp-label" for="inv_role">Role</label><select class="kp-input" id="inv_role" name="role">
<option value="school_admin">School admin</option><option value="teacher">Teacher</option><option value="technician">Technician</option></select></div>
<button class="kp-btn kp-primary" type="submit">Send the invitation</button></form>`}
${r.invitations.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Expires</th><th scope="col"></th></tr></thead><tbody>
${r.invitations.map((i) => `<tr><td>${esc(i.email)}</td><td>${esc(ROLE[i.role] ?? i.role)}</td><td>${esc(i.status)}${i.status === "open" && !i.sent ? " (not emailed)" : ""}</td><td>${day(i.expires_at)}</td>
<td>${i.status === "open" ? `<form method="post" action="${base}/invitations/${esc(i.id)}/revoke">${csrf}<button class="kp-btn kp-secondary sa-small-btn" type="submit">Withdraw</button></form>` : ""}</td></tr>`).join("")}
</tbody></table></div>` : ""}

<h2>People</h2>
<p><a href="/admin/people?school_id=${s.id}">List this school's people</a></p>` });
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

siteAdmin.post("/admin/schools/:id/details", handle(async (req, res) => {
  await op(req, "admin.school.update", { params: { id: req.params.id }, body: { website: req.body.website ?? "", email_domain: req.body.email_domain ?? "" } });
  res.redirect(303, `${schoolBase(req)}?done=details`);
}));

siteAdmin.post("/admin/schools/:id/email-check", handle(async (req, res) => {
  const name = await schoolName(req);
  if (confirmFirst(req, res, { title: "Send the email check?", back: schoolBase(req), button: "Send it",
    lines: [`UMS will email ${req.body.email} a link to confirm it is an address of ${name ?? "the school"}.`] })) return;
  const r = await op(req, "admin.school.email_check", { params: { id: req.params.id }, body: { email: req.body.email } });
  if (r.confirm_url) return sendYourself(res, req, { what: "the email check", to: r.email, url: r.confirm_url });
  res.redirect(303, `${schoolBase(req)}?done=email_check&to=${encodeURIComponent(r.email)}`);
}));

siteAdmin.post("/admin/schools/:id/verification", handle(async (req, res) => {
  const name = await schoolName(req);
  const decision = req.body.decision;
  const text = { verified: `Mark ${name} as verified. You have checked its website and its email domain.`,
    rejected: `Reject ${name}. Its staff and pupils can't use it until it is verified (or while a pilot runs).`,
    unverified: `Set ${name} back to not verified. Its staff and pupils can't use it unless a pilot is running.` }[decision];
  if (text && confirmFirst(req, res, { title: "Change verification?", back: schoolBase(req), lines: [text] })) return;
  await op(req, "admin.school.verify", { params: { id: req.params.id }, body: { decision, note: req.body.note } });
  res.redirect(303, `${schoolBase(req)}?done=verification`);
}));

siteAdmin.post("/admin/schools/:id/rollout", handle(async (req, res) => {
  const name = await schoolName(req);
  const until = String(req.body.pilot_until ?? "").trim() || null;
  const text = req.body.rollout === "pilot"
    ? `${name} runs as a pilot ${until ? `until the end of ${until}` : "with no end date"}. All classes work without verification or an agreement until then.`
    : `${name} becomes school-wide. If it is not verified with a data agreement, its pupils lose access straight away.`;
  if (confirmFirst(req, res, { title: "Change the pilot setting?", back: schoolBase(req), lines: [text] })) return;
  await op(req, "admin.school.rollout", { params: { id: req.params.id }, body: { rollout: req.body.rollout, pilot_until: until } });
  res.redirect(303, `${schoolBase(req)}?done=rollout`);
}));

siteAdmin.post("/admin/schools/:id/agreement", handle(async (req, res) => {
  const s = UUID.test(req.params.id) ? (await pool.query(`select name, group_id from school where id = $1 and not is_personal`, [req.params.id])).rows[0] : null;
  if (!s) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  if (confirmFirst(req, res, { title: "Record this agreement?", back: schoolBase(req), button: "Record it",
    lines: [`A data agreement for ${s.name}, version ${req.body.version}${req.body.interim === "yes" ? " (interim)" : ""}, signed ${req.body.signed_at || "today"} by the ${req.body.signer_role}.`,
      "It replaces any agreement in force, and brings back a read-only school's data."] })) return;
  await op(req, "admin.agreement.record", { params: { id: s.group_id }, body: { signer_person_id: req.body.signer_person_id, signer_role: req.body.signer_role,
    version: req.body.version, signed_at: req.body.signed_at || null, interim: req.body.interim === "yes", note: req.body.note } });
  res.redirect(303, `${schoolBase(req)}?done=agreement`);
}));

siteAdmin.post("/admin/schools/:id/agreement/end", handle(async (req, res) => {
  const s = UUID.test(req.params.id) ? (await pool.query(`select name, group_id from school where id = $1 and not is_personal`, [req.params.id])).rows[0] : null;
  if (!s) return problem(res, { status: 404, text: "No such school.", back: "/admin" });
  if (confirmFirst(req, res, { title: "End the data agreement?", back: schoolBase(req), button: "End the agreement",
    lines: [`This ends the agreement for every school in ${s.name}'s group. The data becomes read-only for 12 months, then is deleted.`, `Reason: ${req.body.reason}`] })) return;
  await op(req, "admin.agreement.end", { params: { id: s.group_id }, body: { reason: req.body.reason } });
  res.redirect(303, `${schoolBase(req)}?done=agreement_end`);
}));

siteAdmin.post("/admin/schools/:id/apps/:code", handle(async (req, res) => {
  const enabled = req.body.enabled === "yes";
  if (!enabled && confirmFirst(req, res, { title: "Switch the app off?", back: schoolBase(req), button: "Switch it off",
    lines: [`${req.params.code} is switched off for ${await schoolName(req)}. Its teachers and pupils can't use it until it is switched on again.`] })) return;
  await op(req, "admin.school_app.set", { params: { id: req.params.id, code: req.params.code }, body: { enabled } });
  res.redirect(303, `${schoolBase(req)}?done=app`);
}));

siteAdmin.post("/admin/schools/:id/licensed-classes/:code", handle(async (req, res) => {
  const ids = req.body.reset === "yes" ? null : [req.body.class ?? []].flat().map(String);
  await op(req, "admin.licensed_classes.set", { params: { id: req.params.id, code: req.params.code }, body: { class_ids: ids } });
  res.redirect(303, `${schoolBase(req)}?done=classes`);
}));

siteAdmin.post("/admin/schools/:id/invitations", handle(async (req, res) => {
  const role = ROLE[req.body.role] ?? req.body.role;
  if (confirmFirst(req, res, { title: "Send the invitation?", back: schoolBase(req), button: "Send it",
    lines: [`UMS will email ${req.body.email} an invitation to join ${await schoolName(req)} as ${String(role).toLowerCase()}.`] })) return;
  const r = await op(req, "admin.invitation.create", { body: { school_id: req.params.id, email: req.body.email, role: req.body.role } });
  if (r.invite_url) return sendYourself(res, req, { what: "the invitation", to: r.email, url: r.invite_url });
  res.redirect(303, `${schoolBase(req)}?done=invite&to=${encodeURIComponent(r.email)}`);
}));

siteAdmin.post("/admin/schools/:id/invitations/:inv/revoke", handle(async (req, res) => {
  if (confirmFirst(req, res, { title: "Withdraw the invitation?", back: schoolBase(req), button: "Withdraw it",
    lines: ["The link in the email stops working. You can send a new invitation later."] })) return;
  await op(req, "admin.invitation.revoke", { params: { id: req.params.inv } });
  res.redirect(303, `${schoolBase(req)}?done=revoke`);
}));

// --- approved apps --------------------------------------------------------------

siteAdmin.get("/admin/apps", handle(async (req, res) => {
  const { apps } = await op(req, "admin.read.apps");
  const csrf = csrfField(req);
  const done = { saved: "Saved.", added: "App added. Schools can switch it on once it is approved." }[req.query.done] ?? "";
  page(res, { title: "Apps", body: `<h1 class="lg-h1">Approved apps</h1>
${notice(done)}
<p>Schools can switch on only approved apps. An approved app needs a purpose and the data it uses: school admins see both. Apps that keep no personal data are not on the list.</p>
${apps.map((a) => `<section class="sa-app"><h2>${esc(a.name)} <span class="lg-small">${esc(a.code)}</span></h2>
<p>${a.approved ? "<strong>Approved</strong>" : "Not approved"} · ${a.data_mode === "school_agreement" ? "keeps personal data under a school agreement" : "keeps no personal data"} · ${esc(a.status)} · switched on at ${a.schools_on} school${a.schools_on === 1 ? "" : "s"}</p>
${a.data_mode === "school_agreement" ? `<form class="kp-form" method="post" action="/admin/apps/${encodeURIComponent(a.code)}">${csrf}
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="approved" value="yes"${a.approved ? " checked" : ""}><span>Approved for schools</span></label>
<div class="kp-field"><label class="kp-label" for="purpose-${esc(a.code)}">Purpose</label><textarea class="kp-input" id="purpose-${esc(a.code)}" name="purpose" maxlength="500" rows="2">${esc(a.purpose ?? "")}</textarea></div>
<div class="kp-field"><label class="kp-label" for="data-${esc(a.code)}">Data used</label><textarea class="kp-input" id="data-${esc(a.code)}" name="data_used" maxlength="1000" rows="3">${esc(a.data_used ?? "")}</textarea></div>
<details><summary>Sign-in settings</summary>
<div class="kp-field"><label class="kp-label" for="client-${esc(a.code)}">Keycloak client id</label><input class="kp-input" id="client-${esc(a.code)}" name="keycloak_client_id" maxlength="80" value="${esc(a.keycloak_client_id ?? "")}"></div>
<div class="kp-field"><label class="kp-label" for="urls-${esc(a.code)}">Addresses UMS may send people back to after sign-up (one per line)</label><textarea class="kp-input" id="urls-${esc(a.code)}" name="return_urls" rows="2">${esc((a.return_urls ?? []).join("\n"))}</textarea></div>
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
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="approved" value="yes"><span>Approved for schools (needs purpose and data used)</span></label>
<button class="kp-btn kp-primary" type="submit">Add the app</button></form></section>` });
}));

siteAdmin.post("/admin/apps", handle(async (req, res) => {
  const b = req.body ?? {};
  try {
    await op(req, "admin.app.create", { body: { code: b.code, name: b.name, keycloak_client_id: b.keycloak_client_id, return_url: b.return_url,
      purpose: b.purpose, data_used: b.data_used, approved: b.approved === "yes" } });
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
  if (typeof req.body.keycloak_client_id === "string") body.keycloak_client_id = req.body.keycloak_client_id;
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
  const searched = Boolean(name || schoolId);
  const people = searched ? (await op(req, "admin.read.people", { query: { first_name: name, school_id: schoolId, role, limit: 200 } })).people : [];
  const schoolOf = new Map(schools.map((s) => [s.id, s.name]));
  page(res, { title: "People", body: `<h1 class="lg-h1">Find people</h1>
<p>People show as their id, first name and family initial only. Emails, usernames, PINs and full names stay in UMS.</p>
<form class="sa-filter" method="get" action="/admin/people">
<label class="kp-label" for="first_name">First name starts with</label><input class="kp-input" id="first_name" name="first_name" value="${esc(name)}" maxlength="60">
<label class="kp-label" for="school_id">School</label><select class="kp-input" id="school_id" name="school_id"><option value="">Any</option>
${schools.map((s) => `<option value="${s.id}"${s.id === schoolId ? " selected" : ""}>${esc(s.name)}</option>`).join("")}</select>
<label class="kp-label" for="role">Role</label><select class="kp-input" id="role" name="role"><option value="">Any</option>
${Object.entries(ROLE).map(([k, v]) => `<option value="${k}"${k === role ? " selected" : ""}>${v}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Find</button></form>
<form class="sa-filter" method="get" action="/admin/people"><label class="kp-label" for="id">Or a person id</label><input class="kp-input" id="id" name="id" maxlength="36">
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Open</button></form>
${!searched ? `<p class="lg-small">Pick a school, or type at least 2 letters of a first name.</p>`
  : people.length ? `<p class="lg-small">${people.length}${people.length === 200 ? "+" : ""} found.</p><div class="lg-tablewrap"><table><thead><tr><th scope="col">Person</th><th scope="col">Id</th><th scope="col">Roles</th><th scope="col">Status</th><th scope="col">Sign-in</th></tr></thead><tbody>
${people.map((p) => `<tr><td><a href="/admin/people/${p.person_id}">${esc(p.name)}</a></td><td><code>${esc(p.person_id)}</code></td>
<td>${esc(p.memberships.map((m) => `${ROLE[m.role] ?? m.role}${m.status !== "active" ? ` (${m.status})` : ""}${schoolId ? "" : `, ${schoolOf.get(m.school_id) ?? "personal"}`}`).join("; "))}${p.children ? `${p.memberships.length ? "; " : ""}Guardian of ${p.children}` : ""}</td>
<td>${esc(p.status)}${p.account_status !== "active" ? `, login ${esc(p.account_status)}` : ""}</td><td>${p.sign_in === "pin" ? "Username and PIN" : "Email"}</td></tr>`).join("")}
</tbody></table></div>` : `<p>Nobody found.</p>`}` });
}));

siteAdmin.get("/admin/people/:id", handle(async (req, res) => {
  if (!UUID.test(req.params.id)) return problem(res, { status: 404, text: "No such person.", back: "/admin/people" });
  const r = await op(req, "admin.read.person", { params: { id: req.params.id } });
  const p = r.person;
  page(res, { title: p.name, body: `<p class="lg-small"><a href="/admin/people">Find people</a></p>
<h1 class="lg-h1">${esc(p.name)}</h1>
<p><code>${esc(p.person_id)}</code> · ${esc(p.status)}${p.left_at ? ` (left ${day(p.left_at)})` : ""} · added ${day(p.created_at)}</p>
<p>Login: ${p.sign_in === "pin" ? "username and PIN" : "email"}, ${esc(p.account_status)}${p.last_login_at ? `, last sign-in ${when(p.last_login_at)}` : ", never signed in"}${p.is_platform_admin ? " · <strong>site admin</strong>" : ""}${p.groups_for_this_account > 1 ? ` · this login has ${p.groups_for_this_account} people in different groups` : ""}</p>
${r.group_roles.length ? `<p>Group roles: ${esc(r.group_roles.join(", "))}</p>` : ""}
<h2>Schools</h2>
${r.memberships.length ? `<ul>${r.memberships.map((m) => `<li>${m.school_id ? `<a href="/admin/schools/${m.school_id}">${esc(m.school)}</a>` : esc(m.school)}: ${esc(ROLE[m.role] ?? m.role)}, ${esc(m.status)}${m.year_group ? `, year ${esc(m.year_group)}` : ""}</li>`).join("")}</ul>` : "<p>None.</p>"}
<h2>Classes</h2>
${r.classes.length ? `<ul>${r.classes.map((c) => `<li>${esc(c.code ?? "")} ${esc(c.name)}: ${esc(c.role)}${c.status !== "active" ? ` (${esc(c.status)})` : ""}</li>`).join("")}</ul>` : "<p>None.</p>"}
${r.guardians.length ? `<h2>Guardians</h2><ul>${r.guardians.map((g) => `<li><a href="/admin/people/${g.person_id}">${esc(g.name)}</a>, ${esc(g.relationship ?? "guardian")}, ${esc(g.status)}</li>`).join("")}</ul>` : ""}
${r.children.length ? `<h2>Children</h2><ul>${r.children.map((g) => `<li><a href="/admin/people/${g.person_id}">${esc(g.name)}</a>, ${esc(g.status)}</li>`).join("")}</ul>` : ""}` });
}));

// --- audit log ------------------------------------------------------------------

siteAdmin.get("/admin/audit", handle(async (req, res) => {
  const action = String(req.query.action ?? "").trim().slice(0, 60);
  const outcome = ["ok", "refused", "error"].includes(req.query.outcome) ? req.query.outcome : "";
  const { entries } = await op(req, "admin.read.audit", { query: { action, outcome, limit: 100 } });
  page(res, { title: "Audit log", body: `<h1 class="lg-h1">Audit log</h1>
<p>The latest 100 changes (page views are logged too, but not listed here). Details stay in UMS.</p>
<form class="sa-filter" method="get" action="/admin/audit">
<label class="kp-label" for="action">Action starts with</label><input class="kp-input" id="action" name="action" value="${esc(action)}" maxlength="60" placeholder="admin.school">
<label class="kp-label" for="outcome">Outcome</label><select class="kp-input" id="outcome" name="outcome">
${["", "ok", "refused", "error"].map((v) => `<option value="${v}"${v === outcome ? " selected" : ""}>${v || "Any"}</option>`).join("")}</select>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Show</button></form>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">When</th><th scope="col">Action</th><th scope="col">Outcome</th><th scope="col">By (account)</th><th scope="col">How</th><th scope="col">Target</th></tr></thead><tbody>
${entries.map((e) => `<tr><td>${when(e.occurred_at)}</td><td>${esc(e.action)}</td><td>${esc(e.outcome)}</td><td><code>${esc(String(e.actor_account_id ?? "").slice(0, 8))}</code></td>
<td>${esc(e.via_app ?? "")}${e.capacity ? `, ${esc(e.capacity)}` : ""}</td><td>${esc(e.target_type ?? "")} ${e.target_type === "person" ? `<a href="/admin/people/${e.target_id}"><code>${esc(String(e.target_id).slice(0, 8))}</code></a>`
  : e.target_type === "school" ? `<a href="/admin/schools/${e.target_id}"><code>${esc(String(e.target_id).slice(0, 8))}</code></a>` : `<code>${esc(String(e.target_id ?? "").slice(0, 8))}</code>`}</td></tr>`).join("")}
</tbody></table></div>` });
}));
