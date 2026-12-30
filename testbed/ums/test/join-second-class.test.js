// A pupil joins a second class (Leroy, Dec 6 2026): "Join as ..." when already
// signed in, teachers let waiting pupils in from /account/join-requests, and
// the site admin can too from the Class membership tab.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { signup, shortName } = await import("../src/signup.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { createWebSession } = await import("../src/websession.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use("/signup", signup);
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function account(display, { admin = false } = {}) {
  return one(`insert into account (keycloak_sub, email, display_name, is_platform_admin) values ($1,$2,$3,$4) returning *`,
    [randomUUID(), `j${++n}-${Date.now()}@example.test`, display, admin]);
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf, account: acc };
}
/** A pilot school (pupils may join) with two classes, a teacher of the first, and a pupil already in the first. */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Join group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout) values ($1,$2,$3,'SA','verified','pilot') returning *`,
    [g, `Join School ${n}`, `js-${n}-${Date.now() % 100000}`]);
  // Always 4 digits of time: in the first moments of every 10 seconds a shorter code was no join code.
  const code = (letter) => `${letter}${n}${String(Date.now() % 10000).padStart(4, "0")}`.slice(0, 10);
  const cls = async (name, code) => one(`insert into class (school_id, group_id, name, code, join_code) values ($1,$2,$3,$3,$4) returning *`, [s.id, g, name, code]);
  const first = await cls(`First ${n}`, code("F"));
  const second = await cls(`Second ${n}`, code("S"));
  const person = async (acc, role, given, family) => {
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`, [acc.id, g, given, family])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, s.id, role]);
    return id;
  };
  const tAcc = await account("Tess Teacher");
  const teacher = await person(tAcc, "teacher", "Tess", "Teacher");
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active'),($3,$2,'teacher','active')`, [first.id, teacher, second.id]);
  const pAcc = await account("Pia Pupilname");
  const pupil = await person(pAcc, "pupil", "Pia", "Pupilname");
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [first.id, pupil]);
  return { school: s, groupId: g, first, second, teacher, tAcc, pupil, pAcc };
}
const get = (path, who) => fetch(base + path, { headers: who ? { cookie: who.cookie } : {}, redirect: "manual" });
const post = (path, who, fields = {}) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { ...(who ? { cookie: who.cookie } : {}), "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ ...(who ? { csrf: who.csrf } : {}), ...fields }) });
const place = (classId, personId) => one(`select status from class_member where class_id = $1 and person_id = $2 and role = 'pupil'`, [classId, personId]);

test("shortName: first name and family initial", () => {
  assert.equal(shortName("Sara Amin"), "Sara A.");
  assert.equal(shortName("Sara"), "Sara");
  assert.equal(shortName(""), "your account");
});

test("signed in already: the join page offers 'Join as Pia P.' first, and that asks the teacher", async () => {
  const t = await school();
  const pia = await session(t.pAcc);
  const html = await (await get(`/signup/join/${t.second.join_code}`, pia)).text();
  assert.match(html, /Join as Pia P\./);
  assert.ok(html.indexOf("Join as Pia P.") < html.indexOf("Or make a new account"));
  assert.match(html, /href="\/account\/sign-out">Sign out/);
  assert.match(html, /<a class="dino-brand[^"]*" href="\/"/);   // the logo goes home (Leroy, Dec 6)

  const r = await post(`/signup/join/${t.second.join_code}/me`, pia);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Your teacher needs to let you in/);
  assert.equal((await place(t.second.id, t.pupil)).status, "pending");
  // The same person in the group: no second person or account.
  assert.equal((await one(`select count(*)::int as n from person where account_id = $1`, [t.pAcc.id])).n, 1);

  // A stale form is refused; no session sends them to sign in and join.
  assert.equal((await post(`/signup/join/${t.second.join_code}/me`, { cookie: pia.cookie, csrf: "wrong" })).status, 403);
  const out = await post(`/signup/join/${t.second.join_code}/me`, null);
  assert.match(out.headers.get("location"), /^\/signup\/existing\?.*join=/);
});

test("not signed in: the join page points people with an account to 'Sign in and join' before the new-account form", async () => {
  const t = await school();
  const html = await (await get(`/signup/join/${t.second.join_code}`)).text();
  assert.doesNotMatch(html, /Join as/);
  assert.ok(html.indexOf("Sign in and join") < html.indexOf("Create account and join"));
});

test("an account from outside the school group can't join: no 'Join as', a separate account instead (Leroy, Dec 30 2026)", async () => {
  const t = await school(), elsewhere = await school();
  const code = t.first.join_code;
  const alone = await account("Al One");
  await pool.query(`update account set username = $2, self_signed_up_at = now(), age_check_method = 'self_declared', age_check_min_age = 13, age_check_at = now() where id = $1`, [alone.id, `al-${randomUUID().slice(0, 8)}`]);
  const parent = await account("Pat Parent");
  await pool.query(`update account set parent_signed_up_at = now() where id = $1`, [parent.id]);
  for (const [who, acc] of [["signed up alone", alone], ["a parent", parent], ["an adult", await account("Ann Adult")], ["a teacher elsewhere", elsewhere.tAcc], ["a pupil elsewhere", elsewhere.pAcc]]) {
    const me = await session(acc);
    const html = await (await get(`/signup/join/${code}`, me)).text();
    assert.doesNotMatch(html, /Join as/, who);
    assert.match(html, /make a separate account for school here/, who);
    const r = await post(`/signup/join/${code}/me`, me);
    assert.equal(r.status, 409, who);
    assert.match(await r.text(), /make a separate account for school/, who);
    assert.equal((await one(`select count(*)::int as n from person where account_id = $1 and group_id = $2`, [acc.id, t.groupId])).n, 0, `${who}: nothing is kept`);
  }
});

