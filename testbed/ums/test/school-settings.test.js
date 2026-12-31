// School settings with private defaults, and each school's breach contact
// (GDPR design rules 5, 8, 11 and 16; GDPR day 3, Dec 20 2026).
// src/schoolsettings.js, the school admin page sections, parent access in
// caps and context, and the site admin read. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const ss = await import("../src/schoolsettings.js");
const { capsFor } = await import("../src/caps.js");
const { adminOp } = await import("../src/admin.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

const account = (admin = false) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `ss${++n}-${Date.now()}@example.test`, admin]);

async function school({ domain = null } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`SS group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, email_domain)
    values ($1,$2,$3,'SA','verified','pilot',$4) returning *`, [g, `SS School ${n}`, `ss-${n}-${Date.now()}`, domain]);
  const mk = async (role, given = "Rae") => {
    const acc = await account();
    const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Example') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [pe, s.id, role]);
    return { account: acc, personId: pe };
  };
  return { groupId: g, school: s, mk, admin: await mk("school_admin", "Ada"), teacher: await mk("teacher", "Tom") };
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf };
}
const get = async (path, who) => fetch(base + path, { headers: { cookie: who.cookie } });
const post = (path, who, fields) => fetch(base + path, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...fields]) });
const actor = { capacity: "test", via: "test" };

test("a new school starts at the most private settings: pupil features off, parent access on, averages off, anonymous totals off, identifiable off", async () => {
  const t = await school();
  const s = await ss.schoolSettings(pool, t.school.id);
  assert.deepEqual(s.values, { leaderboards: false, rankings: false, sharing: false, parent_access: true, parent_scores: true, parent_practice: true, parent_topics: true, parent_working_out: false, parent_written_answers: false, parent_averages: false, anonymised_use: false, identifiable_use: false,
    join_ask_names: false, pupil_emails: false });
  assert.deepEqual(s.pupils, { leaderboards: false, rankings: false, sharing: false });
  assert.deepEqual(s.parents, { access: true, averages: { on: false, min_group: 10, average_only: true }, sees: { scores: true, practice: true, topics: true, working_out: false, written_answers: false, averages: false } });
  assert.deepEqual(s.data_use, { anonymised: false, identifiable: false, min_pupils: 10 });
  assert.deepEqual(s.join, { names: false, email: false });
  for (const x of ss.SETTINGS) assert.equal(s.values[x.key], x.default, `${x.key} starts at its default`);
});

test("setSchoolSettings changes only what it is given, refuses unknown keys and non-booleans, and audits only changes", async () => {
  const t = await school();
  const r = await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { leaderboards: true, parent_access: true }, actor }));
  assert.deepEqual(r.changed, ["leaderboards"]);
  assert.equal((await ss.schoolSettings(pool, t.school.id)).values.leaderboards, true);
  await assert.rejects(tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { ads: true }, actor })), /No setting called ads/);
  await assert.rejects(tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { rankings: "yes" }, actor })), /true or false/);
  const logs = (await pool.query(`select before, after from audit_log where target_id = $1 and action = 'school.settings'`, [t.school.id])).rows;
  assert.deepEqual(logs, [{ before: { leaderboards: false }, after: { leaderboards: true } }]);
});

