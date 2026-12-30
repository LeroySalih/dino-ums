// Parents' email addresses, typed by the school class by class (Leroy, Dec 30 2026;
// src/parentcontacts.js, src/parentcontactpages.js, migration 066).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx, asViewer } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const { newKey, fingerprints, _setFieldKeys } = await import("../src/fieldcrypt.js");
const pc = await import("../src/parentcontacts.js");
const { tellSchoolsOfEndedLinks } = await import("../src/parents.js");
const { schoolExport, selfExport, classesExport } = await import("../src/exports.js");
const { removePerson } = await import("../src/removal.js");
const { rightsSummary } = await import("../src/rights.js");

let base, server, n = 0;
const KEY = newKey("t1");
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setFieldKeys(null); server?.close(); await pool.end(); });
beforeEach(() => _setFieldKeys(KEY));

/** A school with a class DT (teacher Tom, pupils Sara and Omar) and a class MA (teacher Mia, pupil Sara). */
async function school({ groupId = null, parentAccess = true, agreement = true } = {}) {
  const g = groupId ?? (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`PC group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, parent_access) values ($1,$2,$3,'GB','verified','school_wide',$4) returning *`,
    [g, `PC School ${++n}`, `pc-${n}-${Date.now()}`, parentAccess]);
  if (agreement) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Head')`, [g]);
  const mk = async (role, given, family = "Example") => {
    const account = await one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'P') returning *`, [randomUUID(), `pc${++n}-${Date.now()}@example.test`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`, [account.id, g, given, family])).id;
    if (role) await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [id, s.id, role]);
    return { account, id };
  };
  const cls = async (code, teacher, pupils) => {
    const c = await one(`insert into class (school_id, group_id, name, code, join_code) values ($1,$2,$3,$4,$5) returning *`, [s.id, g, `Class ${code}`, code, randomUUID().slice(0, 8).toUpperCase()]);
    for (const [p, role] of [[teacher, "teacher"], ...pupils.map((x) => [x, "pupil"])]) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [c.id, p.id, role]);
    return c;
  };
  const admin = await mk("school_admin", "Ada"), tom = await mk("teacher", "Tom"), mia = await mk("teacher", "Mia");
  const sara = await mk("pupil", "Sara", "Ahmed"), omar = await mk("pupil", "Omar", "Bell");
  return { g, school: s, mk, cls, admin, tom, mia, sara, omar, dt: await cls("DT", tom, [sara, omar]), ma: await cls("MA", mia, [sara]) };
}
async function session(who) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: who.account.id });
  return { cookie, csrf };
}
const HOME = "/account/parent-emails";
const get = (path, who) => fetch(base + path, { redirect: "manual", headers: { cookie: who.cookie } });
const html = async (c, who) => (await get(`${HOME}/${c.id}`, who)).text();
/** boxes: { "<pupil>:mother": [typed, was] } */
const save = (c, who, boxes) => fetch(`${base}${HOME}/${c.id}`, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...Object.entries(boxes).flatMap(([k, [v, was = ""]]) => [[k, v], [`was:${k}`, was]])]) });
const stored = async (pupil) => Object.fromEntries((await pool.query(`select * from parent_contact where pupil_person_id = $1`, [pupil.id])).rows.map((r) => [r.box, r]));
const box = (page, id) => new RegExp(`<input[^>]*name="${id}"[^>]*>`).exec(page)?.[0] ?? "";
const M = (p) => `${p.id}:mother`, F = (p) => `${p.id}:father`;

