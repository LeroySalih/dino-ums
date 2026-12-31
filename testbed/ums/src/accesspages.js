// The school admin's screens for the pupil data rules (Leroy, Dec 22 2026):
// rules for each role, field groups, additional fields and year leaders.
// Sections of /school/<id>, shown by src/web.js, which also has the routes.
import { ACTIONS, ADDITIONAL, REACHES, fieldReach } from "./access.js";
import { FIELD_KINDS } from "./pupilfields.js";
import { YEARS, yearLabel } from "./yearleaders.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const ACTION_WORD = { create: "add", read: "see", update: "change", delete: "clear" };
export const REACH_TEXT = { own_classes: "pupils in their own classes", year_group: "pupils in the years they lead", school: "every pupil at the school",
  self: "their own record", children: "their own children" };
const iconBtn = (icon, label, cls = "kp-secondary") => `<button class="kp-btn ${cls} sa-icon-btn" type="submit" aria-label="${esc(label)}" title="${esc(label)}">${icon}</button>`;
const ticks = (name, items) => `<span class="ac-ticks">${items.map((x) => `<label class="kp-check"><input type="checkbox" name="${name}" value="${esc(x.value)}"${x.on ? " checked" : ""}><span>${esc(x.label)}</span></label>`).join("")}</span>`;
const options = (items, chosen) => items.map(([v, l]) => `<option value="${esc(v)}"${v === chosen ? " selected" : ""}>${esc(l)}</option>`).join("");
const offNote = (mode) => (mode === "on" ? "" : `<p class="kp-alert kp-alert-warning" role="status">The rules are ${mode === "shadow" ? "being tried out" : "off"} at the moment, so apps don't follow these yet. Switch them on under Pupil data.</p>`);

/** Groups that hold fields: all but the one that stands for the additional fields. */
const realGroups = (a) => a.field_groups.filter((g) => g.key !== ADDITIONAL);

export function rulesSection(school, a, roles, csrf) {
  const label = new Map(a.fields.map((f) => [f.key, f.label]));
  const groups = new Map(realGroups(a).map((g) => [g.key, g]));
  const fieldsOf = (k) => (groups.get(k)?.fields ?? []).map((f) => label.get(f) ?? f).join(", ") || "no fields yet";
  return `<h2 id="pupil-rules">Rules for each role</h2>
${offNote(a.mode)}
<p>What each role may do with pupils' details, and for which pupils. Someone with two roles gets both. What no rule allows stays hidden. Untick everything in a line to remove it.</p>
<p class="lg-small">Two ticks do more than the word says. <strong>Add</strong> on the first name lets that role add new pupils to a class. <strong>Change</strong> on the username lets them reset a pupil's password or PIN.</p>
${roles.filter((r) => r.staff && !r.archived).map((r) => {
  const mine = a.rules.filter((x) => x.role === r.role);
  return `<h3>${esc(r.label)}</h3>
${mine.length ? `<form method="post" action="/school/${school.id}/access/rules/${esc(r.role)}" data-rules="${esc(r.role)}">${csrf}
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Which pupils</th><th scope="col">Details</th><th scope="col">Can</th></tr></thead><tbody>
${mine.map((x) => { const k = `${x.reach}|${x.field_group}`; return `<tr><td>${esc(REACH_TEXT[x.reach])}</td><td>${esc(groups.get(x.field_group)?.label ?? x.field_group)}<br><span class="lg-small">${esc(fieldsOf(x.field_group))}</span></td>
<td><input type="hidden" name="row" value="${esc(k)}">${ticks("act", ACTIONS.map((act) => ({ value: `${k}|${act}`, label: ACTION_WORD[act], on: x.actions.includes(act) })))}</td></tr>`; }).join("")}
</tbody></table></div>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save for ${esc(r.label)}</button></form>` : `<p>No rules, so this role sees no pupils' details.</p>`}`;
}).join("")}
<h3>Add a rule</h3>
<form class="kp-form" method="post" action="/school/${school.id}/access/rules">${csrf}
<div class="kp-field"><label class="kp-label" for="nr_role">Role</label><select class="kp-input" id="nr_role" name="role" required>${options(roles.filter((r) => r.staff && !r.archived).map((r) => [r.role, r.label]))}</select></div>
<div class="kp-field"><label class="kp-label" for="nr_reach">Which pupils</label><select class="kp-input" id="nr_reach" name="reach" required>${options(REACHES.map((x) => [x, x === "year_group" ? `${REACH_TEXT[x]} (year leaders only)` : REACH_TEXT[x]]))}</select></div>
<div class="kp-field"><label class="kp-label" for="nr_group">Details</label><select class="kp-input" id="nr_group" name="group" required>${options([...groups.values()].map((g) => [g.key, `${g.label}: ${fieldsOf(g.key)}`]))}</select></div>
<fieldset class="kp-field"><legend class="kp-label">Can</legend>${ticks("act", ACTIONS.map((x) => ({ value: x, label: ACTION_WORD[x], on: x === "read" })))}</fieldset>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Add the rule</button></form>`;
}

