// Site admin school page in tabs (Leroy, Dec 6 2026): classes (make, edit,
// disable), users (make, edit, password) and class membership. People still
// show as id + "Pat Q." only; making logins and passwords is web-only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { admin, _setAdminKeycloak } = await import("../src/admin.js");
const { createWebSession } = await import("../src/websession.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

// A Keycloak stand-in that remembers what it was asked to do.
const kc = { users: new Map(), calls: [] };
const fakeKc = {
  findUserByUsername: async (u) => [...kc.users.values()].find((x) => x.username === u) ?? null,
  findUserByEmail: async (e) => [...kc.users.values()].find((x) => x.email === e) ?? null,
  createUser: async (u) => { const id = randomUUID(); kc.users.set(id, { id, ...u }); kc.calls.push(["create", id]); return id; },
  deleteUser: async (id) => { kc.users.delete(id); kc.calls.push(["delete", id]); },
  setNames: async (id, names) => { Object.assign(kc.users.get(id) ?? {}, names); kc.calls.push(["names", id]); },
  setPassword: async (id, value, o) => kc.calls.push(["password", id, value, o.temporary]),
  sendPasswordEmail: async (id) => kc.calls.push(["email", id]),
  setPin: async (id, pin) => kc.calls.push(["pin", id, pin]),
  // Sign-in details: what the real loginDetails() returns, from the stored user.
  loginDetails: async (id) => {
    const u = kc.users.get(id);
    if (!u) return null;
    return { username: u.username, email: u.email ?? null, enabled: u.enabled !== false, email_verified: Boolean(u.emailVerified),
      required_actions: u.requiredActions ?? (u.password?.temporary ? ["UPDATE_PASSWORD"] : []), created_at: "2026-12-01T08:00:00.000Z",
      credentials: u.credentials ?? (u.password ? [{ type: "password", created_at: "2026-12-01T08:00:00.000Z" }] : []),
      identity_providers: u.identityProviders ?? [], sessions: u.sessions ?? 0, last_seen_at: u.lastSeen ?? null,
      locked_out: Boolean(u.lockedOut), failed_sign_ins: u.failures ?? 0, last_failed_at: u.lastFailure ?? null };
  },
};

before(async () => {
  await migrate({ log: () => {} });
  _setAdminKeycloak(fakeKc);
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setAdminKeycloak(null); server?.close(); await pool.end(); });

async function account({ admin = false } = {}) {
  return one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
    [randomUUID(), `tab${++n}-${Date.now()}@example.test`, admin]);
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf, account: acc };
}
/** A verified school with a teacher "Tess Hiddenname" and a pupil "Pia Hiddenname". */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Tab group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `Tab School ${n}`, `tab-${n}-${Date.now() % 100000}`]);
  const person = async (given, role) => {
    const acc = await account();
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Hiddenname') returning id`, [acc.id, g, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, s.id, role]);
    return id;
  };
  return { groupId: g, school: s, teacher: await person("Tess", "teacher"), pupil: await person("Pia", "pupil") };
}
const get = (path, who) => fetch(base + path, { headers: { cookie: who.cookie }, redirect: "manual" });
const post = (path, who, fields = {}) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...(Array.isArray(fields) ? fields : Object.entries(fields))]) });

test("the school page is in tabs; each tab shows only its own part", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const first = await (await get(page, me)).text();
  for (const label of ["School", "Data agreement", "Licences", "Apps", "Staff invitations", "Classes", "Users", "Class membership"]) {
    assert.match(first, new RegExp(`class="sa-tabs"[^]*>${label}</a>`));
  }
  assert.match(first, /aria-current="page" class="is-active">School</);
  assert.match(first, /<h2>Verification<\/h2>/);
  assert.doesNotMatch(first, /<h2>Licences<\/h2>/);
  const lic = await (await get(`${page}?tab=licences`, me)).text();
  assert.match(lic, /<h2>Licences<\/h2>/);
  assert.doesNotMatch(lic, /<h2>Verification<\/h2>/);
  // A change comes back to its own tab.
  const saved = await post(`${page}/details`, me, { website: "https://tab.example.sa", email_domain: "tab.example.sa" });
  assert.equal(saved.headers.get("location"), `${page}?tab=school&done=details`);
  // An unknown tab is the first one.
  assert.match(await (await get(`${page}?tab=nope`, me)).text(), /<h2>Verification<\/h2>/);
});

