// The school admin's pages for teachers, other staff and classes
// (src/schoolpeople.js; docs/design/23-staff-and-classes.md).
//
//   /school/:id?section=staff            who is on the staff, who is invited, who was archived
//   /school/:id/staff/invite             invite someone, with the classes they will teach
//   /school/:id/staff/invitations/:inv   a waiting invitation: change its classes and send it again, or withdraw it
//   /school/:id/staff/:person            one member of staff: name and classes
//   /school/:id?section=class-list       the school's classes
//   /school/:id/class-list/new           make a class
//   /school/:id/class-list/:class        one class: details, teachers, code
//
// web.js passes in its page frame and the checks every school page makes
// (signed in, school admin of this school, csrf). Classes and teachers are
// chosen from a list of ticks with a text box to filter it, never a dropdown
// (Leroy, Dec 11 2026).
import express from "express";
import { pool, tx } from "./db.js";
import { facts } from "./adminshell.js";
import { config } from "./config.js";
import { installation } from "./installation.js";
import { isSchoolOpen } from "./pilot.js";
import { joinUrl } from "./classes.js";
import { createInvitation, invitableRoles, inviteUrl, sendInvitation } from "./invitations.js";
import { roleLabels } from "./schoolroles.js";
import { archiveBlocker, archiveStaff, archivedStaff, changeClass, classLabel, classList, makeClass, oneInvitation, restoreDays, restoreStaff, setClassArchived, staffList,
  teacherChoices, updateStaff, waitingInvitations, withdrawInvitation } from "./schoolpeople.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const longDay = (d) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: installation().timeZone });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ids = (v) => [v ?? []].flat().map(String);
const login = (p) => p.email ?? p.username ?? "";
const isTeacher = (p) => p.roles.some((r) => r.role === "teacher" && r.status === "active");
const YEAR = (y) => (y === null || y === undefined ? "" : Number(y) === 0 ? "Reception" : `Year ${y}`);

/** What the pages say after a change. */
export const PEOPLE_DONE = {
  invited: "Invitation sent.", invite_withdrawn: "Invitation withdrawn. Its link no longer works.", staff_saved: "Saved.",
  staff_archived: "Archived. They may still be able to use your school in the apps for up to 15 minutes.", staff_restored: "Restored. Give them their classes again below.",
  class_made: "Class made.", class_saved: "Class saved.", class_archived: "Class archived.", class_restored: "Class restored.",
};
export const PEOPLE_DONE_SECTION = { invited: "staff", invite_withdrawn: "staff", staff_archived: "staff", class_archived: "class-list" };

const iconBtn = (body, label, spoken = label) => `<button class="kp-btn kp-secondary sa-icon-btn" type="submit" aria-label="${esc(spoken)}" title="${esc(label)}">${body}</button>`;
const iconLink = (href, body, label, spoken = label) => `<a class="kp-btn kp-secondary sa-icon-btn" href="${esc(href)}" aria-label="${esc(spoken)}" title="${esc(label)}">${body}</a>`;
/** The box that filters a table as you type. With no scripts the whole table simply shows. */
const filterBox = (id, label, placeholder) => `<div class="kp-field"><label class="kp-label" for="f_${id}">${esc(label)}</label><input class="kp-input" id="f_${id}" type="search" maxlength="100" placeholder="${esc(placeholder)}" data-filter-rows="${id}" autocomplete="off"></div>`;
const noMatch = (id, what) => `<p class="lg-small" data-filter-none="${id}" hidden>No ${what} match.</p>`;

/** Why nobody can be invited and no class made just now, or "". */
function closedNote(school, { invites = false } = {}) {
  if (!isSchoolOpen(school)) return `<p class="kp-alert kp-alert-warning">mr-salih.org is still checking your school. You can invite staff and make classes once it is verified.</p>`;
  if (invites && !installation().school) return `<p class="kp-alert kp-alert-warning">Invitations are switched off on mr-salih.org for now.</p>`;
  return "";
}