test("a teacher types a mother's and a father's address, and every class the pupil is in shows them, in red", async () => {
  const t = await school(), tom = await session(t.tom), mia = await session(t.mia);
  const list = await (await get(HOME, tom)).text();
  assert.match(list, /data-filter-rows="pe-classes"/, "a class is found with a text box");
  assert.doesNotMatch(list, /<select/);
  assert.ok(list.includes(t.dt.id) && !list.includes(t.ma.id), "only the classes they teach");

  const r = await save(t.dt, tom, { [M(t.sara)]: [" Mum@Home.test "], [F(t.sara)]: ["dad@work.test"], [M(t.omar)]: [""], [F(t.omar)]: [""] });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `${HOME}/${t.dt.id}?done=saved`);
  for (const [c, who] of [[t.dt, tom], [t.ma, mia]]) {
    const page = await html(c, who);
    assert.match(box(page, M(t.sara)), /value="mum@home\.test"/);
    assert.match(box(page, M(t.sara)), /is-unverified/);
    assert.match(box(page, F(t.sara)), /value="dad@work\.test"/);
    assert.equal(page.match(/is-bad"[^>]*>Not verified</g).length, 2, "said in words too, not only in red");
    assert.match(page, /Sara A\./);
    assert.doesNotMatch(page, /Ahmed/, "first name and initial only");
  }
  assert.doesNotMatch(box(await html(t.dt, tom), M(t.omar)), /is-unverified/, "an empty box is not red");
  await pool.query(`update parent_contact set verified_at = now() where pupil_person_id = $1 and box = 'mother'`, [t.sara.id]);
  const page = await html(t.ma, mia);
  assert.doesNotMatch(box(page, M(t.sara)), /is-unverified/);
  assert.match(page, /is-good"[^>]*>Verified</);
});

test("the address is sealed: not in the table, the log or a page a browser keeps", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["secret.mum@home.test"] });
  const row = (await stored(t.sara)).mother;
  assert.match(row.email_sealed, /^v1:t1:/);
  assert.equal(row.email_fingerprint, fingerprints("secret.mum@home.test", "parent-email")[0]);
  assert.doesNotMatch(JSON.stringify(row), /secret|home\.test/);
  assert.equal(row.entered_by, t.tom.id);
  const log = await one(`select * from audit_log where action = 'parent_email.save' and target_id = $1`, [t.dt.id]);
  assert.deepEqual(log.after.boxes, [{ pupil: t.sara.id, box: "mother", did: "added" }]);
  assert.doesNotMatch(JSON.stringify(log), /secret|home\.test/);
  assert.equal((await get(`${HOME}/${t.dt.id}`, tom)).headers.get("cache-control"), "no-store");
  // The database itself refuses a plain address.
  await assert.rejects(pool.query(`insert into parent_contact (pupil_person_id, box, relation, school_id, email_sealed, email_fingerprint) values ($1,'father','father',$2,'dad@home.test','x')`, [t.sara.id, t.school.id]), /check constraint/);
});

test("with no key set nothing is saved, and the page says why", async () => {
  const t = await school(), tom = await session(t.tom);
  _setFieldKeys("");
  const r = await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"] });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /no key for encrypted fields/);
  assert.deepEqual(await stored(t.sara), {});
});

test("changing an address makes it not verified again; leaving it alone keeps it verified; clearing it deletes it", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"], [F(t.sara)]: ["dad@home.test"] });
  await pool.query(`update parent_contact set verified_at = now() where pupil_person_id = $1`, [t.sara.id]);
  await save(t.dt, tom, { [M(t.sara)]: ["MUM@home.test", "mum@home.test"], [F(t.sara)]: ["dad2@home.test", "dad@home.test"] });
  let s = await stored(t.sara);
  assert.ok(s.mother.verified_at, "capitals are no change");
  assert.equal(s.father.verified_at, null);
  await save(t.dt, tom, { [M(t.sara)]: ["", "mum@home.test"], [F(t.sara)]: ["dad2@home.test", "dad2@home.test"] });
  s = await stored(t.sara);
  assert.equal(s.mother, undefined);
  assert.ok(s.father);
});