export function groupsSection(school, a, csrf, ICON) {
  return `<h2 id="pupil-groups">Field groups</h2>
<p>Rules and app approvals work on groups of details. Choose which details are in each group. A detail in no group is hidden from everyone.</p>
<p class="lg-small">Moving a detail into a group opens it to every role and app that may already see that group. Check the rules first.</p>
${realGroups(a).map((g) => `<h3>${esc(g.label)}</h3>
<form class="kp-form" method="post" action="/school/${school.id}/access/groups/${esc(g.key)}" data-group="${esc(g.key)}">${csrf}
<div class="kp-field"><label class="kp-label" for="g_${esc(g.key)}">Name</label><input class="kp-input" id="g_${esc(g.key)}" name="label" value="${esc(g.label)}" required maxlength="60"></div>
<fieldset class="kp-field"><legend class="kp-label">Details in ${esc(g.label)}</legend>${ticks("field", a.fields.filter((f) => g.key !== "sensitive" || f.encrypted || g.fields.includes(f.key)).map((f) => ({ value: f.key, label: f.label, on: g.fields.includes(f.key) })))}
${g.key === "sensitive" ? `<p class="lg-small">Only details UMS encrypts can be sensitive.</p>` : ""}</fieldset>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save ${esc(g.label)}</button></form>
${g.standard ? "" : `<form method="post" action="/school/${school.id}/access/groups/${esc(g.key)}/remove">${csrf}${iconBtn(ICON.trash, `Remove the ${g.label} group`)}</form>`}`).join("")}
<h3>Add a group</h3>
<form class="sa-filter" method="post" action="/school/${school.id}/access/groups">${csrf}
<label class="kp-label" for="g_new">Name</label><input class="kp-input" id="g_new" name="label" required maxlength="60" placeholder="Names only">
${iconBtn(ICON.plus, "Add the group", "kp-primary")}</form>`;
}

const ACCESS = [["none", "None"], ["read", "See"], ["write", "See, change"]];
/** One cell of the matrix: what one role may do with one field. */
const cell = (name, r, given, fieldLabel) => {
  const g = given.find((x) => x.role === r.role);
  return `<select class="kp-input" name="${esc(name)}" aria-label="${esc(`${fieldLabel}: ${r.label}`)}">${options(ACCESS.filter(([v]) => v !== "write" || !r.read_only), g ? (g.write ? "write" : "read") : "none")}</select>`;
};

const detailInputs = (id, f, subjects) => `<div class="kp-field"><label class="kp-label" for="${id}_label">Name</label><input class="kp-input" id="${id}_label" name="label" value="${esc(f.label ?? "")}" required maxlength="60" placeholder="House points"></div>
<div class="kp-field"><label class="kp-label" for="${id}_purpose">Why the school needs it</label><input class="kp-input" id="${id}_purpose" name="purpose" value="${esc(f.purpose ?? "")}" required maxlength="200" placeholder="To run the house competition"></div>
<div class="kp-field"><label class="kp-label" for="${id}_subject">Subject</label><select class="kp-input" id="${id}_subject" name="subject">${options([["", "Not for one subject"], ...[...new Set([...(f.subject ? [f.subject] : []), ...subjects])].map((x) => [x, x])], f.subject ?? "")}</select>
<p class="lg-small">With a subject, a teacher reaches the field only for pupils in their classes for that subject.</p></div>`;