/** Ticks for classes, with a text filter. */
function classTicks(classes, ticked) {
  if (!classes.length) return `<p>Your school has no classes yet. You can add them to this person later.</p>`;
  const on = new Set(ticked);
  return `${filterBox("pick-classes", "Find a class", "e.g. DT or 26-10")}
<div class="lg-tablewrap sp-pick"><table><thead><tr><th scope="col">Class</th><th scope="col">Subject</th><th scope="col">Year</th></tr></thead><tbody id="pick-classes">
${classes.map((c) => `<tr data-label="${esc([c.code, c.name, c.subject, YEAR(c.year_group)].filter(Boolean).join(" "))}"><td><label class="kp-check"><input class="kp-checkbox" type="checkbox" name="class" value="${c.id}"${on.has(c.id) ? " checked" : ""}><span>${esc(classLabel(c))}</span></label></td><td>${esc(c.subject)}</td><td>${esc(YEAR(c.year_group))}</td></tr>`).join("")}
</tbody></table></div>${noMatch("pick-classes", "classes")}`;
}

/** Ticks for a class's teachers, with a text filter. */
function teacherTicks(people, ticked) {
  if (!people.length) return `<p>Your school has no teachers yet. Invite one, and choose this class for them.</p>`;
  const on = new Set(ticked);
  return `${filterBox("pick-teachers", "Find a teacher", "Name or email")}
<div class="lg-tablewrap sp-pick"><table><thead><tr><th scope="col">Teacher</th><th scope="col">Email</th></tr></thead><tbody id="pick-teachers">
${people.map((p) => `<tr data-label="${esc(`${p.name} ${login(p)}`)}"><td><label class="kp-check"><input class="kp-checkbox" type="checkbox" name="teacher" value="${p.person_id}"${on.has(p.person_id) ? " checked" : ""}><span>${esc(p.name)}</span></label></td><td>${esc(login(p))}</td></tr>`).join("")}
</tbody></table></div>${noMatch("pick-teachers", "teachers")}`;
}

// --- the two sections of /school/:id -------------------------------------------------