/** What the confirm step will do once it is built: this account confirmed the address in this box. */
async function confirmed(t, pupil, box) {
  const parent = await t.mk(null, "Pat");
  const g = await one(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_via, linked_at) values ($1,$2,$3,'active','parent_email',now()) returning id`, [parent.id, pupil.id, box]);
  await pool.query(`update parent_contact set verified_at = now(), guardianship_id = $3 where pupil_person_id = $1 and box = $2`, [pupil.id, box, g.id]);
  return { ...parent, link: g.id, status: async () => (await one(`select status from guardianship where id = $1`, [g.id])).status };
}
const post = (c, who, fields) => fetch(`${base}${HOME}/${c.id}`, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams([["csrf", who.csrf], ...fields]) });

test("changing or clearing a confirmed address ends that parent's access, after a warning; it is logged and the school's admins are told", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["wrong@home.test"], [F(t.sara)]: ["dad@home.test"], [M(t.omar)]: ["omars@home.test"] });
  const mum = await confirmed(t, t.sara, "mother"), dad = await confirmed(t, t.sara, "father"), omars = await confirmed(t, t.omar, "mother");
  await tellSchoolsOfEndedLinks({ sendMail: async () => true });

  // Not a change: the same address, in capitals, with spaces.
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: [" WRONG@Home.test ", "wrong@home.test"] })).status, 303);
  assert.equal(await mum.status(), "active");

  // First the warning, with nothing saved, not even the harmless box.
  const fields = [[M(t.sara), "right@home.test"], [`was:${M(t.sara)}`, "wrong@home.test"], [F(t.sara), "dad@home.test"], [`was:${F(t.sara)}`, "dad@home.test"], [F(t.omar), "new@home.test"], [`was:${F(t.omar)}`, ""]];
  const warned = await post(t.dt, tom, fields);
  assert.equal(warned.status, 409);
  const page = await warned.text();
  assert.match(page, /Not saved yet\. A parent can see their child's progress/);
  assert.match(page, /Save and end access/);
  assert.match(box(page, M(t.sara)), /value="right@home\.test"/, "what was typed is still there");
  assert.deepEqual([...page.matchAll(/name="end" value="([^"]+)"/g)].map((m) => m[1]), [M(t.sara)], "only the changed box");
  assert.equal(await mum.status(), "active");
  assert.equal((await stored(t.omar)).father, undefined);
  // Saying yes to another box is not saying yes to this one.
  assert.equal((await post(t.dt, tom, [...fields, ["end", F(t.sara)]])).status, 409);

  assert.equal((await post(t.dt, tom, [...fields, ["end", M(t.sara)]])).status, 303);
  assert.deepEqual([await mum.status(), await dad.status(), await omars.status()], ["revoked", "active", "active"]);
  const s = await stored(t.sara);
  assert.deepEqual([s.mother.verified_at, s.mother.guardianship_id], [null, null], "the new address has to be confirmed");
  assert.ok(s.father.verified_at && (await stored(t.omar)).father);
  const log = await one(`select * from audit_log where action = 'guardianship.remove' and target_id = $1`, [mum.link]);
  assert.equal(log.actor_person_id, t.tom.id);
  assert.deepEqual(log.after, { status: "revoked", because: "parent_email_changed", pupil: t.sara.id, box: "mother" });

  // Clearing does the same.
  const clear = [[M(t.omar), ""], [`was:${M(t.omar)}`, "omars@home.test"]];
  assert.equal((await post(t.dt, tom, clear)).status, 409);
  assert.equal((await post(t.dt, tom, [...clear, ["end", M(t.omar)]])).status, 303);
  assert.equal(await omars.status(), "revoked");

  const second = await t.mk("school_admin", "Abe");
  let sent = [];
  assert.equal(await tellSchoolsOfEndedLinks({ sendMail: async () => false }), 0);
  assert.equal(await tellSchoolsOfEndedLinks({ sendMail: async (m) => { sent.push(m); return true; }, publicUrl: "https://ums.example.test" }), 1);
  assert.deepEqual(sent.map((m) => m.to).sort(), [t.admin.account.email, second.account.email].sort(), "one email to each admin, not the teacher");
  assert.equal(sent[0].subject, `2 parents' access has ended at ${t.school.name}`);
  assert.doesNotMatch(JSON.stringify(sent.map((m) => m.text)), /Sara|Omar|Pat|home\.test/);
  assert.equal(await tellSchoolsOfEndedLinks({ sendMail: async () => true }), 0, "told once");
});

test("a link made with a code stays when the address changes, and so does a link when the parent's own account changes address", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"], [M(t.omar)]: ["omars@home.test"] });
  const mum = await confirmed(t, t.sara, "mother"), omars = await confirmed(t, t.omar, "mother");
  await pool.query(`update guardianship set confirmed_via = 'school_code' where id = $1`, [mum.link]);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["new@home.test", "mum@home.test"] })).status, 303, "nothing to warn about");
  assert.equal(await mum.status(), "active");

  await pool.query(`update account set email = $2 where id = $1`, [omars.account.id, `moved-${Date.now()}@example.test`]);
  assert.equal(await omars.status(), "active");
  assert.match(box(await html(t.dt, tom), M(t.omar)), /value="omars@home\.test"/, "the school's box is the school's");
  assert.ok((await stored(t.omar)).mother.verified_at);
});