test("the school admin's Privacy and parents section saves every box (unticked = off), and the overview shows it", async () => {
  const t = await school();
  const admin = await session(t.admin.account);
  const html = await (await get(`/school/${t.school.id}?section=settings`, admin)).text();
  assert.match(html, /<h2 id="settings">Privacy and parents<\/h2>/);
  assert.match(html, /name="on" value="parent_access" checked/);
  assert.doesNotMatch(html, /name="on" value="leaderboards" checked/);
  assert.match(html, /groups of 10 or more pupils/);
  const r = await post(`/school/${t.school.id}/settings`, admin, [["on", "rankings"], ["on", "anonymised_use"]]);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/school/${t.school.id}?section=settings&done=settings`);
  const v = (await ss.schoolSettings(pool, t.school.id)).values;
  assert.equal(v.rankings, true);
  assert.equal(v.parent_access, false, "parent access was left unticked, so it is off");
  assert.equal(v.anonymised_use, true);
  const overview = await (await get(`/school/${t.school.id}`, admin)).text();
  assert.match(overview, /1 of 3 pupil features on\. Parent access off\./);
  assert.match(overview, /The school admins, by email\./);
});

test("only the school's admins can change settings or the breach contact; a teacher is refused", async () => {
  const t = await school();
  const teacher = await session(t.teacher.account);
  assert.equal((await post(`/school/${t.school.id}/settings`, teacher, [["on", "leaderboards"]])).status, 403);
  assert.equal((await post(`/school/${t.school.id}/breach-contact`, teacher, [["method", "email"]])).status, 403);
  assert.equal((await ss.schoolSettings(pool, t.school.id)).values.leaderboards, false);
});

test("the breach contact defaults to every school admin, and falls back to them when the chosen person leaves", async () => {
  const t = await school();
  const admin2 = await t.mk("school_admin", "Bea");
  let b = await ss.breachContact(pool, t.school.id);
  assert.equal(b.contact, "school_admins");
  assert.deepEqual(b.people.map((p) => p.person_id).sort(), [t.admin.personId, admin2.personId].sort());
  assert.equal(b.recipients.length, 2);
  assert.equal(b.method, "email");

  b = await tx((db) => ss.setBreachContact(db, { schoolId: t.school.id, personId: t.teacher.personId, actor }));
  assert.equal(b.contact, "person");
  assert.deepEqual(b.recipients.map((r) => r.person_id), [t.teacher.personId]);

  await pool.query(`update membership set status = 'left' where person_id = $1`, [t.teacher.personId]);
  b = await ss.breachContact(pool, t.school.id);
  assert.equal(b.contact, "school_admins");
  assert.equal(b.chosen_has_left, true);
  assert.equal(b.people.length, 2);
});

test("setBreachContact checks the person, the extra address's domain and the phone, and keeps addresses out of the audit log", async () => {
  const t = await school({ domain: "westfield-high.test" });
  const pupil = await t.mk("pupil", "Pip");
  const set = (o) => tx((db) => ss.setBreachContact(db, { schoolId: t.school.id, actor, ...o }));
  await assert.rejects(set({ personId: pupil.personId }), /active member of staff/);
  await assert.rejects(set({ personId: randomUUID() }), /active member of staff/);
  await assert.rejects(set({ extraEmail: "dpo@elsewhere.test" }), /school's own domain \(westfield-high.test\)/);
  await assert.rejects(set({ extraEmail: "not an address" }), /not an email address/);
  await assert.rejects(set({ method: "email_and_phone" }), /Give a phone number/);
  await assert.rejects(set({ method: "pigeon" }), /method must be one of/);
  await assert.rejects(set({ method: "email_and_phone", phone: "call me" }), /only digits/);
  const b = await set({ extraEmail: "DPO@office.westfield-high.test", method: "email_and_phone", phone: "+966 11 555 0100" });
  assert.equal(b.extra_email, "dpo@office.westfield-high.test");
  assert.equal(b.phone, "+966 11 555 0100");
  assert.ok(b.recipients.some((r) => r.email === "dpo@office.westfield-high.test"));
  const log = await one(`select before, after from audit_log where target_id = $1 and action = 'school.breach_contact' order by id desc limit 1`, [t.school.id]);
  assert.deepEqual(log.after, { person_id: null, extra_email: true, method: "email_and_phone", phone: true });
  assert.doesNotMatch(JSON.stringify(log), /westfield-high|555/);
});

test("the school admin's Breach contact section shows the default and saves a chosen contact", async () => {
  const t = await school({ domain: "westfield-high.test" });
  const admin = await session(t.admin.account);
  let html = await (await get(`/school/${t.school.id}?section=breach`, admin)).text();
  assert.match(html, /<h2 id="breach">Breach contact<\/h2>/);
  assert.match(html, /The school admins: Ada Example/);
  assert.match(html, /<option value="" selected>The school admins<\/option>/);
  assert.match(html, /It must be an address on westfield-high.test/);
  const r = await post(`/school/${t.school.id}/breach-contact`, admin, [["person_id", t.teacher.personId], ["extra_email", "dpo@westfield-high.test"], ["method", "email"], ["phone", ""]]);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/school/${t.school.id}?section=breach&done=breach`);
  html = await (await get(`/school/${t.school.id}?section=breach&done=breach`, admin)).text();
  assert.match(html, /<dd>Tom Example<\/dd>/);
  assert.match(html, /dpo@westfield-high.test/);
  const bad = await post(`/school/${t.school.id}/breach-contact`, admin, [["person_id", ""], ["extra_email", "x@gmail.test"], ["method", "email"]]);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /school&#39;s own domain|school's own domain/);
});