test("classes: make one (with a join code), edit it, disable it after a check, enable it again", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const made = await post(`${page}/classes`, me, { name: "Design 10A", code: "26-10A-DT", subject: "DT", year_group: "10", academic_year: "2026", join_policy: "approval" });
  assert.equal(made.status, 303);
  const c = await one(`select * from class where school_id = $1 and code = '26-10A-DT'`, [t.school.id]);
  assert.match(made.headers.get("location"), new RegExp(`tab=members&done=class_new&class=${c.id}`));
  assert.match(c.join_code, /^[A-Z0-9]{6}$/);
  assert.equal(c.year_group, 10);
  const list = await (await get(`${page}?tab=classes`, me)).text();
  assert.match(list, /26-10A-DT · Design 10A/);
  assert.match(list, new RegExp(c.join_code));
  // Same code twice is refused with a readable page, back on the classes tab.
  const dup = await post(`${page}/classes`, me, { name: "Again", code: "26-10A-DT" });
  assert.equal(dup.status, 409);
  assert.match(await dup.text(), new RegExp(`href="${page}\\?tab=classes"`));

  // The class page leads with the pupils' join link and a copy button (Leroy, Dec 6).
  const classPage = await (await get(`${page}/classes/${c.id}`, me)).text();
  const link = `/join/${c.join_code}`;
  assert.match(classPage, new RegExp(`Class link for pupils[^]*href="[^"]*${link}"[^]*data-copy="[^"]*${link}"`));
  assert.ok(classPage.indexOf("Class link for pupils") < classPage.indexOf("<h2>Details</h2>"));
  assert.match(classPage, /<script src="\/signup\/assets\/js\/copy\.js\?v=/);
  assert.match(list, new RegExp(`data-copy="[^"]*${link}"`));

  assert.equal((await post(`${page}/classes/${c.id}`, me, { name: "Design 10A (Mon)", code: "26-10A-DT", join_policy: "closed" })).status, 303);
  assert.match(await (await get(`${page}/classes/${c.id}`, me)).text(), /Joining is closed, so the link doesn&#39;t work/);
  assert.equal((await one(`select name, join_policy from class where id = $1`, [c.id])).join_policy, "closed");

  const ask = await post(`${page}/classes/${c.id}/status`, me, { status: "archived" });
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /Disable the class\?/);
  assert.equal((await one(`select status from class where id = $1`, [c.id])).status, "active");
  await post(`${page}/classes/${c.id}/status`, me, { status: "archived", confirm: "yes" });
  assert.equal((await one(`select status from class where id = $1`, [c.id])).status, "archived");
  assert.doesNotMatch(await (await get(`${page}?tab=classes`, me)).text(), /Design 10A/);
  assert.match(await (await get(`${page}?tab=classes&status=archived`, me)).text(), /Design 10A/);
  await post(`${page}/classes/${c.id}/status`, me, { status: "active" });
  assert.equal((await one(`select status from class where id = $1`, [c.id])).status, "active");

  // A class of another school can't be changed through this school's page.
  const other = await school();
  assert.equal((await post(`/admin/schools/${other.school.id}/classes/${c.id}`, me, { name: "Hijack" })).status, 404);
});