test("moving an address to the pupil's other box is no new address: still verified, still linked", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["dad@home.test"], [F(t.sara)]: ["mum@home.test"], [M(t.omar)]: ["one@home.test"] });
  const a = await confirmed(t, t.sara, "mother"), o = await confirmed(t, t.omar, "mother");
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test", "dad@home.test"], [F(t.sara)]: ["dad@home.test", "mum@home.test"],
    [M(t.omar)]: ["", "one@home.test"], [F(t.omar)]: ["one@home.test", ""] })).status, 303);
  assert.deepEqual([await a.status(), await o.status()], ["active", "active"]);
  const s = await stored(t.sara), om = await stored(t.omar);
  assert.ok(s.father.verified_at && s.father.guardianship_id === a.link && !s.mother.verified_at && !s.mother.guardianship_id);
  assert.ok(om.father.verified_at && om.father.guardianship_id === o.link && !om.mother);
  // And changing it now, in its new box, does end the link.
  assert.equal((await save(t.dt, tom, { [F(t.sara)]: ["", "dad@home.test"] })).status, 409);
});

test("underneath, the database ends a link only for someone who may change that address", async () => {
  const t = await school(), other = await school();
  await save(t.dt, await session(t.tom), { [M(t.omar)]: ["omars@home.test"] });
  const p = await confirmed(t, t.omar, "mother"), id = (await stored(t.omar)).mother.id;
  for (const who of [t.mia, other.admin, t.omar, p]) {
    assert.equal((await asViewer(who.id, (db) => db.query(`select end_parent_contact_link($1,$2) as id`, [id, who.id]))).rows[0].id, null);
  }
  assert.equal(await p.status(), "active");
  assert.equal((await asViewer(t.tom.id, (db) => db.query(`update guardianship set status = 'revoked' where id = $1`, [p.link]))).rowCount, 0, "staff still can't touch links directly");
  assert.equal((await asViewer(t.tom.id, (db) => db.query(`select current_setting('ums.viewer') v, end_parent_contact_link($1,$2) as id, current_setting('ums.viewer') w`, [id, t.tom.id]))).rows[0].id, p.link);
});

test("the two addresses can change places in one save", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["a@home.test"], [F(t.sara)]: ["b@home.test"] });
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["b@home.test", "a@home.test"], [F(t.sara)]: ["a@home.test", "b@home.test"] })).status, 303);
  const page = await html(t.dt, tom);
  assert.match(box(page, M(t.sara)), /value="b@home\.test"/);
  assert.match(box(page, F(t.sara)), /value="a@home\.test"/);
});

test("a mistake saves nothing, marks the box and keeps what was typed", async () => {
  const t = await school(), tom = await session(t.tom);
  for (const bad of ["not-an-address", "a@home.test,b@home.test", "a,b@home.test", "Ann <ann@home.test>"]) {
    const r = await save(t.dt, tom, { [M(t.sara)]: [bad], [M(t.omar)]: ["fine@home.test"] });
    assert.equal(r.status, 400, bad);
    const page = await r.text();
    assert.match(box(page, M(t.sara)), /aria-invalid="true"/);
    assert.match(page, /doesn&#39;t look like an email address/);
    assert.match(box(page, M(t.omar)), /value="fine@home\.test"/, "the good one is still in its box");
  }
  const same = await save(t.dt, tom, { [M(t.sara)]: ["both@home.test"], [F(t.sara)]: ["BOTH@home.test"] });
  assert.equal(same.status, 400);
  assert.match(await same.text(), /same address as in the other box/);
  assert.deepEqual([await stored(t.sara), await stored(t.omar)], [{}, {}]);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["both@home.test"], [M(t.omar)]: ["both@home.test"] })).status, 303, "brothers and sisters share a parent");
});

test("a page opened earlier can't undo what a colleague typed since", async () => {
  const t = await school(), tom = await session(t.tom), mia = await session(t.mia);
  // Both opened the page while Sara's boxes were empty. Mia saves first; Tom saves only Omar.
  await save(t.ma, mia, { [M(t.sara)]: ["mum@home.test"], [F(t.sara)]: [""] });
  await save(t.dt, tom, { [M(t.sara)]: [""], [F(t.sara)]: [""], [M(t.omar)]: ["omars.mum@home.test"] });
  assert.ok((await stored(t.sara)).mother, "a box he didn't touch is left alone");
  // He types in the same box: he is shown hers first, and saving again uses his.
  const r = await save(t.dt, tom, { [M(t.sara)]: ["other@home.test"] });
  assert.equal(r.status, 400);
  const page = await r.text();
  assert.match(page, /Someone changed this to mum@home\.test/);
  assert.match(page, new RegExp(`name="was:${M(t.sara)}" value="mum@home\\.test"`));
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["other@home.test", "mum@home.test"] })).status, 303);
  assert.match(box(await html(t.ma, mia), M(t.sara)), /other@home\.test/);
});