export async function staffSection(school, csrf, ICON) {
  const [staff, waiting, gone] = [await staffList(pool, school.id), await waitingInvitations(pool, school.id), await archivedStaff(pool, school.id)];
  const base = `/school/${school.id}/staff`;
  const closed = closedNote(school, { invites: true });
  const names = (list) => esc(list.map(classLabel).join(", ")) || "None";
  return `<h2>Teachers and staff</h2>
<p>Only school admins can invite staff. An invitation goes by email, and you choose the classes a teacher will have when you send it.</p>
${closed || `<p><a class="kp-btn kp-primary lg-inline-btn" href="${base}/invite">Invite someone</a></p>`}
${filterBox("staff-rows", "Find someone", "Name, email, role or class")}
<div class="lg-tablewrap sp-acts"><table><thead><tr><th scope="col">Name</th><th scope="col">Email</th><th scope="col">Roles</th><th scope="col">Classes</th><th scope="col"><span class="sa-sr">Change or archive</span></th></tr></thead><tbody id="staff-rows">
${staff.map((p) => { const roles = p.roles.map((r) => `${r.label}${r.status === "suspended" ? " (paused)" : ""}`).join(", ");
    return `<tr data-label="${esc(`${p.name} ${login(p)} ${roles} ${p.classes.map(classLabel).join(" ")}`)}"><td><a href="${base}/${p.person_id}">${esc(p.name)}</a></td><td>${esc(login(p))}</td><td>${esc(roles)}</td><td>${isTeacher(p) || p.classes.length ? names(p.classes) : ""}</td>
<td><span class="sa-actions">${iconLink(`${base}/${p.person_id}`, ICON.edit, "Edit", `Edit ${p.name}`)}<form method="post" action="${base}/${p.person_id}/archive">${csrf}${iconBtn(ICON.archive, "Archive", `Archive ${p.name}`)}</form></span></td></tr>`; }).join("")}
</tbody></table></div>${noMatch("staff-rows", "staff")}
<h2>Invited, not joined yet</h2>
${waiting.length ? `<div class="lg-tablewrap sp-acts"><table><thead><tr><th scope="col">Email</th><th scope="col">Role</th><th scope="col">Classes</th><th scope="col">Status</th><th scope="col"><span class="sa-sr">Change or withdraw</span></th></tr></thead><tbody>
${waiting.map((i) => `<tr><td>${esc(i.email)}</td><td>${esc(i.label)}</td><td>${i.role === "teacher" ? names(i.classes) : ""}</td><td>${i.expired ? `Ran out on ${esc(longDay(i.expires_at))}` : `${i.sent_at ? "Emailed" : "Not emailed"}, works until ${esc(longDay(i.expires_at))}`}</td>
<td><span class="sa-actions">${iconLink(`${base}/invitations/${i.id}`, ICON.edit, "Change or send again", `Change or send again the invitation to ${i.email}`)}<form method="post" action="${base}/invitations/${i.id}/withdraw">${csrf}${iconBtn(ICON.cross, "Withdraw", `Withdraw the invitation to ${i.email}`)}</form></span></td></tr>`).join("")}
</tbody></table></div>` : `<p>Nobody is waiting.</p>`}
${gone.length ? `<h2>Archived</h2>
<p>You can restore someone for ${restoreDays()} days. They get their roles back, but not their classes.</p>
<div class="lg-tablewrap sp-acts"><table><thead><tr><th scope="col">Name</th><th scope="col">Email</th><th scope="col">Roles they had</th><th scope="col">Archived</th><th scope="col">Deleted on</th><th scope="col"><span class="sa-sr">Restore</span></th></tr></thead><tbody>
${gone.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(login(p))}</td><td>${esc(p.roles.map((r) => r.label).join(", "))}</td><td>${esc(longDay(p.left_at))}</td><td>${p.delete_on ? esc(longDay(p.delete_on)) : "Not deleted: at another school in your group"}</td>
<td><form method="post" action="${base}/${p.person_id}/restore">${csrf}${iconBtn(ICON.unarchive, "Restore", `Restore ${p.name}`)}</form></td></tr>`).join("")}
</tbody></table></div>` : ""}`;
}

export async function classListSection(school, csrf, ICON) {
  const all = await classList(pool, school.id);
  const live = all.filter((c) => c.status === "active"), gone = all.filter((c) => c.status !== "active");
  const base = `/school/${school.id}/class-list`;
  const row = (c, action, icon, word) => `<tr data-label="${esc([c.code, c.name, c.subject, YEAR(c.year_group), ...c.teachers.map((t) => t.name)].filter(Boolean).join(" "))}"><td><a href="${base}/${c.id}">${esc(classLabel(c))}</a></td><td>${esc(c.subject)}</td><td>${esc(YEAR(c.year_group))}</td><td>${esc(c.teachers.map((t) => t.name).join(", ")) || "None"}</td>
<td>${c.pupils}${c.waiting ? `, <a href="/account/join-requests">${c.waiting} waiting</a>` : ""}</td>${c.status === "active" ? "" : `<td>${c.archived_at ? esc(longDay(c.archived_at)) : ""}</td>`}
<td><span class="sa-actions">${c.status === "active" ? iconLink(`${base}/${c.id}`, ICON.edit, "Edit", `Edit ${classLabel(c)}`) : ""}<form method="post" action="${base}/${c.id}/${action}">${csrf}${iconBtn(icon, word, `${word} ${classLabel(c)}`)}</form></span></td></tr>`;
  const head = (extra = "") => `<thead><tr><th scope="col">Class</th><th scope="col">Subject</th><th scope="col">Year</th><th scope="col">Teachers</th><th scope="col">Pupils</th>${extra}<th scope="col"><span class="sa-sr">Change</span></th></tr></thead>`;
  return `<h2>Classes</h2>