test("users: make a login, then change the name and password; names stay hidden and the audit keeps no names", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const login = `newteacher${n}@tab.example.sa`;
  const made = await post(`${page}/users`, me, { given_name: "Quinn", family_name: "Secretfamily", role: "teacher", login, password: "first-pass-1", temporary: "yes" });
  assert.equal(made.status, 303);
  const pid = made.headers.get("location").match(/users\/([0-9a-f-]{36})/)[1];
  const p = await one(`select p.*, a.email, a.keycloak_sub from person p join account a on a.id = p.account_id where p.id = $1`, [pid]);
  assert.equal(p.email, login);
  assert.equal((await one(`select status from membership where person_id = $1 and school_id = $2 and role = 'teacher'`, [pid, t.school.id])).status, "active");
  assert.equal(kc.users.get(p.keycloak_sub).password.temporary, true);
  const row = await one(`select * from audit_log where action = 'admin.person.create' order by id desc limit 1`);
  assert.equal(row.via_app, "ums-admin-web");
  assert.doesNotMatch(JSON.stringify(row), /Secretfamily|Quinn|first-pass|newteacher/);

  const userPage = await (await get(`${page}/users/${pid}`, me)).text();
  assert.match(userPage, /Quinn S\./);
  assert.doesNotMatch(userPage, /Secretfamily/);
  // The login itself shows on the person page and in the users list (Leroy, Dec 11 2026).
  assert.ok(userPage.includes(`<code>${login}</code>`));
  assert.match(userPage, /Signs in with<\/th><td>Email and password/);
  assert.match(userPage, /At their next sign-in they must<\/th><td>choose a new password/);
  const users = await (await get(`${page}?tab=users`, me)).text();
  assert.match(users, /Quinn S\./);
  assert.match(users, /Tess H\./);
  assert.doesNotMatch(users, /Hiddenname|Secretfamily/);
  assert.ok(users.includes(`Email: <code>${login}</code>`));

  // The same login can't be made twice.
  const again = await post(`${page}/users`, me, { given_name: "Q", family_name: "S", role: "teacher", login, password: "first-pass-1" });
  assert.equal(again.status, 409);

  // Names: blank keeps a part; Keycloak follows.
  await post(`${page}/users/${pid}/names`, me, { given_name: "", family_name: "Newfamily" });
  const after = await one(`select given_name, family_name from person where id = $1`, [pid]);
  assert.deepEqual([after.given_name, after.family_name], ["Quinn", "Newfamily"]);
  assert.equal(kc.users.get(p.keycloak_sub).lastName, "Newfamily");

  // Passwords: typed (temporary), and an email after a check.
  assert.equal((await post(`${page}/users/${pid}/password`, me, { method: "set", password: "short" })).status, 400);
  await post(`${page}/users/${pid}/password`, me, { method: "set", password: "second-pass-2", temporary: "yes" });
  assert.deepEqual(kc.calls.at(-1), ["password", p.keycloak_sub, "second-pass-2", true]);
  assert.match(await (await post(`${page}/users/${pid}/password`, me, { method: "email" })).text(), /Email a password link\?/);
  assert.notEqual(kc.calls.at(-1)[0], "email");
  await post(`${page}/users/${pid}/password`, me, { method: "email", confirm: "yes" });
  assert.deepEqual(kc.calls.at(-1), ["email", p.keycloak_sub]);
  const pw = await one(`select * from audit_log where action = 'admin.person.password' order by id desc limit 1`);
  assert.doesNotMatch(JSON.stringify(pw), /second-pass/);

  // A pupil-card pupil gets a new PIN, shown once.
  const pinAcc = await one(`insert into account (keycloak_sub, username) values ($1,$2) returning *`, [randomUUID(), `${t.school.short_code}.pc${n}`]);
  const pinPupil = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Pin','Pupil') returning id`, [pinAcc.id, t.groupId])).id;
  const pin = await post(`${page}/users/${pinPupil}/password`, me, { method: "pin", confirm: "yes" });
  const html = await pin.text();
  assert.match(html, /New PIN/);
  assert.match(html, new RegExp(kc.calls.at(-1)[2]));

  // Switching a login off asks first.
  assert.match(await (await post(`${page}/users/${pid}/login`, me, { account_id: p.account_id, status: "suspended" })).text(), /Switch the login off\?/);
});