test("a pupil who left the school may join again with the same account; one who only asked may ask again", async () => {
  const t = await school();
  const pia = await session(t.pAcc);
  await pool.query(`update membership set status = 'left', ended_at = now() where person_id = $1`, [t.pupil]);
  await pool.query(`update class_member set status = 'left', left_at = now() where person_id = $1`, [t.pupil]);
  assert.match(await (await get(`/signup/join/${t.second.join_code}`, pia)).text(), /Join as Pia P\./);
  assert.equal((await post(`/signup/join/${t.second.join_code}/me`, pia)).status, 200);
  assert.equal((await place(t.second.id, t.pupil)).status, "pending");

  const kid = await one(`insert into account (keycloak_sub, username, display_name) values ($1,$2,'Kit') returning *`, [randomUUID(), `kit-${randomUUID().slice(0, 8)}`]);
  const kp = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Kit') returning id`, [kid.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','rejected')`, [kp, t.school.id]);
  assert.equal((await post(`/signup/join/${t.first.join_code}/me`, await session(kid))).status, 200);
});

test("staff opening a class link while signed in: can't join, with Sign out", async () => {
  const t = await school();
  const tess = await session(t.tAcc);
  const r = await post(`/signup/join/${t.first.join_code}/me`, tess);
  assert.equal(r.status, 409);
  const html = await r.text();
  assert.match(html, /Staff are added to classes by the school/);
  assert.match(html, /href="\/account\/sign-out">Sign out/);
});

test("teachers let waiting pupils into their own classes from their account", async () => {
  const t = await school();
  await pool.query(`update class_member set status = 'pending' where class_id = $1 and person_id = $2`, [t.first.id, t.pupil]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','pending')`, [t.second.id, t.pupil]);
  const tess = await session(t.tAcc);
  assert.match(await (await get("/account", tess)).text(), /<strong>2<\/strong> pupils are waiting[^]*href="\/account\/join-requests"/);
  const page = await (await get("/account/join-requests", tess)).text();
  assert.match(page, /Pia Pupilname/);
  assert.equal((page.match(/Let in/g) ?? []).length, 2);

  // Another teacher of the school, not of these classes, sees nothing and can't decide.
  const other = await account("Omar Other");
  const op = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Omar','Other') returning id`, [other.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [op, t.school.id]);
  const omar = await session(other);
  assert.match(await (await get("/account/join-requests", omar)).text(), /Nobody is waiting/);
  assert.equal((await post(`/account/join-requests/${t.first.id}/${t.pupil}`, omar, { decision: "approve" })).status, 403);
  assert.equal((await place(t.first.id, t.pupil)).status, "pending");

  assert.equal((await post(`/account/join-requests/${t.first.id}/${t.pupil}`, tess, { decision: "approve" })).status, 303);
  assert.equal((await place(t.first.id, t.pupil)).status, "active");
  await post(`/account/join-requests/${t.second.id}/${t.pupil}`, tess, { decision: "reject" });
  assert.equal((await place(t.second.id, t.pupil)).status, "left");
  const row = await one(`select * from audit_log where action = 'class.join_approve' and target_id = $1 order by id desc limit 1`, [t.pupil]);
  assert.equal(row.actor_account_id, t.tAcc.id);
});

test("site admin: waiting pupils show in the Class membership tab with Let in and Turn down", async () => {
  const t = await school();
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','pending')`, [t.second.id, t.pupil]);
  const me = await session(await account("Site Admin", { admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  assert.match(await (await get(`${page}?tab=members`, me)).text(), /Waiting to join[^]*<strong>1<\/strong>/);
  const html = await (await get(`${page}?tab=members&class=${t.second.id}`, me)).text();
  assert.match(html, /Pia P\.[^]*Waiting for the teacher[^]*Let in[^]*Turn down/);
  assert.doesNotMatch(html, /Pupilname/);

  const ask = await post(`${page}/members/decide`, me, { class_id: t.second.id, person_id: t.pupil, decision: "reject" });
  assert.match(await ask.text(), /Turn down the request\?/);
  assert.equal((await place(t.second.id, t.pupil)).status, "pending");
  const ok = await post(`${page}/members/decide`, me, { class_id: t.second.id, person_id: t.pupil, decision: "approve" });
  assert.equal(ok.headers.get("location"), `${page}?tab=members&done=join_approved&class=${t.second.id}`);
  assert.equal((await place(t.second.id, t.pupil)).status, "active");
  assert.equal((await one(`select via_app from audit_log where action = 'admin.class.decide_join' order by id desc limit 1`)).via_app, "ums-admin-web");
});