export function fieldsSection(school, a, { fields, roles, subjects }, csrf, ICON) {
  const base = `/school/${school.id}/access/fields`;
  const about = (f) => [FIELD_KINDS[f.kind], f.subject, f.secure && "secure"].filter(Boolean).join(", ");
  return `<h2 id="pupil-fields">Additional fields</h2>
${offNote(a.mode)}
<p>Details ${esc(school.name)} wants to keep about its pupils as well as the standard ones, such as house points or a target grade. Only school admins can add them. Every value is encrypted.</p>
<p>Keep to what the school really needs. Don't use a field for health, religion, ethnic background, learning support or safeguarding notes.</p>
<p>Points and detentions are for each pupil alone. Apps must not turn them into a ranking or leaderboard unless the school has switched those on under Privacy and parents.</p>
${fields.length ? `<h3>Who can see and change each field</h3>
<p class="lg-small">${roles.map((r) => `${esc(r.label)}: ${esc(REACH_TEXT[fieldReach(r.role)])}`).join(". ")}. Pupils and parents can only see. When you open a field to parents, UMS tells the pupils whose parents are linked.</p>
<form method="post" action="${base}/matrix" data-matrix>${csrf}
<div class="lg-tablewrap ac-matrix"><table><thead><tr><th scope="col">Field</th>${roles.map((r) => `<th scope="col">${esc(r.label)}</th>`).join("")}</tr></thead><tbody>
${fields.map((f) => `<tr><th scope="row">${esc(f.label)}<br><span class="lg-small">${esc(about(f))}</span></th>${roles.map((r) => `<td>${cell(`${f.key}:${r.role}`, r, f.roles, f.label)}</td>`).join("")}</tr>`).join("")}
</tbody></table></div>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save who can see and change</button></form>
<h3>Change or remove a field</h3>
${fields.map((f) => `<details data-additional="${esc(f.key)}"><summary>${esc(f.label)}</summary>
<form class="kp-form" method="post" action="${base}/${esc(f.key)}">${csrf}${detailInputs(f.key, f, subjects)}
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Save ${esc(f.label)}</button></form>
<form method="post" action="${base}/${esc(f.key)}/remove">${csrf}${iconBtn(ICON.trash, `Remove ${f.label}`)}</form></details>`).join("")}` : "<p>No additional fields yet.</p>"}
<h3>Add a field</h3>
<form class="kp-form" method="post" action="${base}" data-field-new>${csrf}${detailInputs("new", {}, subjects)}
<div class="kp-field"><label class="kp-label" for="new_kind">Kind of answer (can't be changed later)</label><select class="kp-input" id="new_kind" name="kind">${options(Object.entries(FIELD_KINDS))}</select></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="secure" value="yes"><span><strong>Secure field</strong> (can't be changed later). Only apps you approve for sensitive details get it.</span></label>
<fieldset class="kp-field"><legend class="kp-label">Who can see and change it</legend><div class="lg-tablewrap"><table><thead><tr><th scope="col">Role</th><th scope="col">For</th><th scope="col">Access</th></tr></thead><tbody>
${roles.map((r) => `<tr><th scope="row">${esc(r.label)}</th><td>${esc(REACH_TEXT[fieldReach(r.role)])}</td><td>${cell(`new:${r.role}`, r, [], "New field")}</td></tr>`).join("")}
</tbody></table></div></fieldset>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Add the field</button></form>
<p class="lg-small">An app can use these fields only after it asks for them and you approve it under Pupil data.</p>`;
}

export function yearLeadersSection(school, { leaders, choices, inUse }, csrf) {
  const years = (list) => ticks("year", YEARS.map((y) => ({ value: y, label: yearLabel(y), on: list.includes(y) })));
  return `<h2 id="year-leaders">Year leaders</h2>
<p>A year leader sees the pupils in the years you tick, in every class. The rules for each role say what they see. A pupil's year comes from their school record, or from their classes when the record has none.</p>
${leaders.length ? leaders.map((l) => `<form class="kp-form" method="post" action="/school/${school.id}/year-leaders" data-leader="${esc(l.person_id)}">${csrf}<input type="hidden" name="person_id" value="${esc(l.person_id)}">
<fieldset class="kp-field"><legend class="kp-label">${esc(l.name)}${l.years.length ? "" : " (no years yet)"}</legend>${years(l.years)}</fieldset>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Save ${esc(l.name)}</button></form>`).join("") + `<p class="lg-small">Untick every year to stop someone being a year leader. Their other roles stay.</p>` : "<p>No year leaders yet.</p>"}
<h3>Add a year leader</h3>
${!inUse ? `<p>The year leader role is archived. Restore it under Roles first.</p>` : !choices.length ? "<p>There are no other staff to choose from.</p>" : `<form class="kp-form" method="post" action="/school/${school.id}/year-leaders">${csrf}
<div class="kp-field"><label class="kp-label" for="yl_person">Member of staff</label><select class="kp-input" id="yl_person" name="person_id" required><option value="">Choose</option>${options(choices.map((c) => [c.person_id, `${c.name} (${c.roles})`]))}</select></div>
<fieldset class="kp-field"><legend class="kp-label">Years</legend>${years([])}</fieldset>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Add the year leader</button></form>`}`;
}