test("sign-in details: method, login, Keycloak state; the right password help; reads audited without the login", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const mk = async (fields, kcUser) => {
    const sub = randomUUID();
    if (kcUser) kc.users.set(sub, { id: sub, ...kcUser });
    const acc = await one(`insert into account (keycloak_sub, email, username) values ($1,$2,$3) returning *`, [sub, fields.email ?? null, fields.username ?? null]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Sig','Hiddenname') returning id`, [acc.id, t.groupId])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [id, t.school.id]);
    return id;
  };
  // An email login with Google linked, an unconfirmed email, an open session and wrong passwords.
  const email = `sig${n}@tab.example.sa`;
  const a1 = await mk({ email }, { username: email, email, emailVerified: false, password: { value: "x" }, identityProviders: ["google"],
    sessions: 2, lastSeen: "2026-12-10T09:30:00.000Z", failures: 3, lastFailure: "2026-12-10T09:00:00.000Z", lockedOut: true });
  const h1 = await (await get(`${page}/users/${a1}`, me)).text();
  assert.match(h1, /Signs in with<\/th><td>Email and password; Google/);
  assert.match(h1, new RegExp(`<code>${email}</code> · <strong>not confirmed</strong>`));
  assert.match(h1, /2 sessions, last active 2026-12-10 09:30 UTC/);
  assert.match(h1, /3, last 2026-12-10 09:00 UTC · <strong>locked out for now<\/strong>/);
  assert.match(h1, /Email a password link/);
  assert.doesNotMatch(h1, /Make a new PIN/);

  // A pupil who joined by class link: username and password, so no PIN button.
  const a2 = await mk({ username: `joiner${n}` }, { username: `joiner${n}`, password: { value: "x" } });
  const h2 = await (await get(`${page}/users/${a2}`, me)).text();
  assert.match(h2, /Signs in with<\/th><td>Username and password/);
  assert.ok(h2.includes(`<code>joiner${n}</code>`));
  assert.doesNotMatch(h2, /Make a new PIN|Email a password link/);

  // A pupil-card pupil: PIN credential, PIN button.
  const card = `${t.school.short_code}.c${n}`;
  const a3 = await mk({ username: card }, { username: card, credentials: [{ type: "pupil-pin", created_at: null }] });
  const h3 = await (await get(`${page}/users/${a3}`, me)).text();
  assert.match(h3, /Signs in with<\/th><td>Pupil card \(username and PIN\)/);
  assert.match(h3, /Make a new PIN/);

  // No Keycloak user at all, and a login with no way to sign in.
  const a4 = await mk({ username: `ghost${n}` }, null);
  assert.match(await (await get(`${page}/users/${a4}`, me)).text(), /Keycloak has no user for this login/);
  const a5 = await mk({ username: `nopass${n}` }, { username: `nopass${n}` });
  assert.match(await (await get(`${page}/users/${a5}`, me)).text(), /No way to sign in yet/);

  // The users list says how each signs in, with the login.
  const list = await (await get(`${page}?tab=users`, me)).text();
  assert.ok(list.includes(`Username: <code>joiner${n}</code>`));
  assert.ok(list.includes(`Pupil card: <code>${card}</code>`));

  // Each read is audited, and the audit row holds no login.
  const row = await one(`select * from audit_log where action = 'admin.read.person_login' and target_id = $1 order by id desc limit 1`, [a1]);
  assert.equal(row.via_app, "ums-admin-web");
  assert.ok(!JSON.stringify(row).includes(email));
  const rows = await one(`select * from audit_log where action = 'admin.read.person_logins' order by id desc limit 1`);
  assert.doesNotMatch(JSON.stringify(rows), /joiner|@/);
});

test("class membership: add ticked pupils, see who is in the class, take one out after a check", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  await post(`${page}/classes`, me, { name: "Members class", code: `MC${n}` });
  const c = await one(`select id from class where school_id = $1 and code = $2`, [t.school.id, `MC${n}`]);
  const empty = await (await get(`${page}?tab=members&class=${c.id}&role=pupil`, me)).text();
  assert.match(empty, /Pia H\./);
  assert.match(empty, new RegExp(`name="person" value="${t.pupil}"`));

  const added = await post(`${page}/members/add`, me, [["class_id", c.id], ["role", "pupil"], ["person", t.pupil]]);
  assert.equal(added.status, 303);
  await post(`${page}/members/add`, me, [["class_id", c.id], ["role", "teacher"], ["person", t.teacher]]);
  const full = await (await get(`${page}?tab=members&class=${c.id}`, me)).text();
  assert.match(full, /<h4>Teachers<\/h4>[^]*Tess H\.[^]*<h4>Pupils<\/h4>[^]*Pia H\./);
  assert.doesNotMatch(full, new RegExp(`name="person" value="${t.pupil}"`));   // not offered again
  const overview = await (await get(`${page}?tab=members`, me)).text();
  assert.match(overview, /Members class/);

  const ask = await post(`${page}/members/remove`, me, { class_id: c.id, person_id: t.pupil, role: "pupil" });
  assert.match(await ask.text(), /Take them out of the class\?/);
  await post(`${page}/members/remove`, me, { class_id: c.id, person_id: t.pupil, role: "pupil", confirm: "yes" });
  assert.equal((await one(`select status from class_member where class_id = $1 and person_id = $2`, [c.id, t.pupil])).status, "left");
});

test("making logins, passwords and sign-in details have no /v1/admin route, so the Claude connector can't reach it", () => {
  const routes = admin.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.ok(routes.includes("get /classes/:id"));
  assert.ok(!routes.includes("post /people"));
  assert.ok(!routes.some((r) => /password|names|login/.test(r)));
});