test("who may open a class: its teachers and the school's admins; nobody else, at this school or another", async () => {
  const t = await school(), other = await school();
  const admin = await session(t.admin);
  const list = await (await get(HOME, admin)).text();
  assert.ok(list.includes(t.dt.id) && list.includes(t.ma.id), "an admin has every class");
  assert.ok(!list.includes(other.dt.id));
  assert.equal((await get(`${HOME}/${t.ma.id}`, admin)).status, 200);
  const technician = await t.mk("technician", "Tec"), leader = await t.mk("year_leader", "Yel");
  for (const who of [t.mia, technician, leader, other.admin, other.tom, t.sara]) {
    const s = await session(who);
    assert.equal((await get(`${HOME}/${t.dt.id}`, s)).status, 404);
    assert.equal((await save(t.dt, s, { [M(t.omar)]: ["x@home.test"] })).status, 404);
  }
  // A pupil of another class or school, slipped into the form.
  const tom = await session(t.tom), lone = await t.mk("pupil", "Lone");
  for (const p of [lone, other.sara]) assert.equal((await save(t.dt, tom, { [M(p)]: ["x@home.test"] })).status, 409);
  assert.deepEqual([await stored(t.omar), await stored(lone), await stored(other.sara)], [{}, {}, {}]);
  assert.equal((await fetch(`${base}${HOME}/${t.dt.id}`, { redirect: "manual" })).status, 303, "signed out: sign in first");
  assert.equal((await save(t.dt, { ...tom, csrf: "x" }, { [M(t.omar)]: ["x@home.test"] })).status, 403);
  // Leaving the class ends it.
  await pool.query(`update class_member set status = 'left' where class_id = $1 and person_id = $2`, [t.dt.id, t.tom.id]);
  assert.equal((await get(`${HOME}/${t.dt.id}`, tom)).status, 404);
});

test("underneath, the database gives each person only the addresses they may see", async () => {
  const t = await school(), other = await school();
  await save(t.dt, await session(t.tom), { [M(t.sara)]: ["mum@home.test"], [M(t.omar)]: ["omars@home.test"] });
  const parent = await t.mk(null, "Mum");
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [parent.id, t.sara.id]);
  const technician = await t.mk("technician", "Tec");
  const seen = async (p) => (await asViewer(p.id, (db) => db.query(`select pupil_person_id from parent_contact`))).rows.map((r) => r.pupil_person_id).sort();
  assert.deepEqual(await seen(t.tom), [t.sara.id, t.omar.id].sort());
  assert.deepEqual(await seen(t.admin), [t.sara.id, t.omar.id].sort());
  assert.deepEqual(await seen(t.mia), [t.sara.id]);
  for (const p of [t.sara, parent, technician, other.admin, other.tom]) assert.deepEqual(await seen(p), []);
  await assert.rejects(asViewer(t.mia.id, (db) => db.query(
    `insert into parent_contact (pupil_person_id, box, relation, school_id, email_sealed, email_fingerprint) values ($1,'father','father',$2,'v1:x','x')`, [t.omar.id, t.school.id])), /row-level security/);
});

test("parent access off: addresses can be cleared but not added; no agreement or an ended one: nothing changes", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"] });
  await pool.query(`update school set parent_access = false where id = $1`, [t.school.id]);
  assert.match(await html(t.dt, tom), /switched parent access off/);
  assert.equal((await save(t.dt, tom, { [F(t.sara)]: ["dad@home.test"] })).status, 403);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["", "mum@home.test"] })).status, 303);
  assert.deepEqual(await stored(t.sara), {});
  await pool.query(`update school set parent_access = true where id = $1`, [t.school.id]);
  await pool.query(`update school_agreement set ended_at = now() where group_id = $1`, [t.g]);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"] })).status, 403);
  const none = await school({ agreement: false });
  assert.ok((await save(none.dt, await session(none.tom), { [M(none.sara)]: ["mum@home.test"] })).status >= 400);
  assert.deepEqual([await stored(t.sara), await stored(none.sara)], [{}, {}]);
});