<p>Only school admins can make classes. Pupils join a class with its link or code, and a teacher of the class or a school admin lets each one in.</p>
${closedNote(school) || `<p><a class="kp-btn kp-primary lg-inline-btn" href="${base}/new">Make a class</a></p>`}
${live.length ? `${filterBox("class-rows", "Find a class", "Class, subject, year or teacher")}
<div class="lg-tablewrap sp-acts"><table>${head()}<tbody id="class-rows">${live.map((c) => row(c, "archive", ICON.archive, "Archive")).join("")}</tbody></table></div>${noMatch("class-rows", "classes")}` : `<p>Your school has no classes yet.</p>`}
${gone.length ? `<h2>Archived classes</h2>
<p>Apps don't show an archived class and nobody can join it. Its people and their work are kept, and come back if you restore it.</p>
<div class="lg-tablewrap sp-acts"><table>${head(`<th scope="col">Archived</th>`)}<tbody>${gone.map((c) => row(c, "restore", ICON.unarchive, "Restore")).join("")}</tbody></table></div>` : ""}`;
}

// --- the pages behind them ------------------------------------------------------------

export function schoolPeoplePages({ signedIn, page, message, ICON, schoolPageAccess, askFirst, sectionMenu }) {
  const r = express.Router({ mergeParams: true });
  const csrfField = (req) => `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">`;
  const home = (school, section, done) => `/school/${school.id}?section=${section}${done ? `&done=${done}` : ""}`;
  const word = { staff: "Teachers and staff", "class-list": "Classes" };

  /** A page inside one of the two sections, with the school's menu beside it. */
  const show = async (req, res, school, section, { title, body, status = 200, error = "" }) => page(res, { title, status,
    sub: await sectionMenu(school, section), subLabel: `${school.name}: sections`,
    body: `<article class="lg-doc"><p class="lg-small"><a href="${home(school, section)}">${esc(school.name)}: ${word[section].toLowerCase()}</a></p>
<h1 class="lg-h1">${esc(title)}</h1>
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}${PEOPLE_DONE[req.query.done] ? `<p class="kp-alert kp-alert-success" role="status">${esc(PEOPLE_DONE[req.query.done])}</p>` : ""}
${body}</article>` });

  /**
   * One route: the caller is a school admin here, and a refusal (4xx) is said
   * in plain words. `onError(error)` can show the form again as it was typed.
   */
  const route = (section, run) => async (req, res) => {
    const acc = await schoolPageAccess(req, res);
    if (!acc) return;
    const x = { school: acc.school, actor: { accountId: req.web.account.id, personId: acc.ctx.sub, capacity: acc.capacity, via: "ums" }, onError: null };
    try {
      await run(req, res, x);
    } catch (e) {
      if (!e.status || e.status >= 500) throw e;
      if (x.onError) return x.onError(e);
      message(res, { status: e.status, title: "Not done", text: e.message, link: { href: home(acc.school, section), label: "Back" } });
    }
  };
  const activeClassList = async (school) => (await classList(pool, school.id)).filter((c) => c.status === "active");

  // --- invitations

  async function inviteForm(req, res, { school }, { email = "", role = "teacher", ticked = [], error = "", status = 200 } = {}) {
    const roles = await invitableRoles(pool, school.id), names = await roleLabels(pool, school.id);
    const chosen = roles.includes(role) ? role : roles[0];
    const closed = closedNote(school, { invites: true });
    await show(req, res, school, "staff", { title: "Invite someone", error, status, body: closed || `
<p>We email a link that works for ${config.signup.inviteDays} days. Use the same form for someone already on your staff who needs a new role or more classes: they keep what they have.</p>
<form class="kp-form" method="post" action="/school/${school.id}/staff/invite">${csrfField(req)}
<div class="kp-field"><label class="kp-label" for="i_email">Work email address</label><input class="kp-input" id="i_email" name="email" type="email" required maxlength="254" value="${esc(email)}" autocomplete="off"${school.email_domain ? ` placeholder="name@${esc(school.email_domain)}"` : ""}></div>
<fieldset class="kp-field"><legend class="kp-label">Role</legend>
${roles.map((k) => `<label class="kp-check"><input type="radio" name="role" value="${esc(k)}"${k === chosen ? " checked" : ""}><span>${esc(names[k])}</span></label>`).join("")}</fieldset>
<fieldset class="kp-field"><legend class="kp-label">Classes they will teach (teachers only)</legend>
<p class="lg-small">The email lists them. You can change them later.</p>
${classTicks(await activeClassList(school), ticked)}</fieldset>
<button class="kp-btn kp-primary" type="submit">Send the invitation</button></form>` });
  }

  /** Makes the invitation and emails it. With no email settings, shows the link to pass on instead. */
  async function sendInvite(req, res, { school, actor }, { email, role, classIds }) {
    const { made, emailed } = await tx(async (db) => {
      const m = await createInvitation(db, { schoolId: school.id, email, role, classIds, invitedBy: actor.personId,
        actor: { acct: actor.accountId, capacity: actor.capacity, via: "ums" } });
      return { made: m, emailed: await sendInvitation(db, m) };
    });
    if (emailed) return res.redirect(303, home(school, "staff", "invited"));
    const url = inviteUrl(made.token);
    await show(req, res, school, "staff", { title: "Send this link yourself", body: `<p>We couldn't email ${esc(made.invitation.email)}. Send them this link. It works once, and it is shown only now.</p>
<p><code class="sp-link">${esc(url)}</code></p>` });
  }

  r.get("/staff/invite", signedIn, route("staff", (req, res, x) => inviteForm(req, res, x)));
  r.post("/staff/invite", signedIn, route("staff", async (req, res, x) => {
    const typed = { email: String(req.body?.email ?? "").trim(), role: String(req.body?.role ?? "teacher"), ticked: ids(req.body?.class) };
    x.onError = (e) => inviteForm(req, res, x, { ...typed, error: e.message, status: e.status });
    await sendInvite(req, res, x, { email: typed.email, role: typed.role, classIds: typed.ticked });
  }));

  r.get("/staff/invitations/:inv", signedIn, route("staff", async (req, res, { school }) => {
    const i = await oneInvitation(pool, school.id, req.params.inv);
    await show(req, res, school, "staff", { title: `Invitation to ${i.email}`, body: `
${facts([["Role", esc(i.label)], ["Link", i.expired ? `Ran out on ${esc(longDay(i.expires_at))}` : `Works until ${esc(longDay(i.expires_at))}`]])}
<form class="kp-form" method="post" action="/school/${school.id}/staff/invitations/${i.id}">${csrfField(req)}
${i.role === "teacher" ? `<fieldset class="kp-field"><legend class="kp-label">Classes they will teach</legend>${classTicks(await activeClassList(school), i.classes.map((c) => c.id))}</fieldset>` : ""}
<p class="lg-small">Sending it again makes a new link. The old one stops working.</p>
<button class="kp-btn kp-primary" type="submit">${i.role === "teacher" ? "Save and send again" : "Send again"}</button></form>
<form method="post" action="/school/${school.id}/staff/invitations/${i.id}/withdraw">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Withdraw the invitation</button></form>` });
  }));
  r.post("/staff/invitations/:inv", signedIn, route("staff", async (req, res, x) => {
    const i = await oneInvitation(pool, x.school.id, req.params.inv);
    await sendInvite(req, res, x, { email: i.email, role: i.role, classIds: i.role === "teacher" ? ids(req.body?.class) : [] });
  }));
  r.post("/staff/invitations/:inv/withdraw", signedIn, route("staff", async (req, res, { school, actor }) => {
    const i = await oneInvitation(pool, school.id, req.params.inv);
    if (req.body?.confirm !== "yes") return askFirst(req, res, { title: "Withdraw the invitation?", lines: [`The link we sent to ${i.email} stops working. You can invite them again later.`],
      action: `/school/${school.id}/staff/invitations/${i.id}/withdraw`, button: "Withdraw it", back: home(school, "staff") });
    await tx((db) => withdrawInvitation(db, { schoolId: school.id, id: i.id, actor }));
    res.redirect(303, home(school, "staff", "invite_withdrawn"));
  }));

  // --- one member of staff

  const findStaff = async (school, id) => {
    const p = /^[0-9a-f-]{36}$/i.test(id) ? (await staffList(pool, school.id).then((l) => l.find((x) => x.person_id === id.toLowerCase()))) : null;
    if (!p) throw Object.assign(new Error("No such member of staff at this school"), { status: 404 });
    return p;
  };

  async function staffPage(req, res, { school, actor }, { typed = null, error = "", status = 200 } = {}) {
    const p = await findStaff(school, req.params.person);
    const v = typed ?? { given: p.given_name, family: p.family_name, ticked: p.classes.map((c) => c.id) };
    const teaches = isTeacher(p) || p.classes.length > 0;
    const blocker = await archiveBlocker(pool, { schoolId: school.id, personId: p.person_id, actor });
    await show(req, res, school, "staff", { title: p.name, error, status, body: `
${facts([["Email", esc(login(p))], ["Roles", esc(p.roles.map((x) => x.label).join(", "))]])}
<form class="kp-form" method="post" action="/school/${school.id}/staff/${p.person_id}">${csrfField(req)}
<div class="kp-field"><label class="kp-label" for="s_given">First name</label><input class="kp-input" id="s_given" name="given_name" required maxlength="80" value="${esc(v.given)}"></div>
<div class="kp-field"><label class="kp-label" for="s_family">Family name</label><input class="kp-input" id="s_family" name="family_name" required maxlength="80" value="${esc(v.family)}"></div>
${teaches ? `<fieldset class="kp-field"><legend class="kp-label">Classes they teach</legend><input type="hidden" name="classes_shown" value="yes">${classTicks(await activeClassList(school), v.ticked)}</fieldset>` : ""}
<button class="kp-btn kp-primary" type="submit">Save</button></form>
<p class="lg-small">Their email address is their sign-in, so it can't be changed here. To give them another role, <a href="/school/${school.id}/staff/invite">send them an invitation</a>.</p>
<h2>Archive</h2>
${blocker ? `<p>${esc(blocker)}</p>` : `<p>For someone who has left. They lose your school in every app, which can take up to 15 minutes, and are deleted ${restoreDays()} days later. Until then you can restore them.</p>
<form method="post" action="/school/${school.id}/staff/${p.person_id}/archive">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Archive ${esc(p.name)}</button></form>`}` });
  }
  r.get("/staff/:person", signedIn, route("staff", (req, res, x) => staffPage(req, res, x)));
  r.post("/staff/:person", signedIn, route("staff", async (req, res, x) => {
    const typed = { given: req.body?.given_name, family: req.body?.family_name, ticked: ids(req.body?.class) };
    await findStaff(x.school, req.params.person);
    x.onError = (e) => staffPage(req, res, x, { typed, error: e.message, status: e.status });
    const s = await tx((db) => updateStaff(db, { schoolId: x.school.id, personId: req.params.person, given: typed.given, family: typed.family,
      classIds: req.body?.classes_shown === "yes" ? typed.ticked : null, actor: x.actor }));
    res.redirect(303, `/school/${x.school.id}/staff/${s.person_id}?done=staff_saved`);
  }));
  r.post("/staff/:person/archive", signedIn, route("staff", async (req, res, { school, actor }) => {
    const p = await findStaff(school, req.params.person);
    const blocker = await archiveBlocker(pool, { schoolId: school.id, personId: p.person_id, actor });
    if (blocker) throw Object.assign(new Error(blocker), { status: 409 });
    if (req.body?.confirm !== "yes") return askFirst(req, res, { title: `Archive ${p.name}?`, action: `/school/${school.id}/staff/${p.person_id}/archive`, button: "Archive them", back: home(school, "staff"),
      lines: [`${p.name} loses ${p.roles.length === 1 ? "their role" : "all their roles"} at ${school.name}${p.classes.length ? ` and ${plural(p.classes.length, "class", "classes")} (${p.classes.map(classLabel).join(", ")})` : ""}. They may still be able to use your school in the apps for up to 15 minutes.`,
        ...(p.classes.length ? ["The classes stay, with their pupils. Check each one still has a teacher."] : []),
        `You can restore them for ${restoreDays()} days. After that they are deleted.`] });
    await tx((db) => archiveStaff(db, { schoolId: school.id, personId: p.person_id, actor }));
    res.redirect(303, home(school, "staff", "staff_archived"));
  }));
  r.post("/staff/:person/restore", signedIn, route("staff", async (req, res, { school, actor }) => {
    const p = await tx((db) => restoreStaff(db, { schoolId: school.id, personId: req.params.person, actor }));
    res.redirect(303, `/school/${school.id}/staff/${p.person_id}?done=staff_restored`);
  }));

  // --- classes

  const classValues = (b) => ({ name: b?.name, code: b?.code, subject: b?.subject, year_group: b?.year_group, academic_year: b?.academic_year, join_policy: b?.join_policy });

  const classFields = (v, teachers, ticked) => `<div class="kp-field"><label class="kp-label" for="c_name">Name</label><input class="kp-input" id="c_name" name="name" required maxlength="120" value="${esc(v.name)}" placeholder="Year 6 Maths"></div>
<div class="kp-field"><label class="kp-label" for="c_code">Short code (optional)</label><input class="kp-input" id="c_code" name="code" maxlength="40" value="${esc(v.code)}" placeholder="26-6H"></div>
<div class="kp-field"><label class="kp-label" for="c_subject">Subject (optional)</label><input class="kp-input" id="c_subject" name="subject" maxlength="80" value="${esc(v.subject)}"></div>
<div class="kp-field"><label class="kp-label" for="c_year">Year group (optional, 0 for Reception)</label><input class="kp-input" id="c_year" name="year_group" type="number" min="0" max="14" value="${esc(v.year_group)}"></div>
<div class="kp-field"><label class="kp-label" for="c_ay">School year it starts in (optional)</label><input class="kp-input" id="c_ay" name="academic_year" type="number" min="2000" max="2100" value="${esc(v.academic_year)}" placeholder="2026"></div>
<fieldset class="kp-field"><legend class="kp-label">New pupils</legend>
<label class="kp-check"><input type="radio" name="join_policy" value="approval"${v.join_policy === "closed" ? "" : " checked"}><span>Can ask to join with the class link or code</span></label>
<label class="kp-check"><input type="radio" name="join_policy" value="closed"${v.join_policy === "closed" ? " checked" : ""}><span>Can't join</span></label></fieldset>
<fieldset class="kp-field"><legend class="kp-label">Teachers</legend>${teacherTicks(teachers, ticked)}</fieldset>`;

  async function newClassPage(req, res, { school }, { v = {}, ticked = [], error = "", status = 200 } = {}) {
    await show(req, res, school, "class-list", { title: "Make a class", error, status, body: closedNote(school) || `
<form class="kp-form" method="post" action="/school/${school.id}/class-list/new">${csrfField(req)}
${classFields(v, await teacherChoices(pool, school.id), ticked)}
<button class="kp-btn kp-primary" type="submit">Make the class</button></form>` });
  }
  r.get("/class-list/new", signedIn, route("class-list", (req, res, x) => newClassPage(req, res, x)));
  r.post("/class-list/new", signedIn, route("class-list", async (req, res, x) => {
    const v = classValues(req.body), ticked = ids(req.body?.teacher);
    x.onError = (e) => newClassPage(req, res, x, { v, ticked, error: e.message, status: e.status });
    const c = await tx((db) => makeClass(db, { schoolId: x.school.id, values: v, teacherIds: ticked, actor: x.actor }));
    res.redirect(303, `/school/${x.school.id}/class-list/${c.id}?done=class_made`);
  }));

  const findClass = async (school, id) => {
    const c = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? (await classList(pool, school.id, id))[0] : null;
    if (!c) throw Object.assign(new Error("No such class at this school"), { status: 404 });
    return c;
  };

  async function classPage(req, res, { school }, { v = null, ticked = null, error = "", status = 200 } = {}) {
    const c = await findClass(school, req.params.class);
    const here = `/school/${school.id}/class-list/${c.id}`;
    const live = c.status === "active";
    // Someone who teaches the class but no longer has the teacher role still shows, so the school can take them out.
    const can = await teacherChoices(pool, school.id);
    const people = [...can, ...c.teachers.filter((t) => !can.some((p) => p.person_id === t.person_id))];
    const url = c.join_code ? joinUrl(c.join_code) : null;
    await show(req, res, school, "class-list", { title: classLabel(c), error, status, body: `
${facts([["Status", live ? "In use" : `Archived${c.archived_at ? ` on ${esc(longDay(c.archived_at))}` : ""}`], ["Pupils", `${c.pupils}${c.waiting ? `, <a href="/account/join-requests">${c.waiting} waiting to join</a>` : ""}`],
      live && url && c.join_policy !== "closed" && ["Class link for pupils", `<a class="sp-link" href="${esc(url)}">${esc(url)}</a> <button class="kp-btn kp-secondary sa-icon-btn" type="button" data-copy="${esc(url)}" data-copied-icon="${esc(ICON.check)}" aria-label="Copy the class link" title="Copy the class link" hidden>${ICON.copy}</button>`],
      live && url && c.join_policy !== "closed" && ["Class code", `<code>${esc(c.join_code)}</code>`]])}
${live ? `<form class="kp-form" method="post" action="${here}">${csrfField(req)}
${classFields(v ?? c, people, ticked ?? c.teachers.map((t) => t.person_id))}
<button class="kp-btn kp-primary" type="submit">Save</button></form>
<h2>Archive the class</h2>
<p>For a class that has finished. Apps stop showing it and nobody can join it. Its people and their work are kept, and you can restore it.</p>
<form method="post" action="${here}/archive">${csrfField(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Archive the class</button></form>`
    : `<p>Restore the class to change it.</p><form method="post" action="${here}/restore">${csrfField(req)}<button class="kp-btn kp-primary lg-inline-btn" type="submit">Restore the class</button></form>`}` });
  }
  r.get("/class-list/:class", signedIn, route("class-list", (req, res, x) => classPage(req, res, x)));
  r.post("/class-list/:class", signedIn, route("class-list", async (req, res, x) => {
    const c = await findClass(x.school, req.params.class);
    const v = classValues(req.body), ticked = ids(req.body?.teacher);
    x.onError = (e) => classPage(req, res, x, { v, ticked, error: e.message, status: e.status });
    await tx((db) => changeClass(db, { schoolId: x.school.id, classId: c.id, values: v, teacherIds: ticked, actor: x.actor }));
    res.redirect(303, `/school/${x.school.id}/class-list/${c.id}?done=class_saved`);
  }));
  r.post("/class-list/:class/archive", signedIn, route("class-list", async (req, res, { school, actor }) => {
    const c = await findClass(school, req.params.class);
    if (req.body?.confirm !== "yes") return askFirst(req, res, { title: `Archive ${classLabel(c)}?`, action: `/school/${school.id}/class-list/${c.id}/archive`, button: "Archive it", back: home(school, "class-list"),
      lines: [`Apps stop showing ${classLabel(c)} and nobody can join it. Its ${plural(c.pupils, "pupil")} and ${plural(c.teachers.length, "teacher")} keep their accounts, and the work is kept.`, "You can restore it later."] });
    await tx((db) => setClassArchived(db, { schoolId: school.id, classId: c.id, archived: true, actor }));
    res.redirect(303, home(school, "class-list", "class_archived"));
  }));
  r.post("/class-list/:class/restore", signedIn, route("class-list", async (req, res, { school, actor }) => {
    const c = await tx((db) => setClassArchived(db, { schoolId: school.id, classId: req.params.class, archived: false, actor }));
    res.redirect(303, `/school/${school.id}/class-list/${c.id}?done=class_restored`);
  }));
  return r;
}