test("parent access off: the child drops out of the parent's caps, and a parent-only person is blocked from apps", async () => {
  const t = await school();
  const child = await t.mk("pupil", "Kid");
  // Parents link to a pupil (guardianship) and have no membership of their own.
  const acc = await account();
  const parent = { personId: (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pam') returning id`, [acc.id, t.groupId])).id };
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [parent.personId, child.personId]);
  let caps = await capsFor(pool, parent.personId);
  assert.ok(caps.some((c) => c.r === "guardian" && c.pupils?.includes(child.personId)));
  assert.equal(await ss.parentAccessBlocked(pool, parent.personId), false);

  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { parent_access: false }, actor }));
  caps = await capsFor(pool, parent.personId);
  assert.deepEqual(caps, [], "no children");
  assert.equal(await ss.parentAccessBlocked(pool, parent.personId), true);
  assert.equal(await ss.parentAccessBlocked(pool, t.teacher.personId), false, "staff are never blocked");
  assert.equal((await one(`select parent_access_allowed($1) as ok`, [child.personId])).ok, false);
});

test("apps read the settings of the person's schools, including a parent's child's school", async () => {
  const t = await school();
  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { sharing: true, parent_averages: true }, actor }));
  const [s] = await ss.settingsForPerson(pool, { personId: t.teacher.personId, groupId: t.groupId });
  assert.equal(s.school_id, t.school.id);
  assert.deepEqual(s.pupils, { leaderboards: false, rankings: false, sharing: true });
  assert.deepEqual(s.parents.averages, { on: true, min_group: 10, average_only: true });
  // A parent with no membership, only a link to a pupil.
  const child = await t.mk("pupil", "Kid");
  const acc = await account();
  const parent = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pat') returning id`, [acc.id, t.groupId])).id;
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'father','active')`, [parent, child.personId]);
  assert.deepEqual((await ss.settingsForPerson(pool, { personId: parent, groupId: t.groupId })).map((x) => x.school_id), [t.school.id]);
  assert.deepEqual(await ss.settingsForPerson(pool, { personId: t.teacher.personId, groupId: randomUUID() }), [], "nothing from another group");
});

test("site admin sees the settings, and the breach contact with addresses only on its own web-only read", async () => {
  const t = await school({ domain: "westfield-high.test" });
  await tx((db) => ss.setBreachContact(db, { schoolId: t.school.id, extraEmail: "dpo@westfield-high.test", method: "email_and_phone", phone: "+966 11 555 0100", actor }));
  const site = await account(true);
  const r = await adminOp("admin.read.school", { accountId: site.id, params: { id: t.school.id } });
  assert.equal(r.settings.parent_access, true);
  assert.deepEqual(r.breach_contact, { contact: "school_admins", person_id: null, chosen_has_left: false,
    people: [{ person_id: t.admin.personId, name: r.breach_contact.people[0].name }], extra_email_set: true, method: "email_and_phone", phone_set: true });
  assert.doesNotMatch(JSON.stringify(r.breach_contact), /@|11 555/, "the connector's read has no addresses or numbers");
  const full = await adminOp("admin.read.breach_contact", { accountId: site.id, params: { id: t.school.id } });
  assert.equal(full.breach_contact.extra_email, "dpo@westfield-high.test");
  assert.equal(full.breach_contact.recipients.length, 2);
});

test("a school chooses item by item what parents see; parent access off takes everything away; each change is recorded", async () => {
  const t = await school();
  const actor = { accountId: t.admin.account?.id ?? null, capacity: "test", via: "test" };
  const sees = async () => (await ss.schoolSettings(pool, t.school.id)).parents.sees;
  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { parent_working_out: true, parent_topics: false }, actor }));
  assert.deepEqual(await sees(), { scores: true, practice: true, topics: false, working_out: true, written_answers: false, averages: false });
  const log = (await pool.query(`select before, after from audit_log where target_id = $1 and action = 'school.settings' order by id desc limit 1`, [t.school.id])).rows[0];
  assert.deepEqual(log, { before: { parent_topics: true, parent_working_out: false }, after: { parent_topics: false, parent_working_out: true } });
  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { parent_access: false }, actor }));
  assert.deepEqual(await sees(), { scores: false, practice: false, topics: false, working_out: false, written_answers: false, averages: false });
  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { parent_access: true }, actor }));
  assert.equal((await sees()).scores, true, "back to what the school chose");
  assert.equal((await sees()).written_answers, false, "working out on doesn't open written answers");
  await tx((db) => ss.setSchoolSettings(db, { schoolId: t.school.id, values: { parent_working_out: false, parent_written_answers: true }, actor }));
  const s = await sees();
  assert.deepEqual([s.working_out, s.written_answers], [false, true]);
});

test("the pages say how long apps can go on showing a parent what the school took away, before and after", async () => {
  // Apps renew their token, and what they hold from UMS, within this time (docs/integration/02-sign-in.md 7).
  const { config } = await import("../src/config.js");
  assert.equal(config.contextTokenSeconds, 15 * 60, "the pages say 15 minutes");
  const t = await school(), who = await session(t.admin.account);
  const page = async (path) => (await (await get(path, who)).text());
  const settings = `/school/${t.school.id}?section=settings`, parents = `/school/${t.school.id}?section=parents`;

  let html = await page(settings);
  const line = html.indexOf("If you switch something off here, parents may still see it in the apps for up to 15 minutes.");
  assert.ok(line > 0 && line < html.indexOf('value="parent_access"'), "above the switches");
  assert.doesNotMatch(html, /next call/);
  const saved = await post(`/school/${t.school.id}/settings`, who, [["on", "parent_access"]]);
  html = await page(saved.headers.get("location"));
  assert.match(html, /Saved\. The change can take up to 15 minutes to reach the apps\./);
  assert.match(html, /parents may still see it in the apps for up to 15 minutes/);

  const LINE = /After you remove a link, the parent may still see the child's work in the apps for up to 15 minutes\./;
  assert.doesNotMatch(await page(parents), LINE, "nobody is linked yet");
  const pupil = await t.mk("pupil", "Pia"), links = [];
  for (const name of ["Gail", "Gus"]) {
    const g = { personId: (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Example') returning id`, [(await account()).id, t.groupId, name])).id };
    links.push((await one(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active') returning id`, [g.personId, pupil.personId])).id);
  }
  assert.match(await page(parents), LINE);
  const gone = await post(`/school/${t.school.id}/parent-links/${links[0]}/remove`, who, []);
  html = await page(gone.headers.get("location"));
  assert.match(html, /Link removed\. The parent may still see the child(?:'|&#39;)s work in the apps for up to 15 minutes\./);
  assert.match(html, LINE);
});

test("no school page says that apps follow a change at once", async () => {
  const t = await school(), who = await session(t.admin.account);
  const page = async (path) => (await (await get(`/school/${t.school.id}${path}`, who)).text());
  const LINE = /The change can take up to 15 minutes to reach the apps\./;
  for (const done of ["apps", "classes", "access_mode", "access_rules", "field_matrix", "settings"]) assert.match(await page(`?done=${done}`), LINE, done);
  assert.match(await page("?done=access_app"), /only what you approved\. This can take up to 15 minutes\./);

  const STILL = /They may still be able to use your school in the apps for up to 15 minutes\./;
  const staff = `/staff/${t.teacher.personId}`;
  assert.match(await page(staff), /They lose your school in every app, which can take up to 15 minutes, and are deleted/);
  assert.match(await (await post(`/school/${t.school.id}${staff}/archive`, who, [])).text(), STILL, "asked first");
  const gone = await post(`/school/${t.school.id}${staff}/archive`, who, [["confirm", "yes"]]);
  assert.match(await (await get(gone.headers.get("location"), who)).text(), STILL, "and afterwards");
});