// Maths Ranger asked (Dec 30 2026): one account, whichever schools the children are at.
test("a parent with children at two schools has one account: nothing to choose in a group of schools, a choice between groups", async () => {
  const { capsFor } = await import("../src/caps.js");
  const { contextFor } = await import("../src/context.js");
  const t = await school(), sister = await school({ groupId: t.g, agreement: false }), far = await school();
  const app = `pc-app-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, teacher_flow, school_flow) values ($1,'PC app',$1,true,true,true)`, [app]);
  for (const x of [t, sister, far]) await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,true)`, [x.school.id, app]);
  const mum = await t.mk(null, "Mum");
  const there = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Mum') returning id`, [mum.account.id, far.g])).id;
  for (const [g, p] of [[mum.id, t.sara], [mum.id, sister.omar], [there, far.sara]]) {
    await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [g, p.id]);
  }
  const kids = async (id) => (await capsFor(pool, id)).find((c) => c.r === "guardian").pupils.sort();
  assert.deepEqual(await kids(mum.id), [t.sara.id, sister.omar.id].sort(), "one group: both children in one token");
  assert.deepEqual(await kids(there), [far.sara.id]);
  await assert.rejects(contextFor(pool, { account: mum.account, appCode: app }), (e) => e.status === 409 && e.code === "group_required");
  assert.equal((await contextFor(pool, { account: mum.account, appCode: app, groupId: t.g })).person.id, mum.id);
  assert.equal((await contextFor(pool, { account: mum.account, appCode: app, groupId: far.g })).person.id, there);
});

test("exports, rights and deletion: the school's file has the addresses, the pupil's and a teacher's don't, and they go with the pupil", async () => {
  const t = await school(), sister = await school({ groupId: t.g, agreement: false });
  await save(t.dt, await session(t.tom), { [M(t.sara)]: ["mum@home.test"] });
  await save(sister.dt, await session(sister.tom), { [M(sister.sara)]: ["sister@home.test"] });
  assert.deepEqual((await schoolExport(pool, t.g, t.school.id)).parent_emails.map((x) => [x.pupil_person_id, x.parent, x.email, x.verified_at]), [[t.sara.id, "mother", "mum@home.test", null]],
    "one school of a group exports only its own");
  assert.equal((await schoolExport(pool, t.g)).parent_emails.length, 2);
  const mine = JSON.stringify(await selfExport(pool, t.sara.account.id));
  assert.ok(!mine.includes("mum@home.test") && mine.includes("parent_emails_note"));
  assert.ok(!JSON.stringify(await classesExport(pool, [t.dt.id])).includes("mum@home.test"));
  assert.equal((await rightsSummary(pool, t.sara.id)).holds.parent_emails, 1);
  // The teacher who typed it leaves: it stays. The pupil goes: it goes.
  await tx((db) => removePerson(db, t.tom.id, { deleteLogin: async () => {} }));
  assert.equal((await stored(t.sara)).mother.entered_by, null);
  await tx((db) => removePerson(db, t.sara.id, { deleteLogin: async () => {} }));
  assert.deepEqual(await stored(t.sara), {});
});

test("a new key: every address is sealed and fingerprinted again, and still opens once the old key is gone", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"] });
  await pool.query(`update parent_contact set verified_at = now() where pupil_person_id = $1`, [t.sara.id]);
  await pool.query(`delete from parent_contact where email_sealed not like 'v1:t1:%'`);
  const k2 = newKey("t2");
  _setFieldKeys(`${k2},${KEY}`);
  assert.ok(await pc.resealContacts({ tx }) >= 1);
  assert.equal(await pc.resealContacts({ tx }), 0, "nothing left to do");
  _setFieldKeys(k2);
  const row = (await stored(t.sara)).mother;
  assert.equal(row.email_fingerprint, fingerprints("mum@home.test", "parent-email")[0]);
  assert.ok(row.verified_at, "still verified");
  assert.match(box(await html(t.dt, tom), M(t.sara)), /mum@home\.test/);
  _setFieldKeys(KEY);
  await pool.query(`delete from parent_contact`);
});
