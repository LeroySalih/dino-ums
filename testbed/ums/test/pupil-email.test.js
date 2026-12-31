// Email addresses on pupils' accounts and password resets (Leroy, Dec 23 2026):
// a school may record a pupil's email, and any account whose email we hold can
// get a link to choose a new password (src/pupilemail.js, src/signup.js).
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const su = await import("../src/signup.js");
const pe = await import("../src/pupilemail.js");
const ha = await import("../src/homeaccounts.js");
const ag = await import("../src/agreements.js");
const { web } = await import("../src/web.js");
const { signInMethods } = await import("../src/admin.js");
const { currentVersions } = await import("../src/legal.js");
const { createWebSession } = await import("../src/websession.js");
const { _setSender } = await import("../src/mailer.js");
const inst = await import("../src/installation.js");

const SA = { ...inst.readInstallation({}), guest: true, teacher: true, school: true }; // Guest, Teacher and School on, the home ways off
// The UK, with the ways to sign up at home switched on at Site admin > Installation.
const UK = { ...inst.readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), selfSignup: true, parentHomeAccounts: true, schoolPickList: true, guest: true, teacher: true, school: true };
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const mail = [];
let base, server, n = 0;
const id = (p) => `${p}${++n}-${Date.now() % 1e7}`;

function fakeKeycloak() {
  const users = new Map(), passwords = new Map();
  return { users, passwords,
    findUserByUsername: async (u) => [...users.values()].find((x) => x.username === u) ?? null,
    findUserByEmail: async (e) => [...users.values()].find((x) => x.email === e) ?? null,
    getUser: async (i) => users.get(i) ?? null,
    withoutAccountPages: async () => {},
    createUser: async (u) => { const i = randomUUID(); users.set(i, { id: i, ...u }); return i; },
    deleteUser: async (i) => { users.delete(i); },
    setEmail: async (i, email) => { users.get(i).email = email ?? undefined; },
    setContactEmailOnly: async (i, only) => { users.get(i).contactOnly = only; },
    setPassword: async (i, v) => { passwords.set(i, v); } };
}
const kc = fakeKeycloak();

before(async () => {
  await migrate({ log: () => {} });
  pe._setKeycloak(kc);
  _setSender(async (m) => { mail.push(m); return true; });
  const app = express();
  app.use("/signup", su.signup);
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).send(err.message));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { inst._setInstallation(SA); mail.length = 0; });
after(async () => { pe._setKeycloak(null); _setSender(null); inst._setInstallation(SA); server?.close(); await pool.end(); });

const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });
const post = (path, form, cookie) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form) });
async function signIn(accountId) {
  let cookie;
  const s = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  return { cookie, csrf: s.csrf };
}
const adult = () => one(`insert into account (keycloak_sub, email, display_name, email_verified_at) values ($1,$2,'Pat Parent', now()) returning *`, [randomUUID(), `${id("adult")}@example.test`]);

async function school({ email = true } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', 'G', 'GB') returning id`)).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, pupil_emails) values ($1,'Westfield High',$2,'GB','verified',$3) returning *`, [g, id("w"), email]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  const acc = await adult();
  const personId = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Ada','Zed') returning id`, [acc.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [personId, s.id]);
  await tx((db) => ag.recordAgreement(db, { groupId: g, signerPersonId: personId, role: "Principal" }));
  const code = `P${randomUUID().slice(0, 7).toUpperCase()}`;
  await pool.query(`insert into class (school_id, group_id, name, code, join_code, join_policy) values ($1,$2,'7A','7A',$3,'approval')`, [s.id, g, code]);
  const pupil = async (over = {}) => {
    const p = await su.createJoiningPupil({ code, login: id("kid"), password: "pupil-pass-1", kc, ...over });
    await pool.query(`update membership set status = 'active' where person_id = $1`, [p.person_id]);
    return { ...p, account: await one(`select * from account where id = $1`, [p.account_id]) };
  };
  return { groupId: g, id: s.id, admin: acc, actor: { accountId: acc.id, personId, capacity: "school_admin", via: "ums" }, code, pupil };
}

// --- joining a class -------------------------------------------------------------

test("join: a pupil is never asked for an email address, also where the school records them", async () => {
  for (const t of [await school({ email: false }), await school()]) {
    assert.doesNotMatch(await (await get(`/signup/join/${t.code}`)).text(), /email/i);
    const p = await t.pupil({ email: `${id("x")}@example.test` });
    assert.equal(p.account.email, null, "one sent anyway is dropped");
    assert.equal(p.account.country_code, "GB", "the school's country");
    await assert.rejects(t.pupil({ login: `${id("kid")}@example.test` }), { code: "email_not_offered" });
    const res = await post("/signup/join/" + t.code, { login: "kid@example.test", password: "pupil-pass-1", password2: "pupil-pass-1" });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /not an email address/);
  }
});

// --- the school records one -------------------------------------------------------

test("a school admin adds, changes and removes a pupil's email on the school page; the audit log never holds it", async () => {
  const s = await school(), p = await s.pupil();
  const { cookie, csrf } = await signIn(s.admin.id);
  const find = async () => (await get(`/school/${s.id}?section=emails&q=${p.account.username}`, cookie)).text();
  assert.match(await find(), new RegExp(`Save the email for ${p.account.username}`), "a pupil with no name is found by username");
  const email = `${id("rec")}@example.test`;
  const save = (v, pupil = p.person_id) => post(`/school/${s.id}/pupil-email`, { csrf, pupil, email: v }, cookie);
  assert.equal((await save(email)).status, 303);
  assert.ok((await find()).includes(email));
  assert.equal(kc.users.get(p.account.keycloak_sub).email, email);
  assert.equal(kc.users.get(p.account.keycloak_sub).contactOnly, true, "for contact, never to sign in with (Leroy, Dec 30 2026)");
  assert.match(await find(), /Pupils sign in with their username, never with this address/);
  assert.equal((await save("not-an-email")).status, 400);
  assert.equal((await save(s.admin.email)).status, 409, "someone else's address");
  assert.equal((await save("")).status, 303);
  assert.equal((await one(`select email from account where id = $1`, [p.account_id])).email, null);
  assert.equal(kc.users.get(p.account.keycloak_sub).email, undefined);
  assert.equal(kc.users.get(p.account.keycloak_sub).contactOnly, false);
  const log = (await pool.query(`select before, after from audit_log where action = 'person.email' and target_id = $1 order by id`, [p.person_id])).rows;
  assert.deepEqual(log, [{ before: { email: false }, after: { email: true } }, { before: { email: true }, after: { email: false } }]);

  await pool.query(`update school set pupil_emails = false where id = $1`, [s.id]);
  assert.doesNotMatch(await (await get(`/school/${s.id}`, cookie)).text(), /Pupil emails/);
  assert.equal((await save(email)).status, 409, "switched off");
});

test("a school can't take over a login that isn't only its own pupil, and only its admins can try", async () => {
  const s = await school(), other = await school(), p = await s.pupil();
  const set = (personId, by = s) => tx((db) => pe.setPupilEmail(db, { schoolId: by.id, personId, email: `${id("t")}@example.test`, actor: by.actor }));
  await assert.rejects(set(p.person_id, other), { code: "not_found" });
  await assert.rejects(set(s.actor.personId), { code: "not_found" }, "staff");
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'librarian','active')`, [p.person_id, s.id]);
  await assert.rejects(set(p.person_id), { code: "shared_login" });
  const q = await s.pupil();
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [q.account_id, other.groupId]);
  await assert.rejects(set(q.person_id), { code: "shared_login" });
  const byEmail = await s.pupil(); // from before email logins were stopped
  await pool.query(`update account set email = $2, username = null where id = $1`, [byEmail.account_id, `${id("kid")}@example.test`]);
  await assert.rejects(set(byEmail.person_id), { code: "email_is_login" });
  const r = await s.pupil(), { cookie, csrf } = await signIn(q.account_id);
  assert.equal((await post(`/school/${s.id}/pupil-email`, { csrf, pupil: r.person_id, email: "a@example.test" }, cookie)).status, 403, "a pupil");
});

test("a Keycloak failure leaves the old address in UMS", async () => {
  const s = await school(), p = await s.pupil();
  const broken = { ...kc, setEmail: async () => { throw new Error("down"); } };
  await assert.rejects(tx((db) => pe.setPupilEmail(db, { schoolId: s.id, personId: p.person_id, email: `${id("f")}@example.test`, actor: s.actor, kc: broken })), /down/);
  assert.equal((await one(`select email from account where id = $1`, [p.account_id])).email, null);
});

test("an address that can't be marked as contact only is taken off again", async () => {
  const s = await school(), p = await s.pupil();
  const broken = { ...kc, setContactEmailOnly: async () => { throw new Error("down"); } };
  await assert.rejects(tx((db) => pe.setPupilEmail(db, { schoolId: s.id, personId: p.person_id, email: `${id("m")}@example.test`, actor: s.actor, kc: broken })), /down/);
  assert.equal((await one(`select email from account where id = $1`, [p.account_id])).email, null);
  assert.equal(kc.users.get(p.account.keycloak_sub).email, undefined);
});

test("markContactEmails marks the addresses schools recorded before, and no login that is an email address or that a pupil made alone", async () => {
  const s = await school(), add = (p, email) => tx((db) => pe.setPupilEmail(db, { schoolId: s.id, personId: p.person_id, email, actor: s.actor, kc }));
  const kcOf = (p) => kc.users.get(p.account.keycloak_sub);
  const recorded = await s.pupil(), removed = await s.pupil(), byEmail = await s.pupil(), alone = await s.pupil();
  await add(recorded, `${id("r")}@example.test`);
  await add(removed, `${id("r")}@example.test`);
  await add(removed, "");
  for (const p of [byEmail, alone]) await add(p, `${id("r")}@example.test`);
  await pool.query(`update account set username = null where id = $1`, [byEmail.account_id]);
  await pool.query(`update account set self_signed_up_at = now(), age_check_method = 'self_declared', age_check_min_age = 13, age_check_at = now() where id = $1`, [alone.account_id]);
  for (const p of [recorded, removed, byEmail, alone]) delete kcOf(p).contactOnly;
  await pe.markContactEmails(pool, { kc });
  assert.deepEqual([recorded, removed, byEmail, alone].map((p) => kcOf(p).contactOnly), [true, undefined, undefined, undefined]);
});

test("a username with an email beside it still counts as a username or pupil card", () => {
  assert.deepEqual(signInMethods({ email: "a@b.test", username: "w.ab12", keycloak: null }), ["Pupil card (username and PIN)"]);
  assert.deepEqual(signInMethods({ email: "a@b.test", username: "kid", keycloak: null }), ["Username or email, and password"]);
  assert.deepEqual(signInMethods({ email: "a@b.test", username: null, keycloak: null }), ["Email and password"]);
});

// --- a child whose parent made the account -------------------------------------------

test("an under-13's reset goes to the parent, who chooses the new password; the page never says if a username exists", async () => {
  inst._setInstallation(UK);
  const parent = await adult(), login = id("child");
  const c = await ha.createHomeChild({ parent, login, password: "child-pass-1", relationship: "mother", responsibility: ha.PERMISSION.version, versions: currentVersions(), kc });
  const sub = (await one(`select keycloak_sub from account where id = $1`, [c.account_id])).keycloak_sub;
  const ask = async (u) => { const r = await post("/signup/child-password", { login: u }); return [r.status, await r.text()]; };
  assert.deepEqual(await ask(login), await ask("nobody-here"));
  // The parent also gets "An account for your child was made", in either order.
  const resets = () => mail.filter((m) => m.subject.startsWith("Choose a new password"));
  for (let i = 0; i < 50 && !resets().length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(resets().length, 1);
  assert.equal(resets()[0].to, parent.email);
  assert.match(resets()[0].text, new RegExp(`/account/children/${c.group_id}`));
  assert.ok(!resets()[0].text.includes(login), "no username in the email");
  assert.deepEqual(await tx((db) => pe.askParentForPassword(db, { username: login })), { sent: false }, "one email in 15 minutes");

  const me = await signIn(parent.id), url = `/account/children/${c.group_id}`;
  assert.match(await (await get(url, me.cookie)).text(), /New password for your child/);
  const set = (who, a, b = a) => post(`${url}/password`, { csrf: who.csrf, password: a, password2: b }, who.cookie);
  assert.equal((await set(me, "short")).status, 400);
  assert.equal((await set(me, "long-enough-1", "different-1")).status, 400);
  assert.equal((await set(await signIn((await adult()).id), "long-enough-1")).status, 404, "not this child's parent");
  assert.equal(kc.passwords.has(sub), false);
  assert.equal((await set(me, "long-enough-1")).status, 303);
  assert.equal(kc.passwords.get(sub), "long-enough-1");
});

// --- accounts from before ----------------------------------------------------------------

test("linkResetEmails gives Keycloak the addresses only UMS holds, in the email field or the username; preview changes nothing", async () => {
  const mk = async (row, user) => {
    const sub = await kc.createUser(user);
    return { sub, id: (await one(`insert into account (keycloak_sub, email, username) values ($1,$2,$3) returning id`, [sub, row.email ?? null, row.username ?? null])).id };
  };
  const a = `${id("old")}@example.test`, b = `${id("old")}@example.test`, c = `${id("old")}@example.test`;
  const field = await mk({ email: a }, { username: a });
  const inName = await mk({ username: b }, { username: b });
  const fine = await mk({ email: c }, { username: c, email: c });
  const clash = await mk({ username: c }, { username: c });
  const mine = new Set([field.id, inName.id, fine.id, clash.id]);
  const run = async (o) => { const r = await pe.linkResetEmails(pool, o); return { linked: r.linked.filter((x) => mine.has(x)).sort(), clash: r.clash.filter((x) => mine.has(x)) }; };
  const want = { linked: [field.id, inName.id].sort(), clash: [clash.id] };
  assert.deepEqual(await run({}), want);
  assert.equal(kc.users.get(field.sub).email, undefined);
  assert.deepEqual(await run({ apply: true }), want);
  assert.equal(kc.users.get(field.sub).email, a);
  assert.equal(kc.users.get(inName.sub).email, b);
  assert.equal((await one(`select email from account where id = $1`, [inName.id])).email, b);
  assert.deepEqual((await run({ apply: true })).linked, [], "safe to run again");
});
