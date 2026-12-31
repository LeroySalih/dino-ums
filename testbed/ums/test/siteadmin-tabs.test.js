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
const { admin, adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { _setInstallation, readInstallation } = await import("../src/installation.js");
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

test("the school page is in tabs, listed in the left menu; each tab shows only its own part", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const first = await (await get(page, me)).text();
  const menu = first.slice(first.indexOf('<aside class="adm-side">'), first.indexOf("</aside>"));
  for (const [key, label] of [["school", "School"], ["agreement", "Data agreement"], ["licences", "Licences"], ["apps", "Apps"], ["staff", "Staff invitations"],
    ["classes", "Classes"], ["users", "Users"], ["members", "Class membership"]]) {
    assert.match(menu, new RegExp(`<ul class="adm-sub"[^]*<a href="${page}\\?tab=${key}"[^>]*>${label}</a>`));
  }
  assert.match(menu, new RegExp(`<a href="${page}\\?tab=school" aria-current="page" class="is-active">School<`));
  assert.match(menu, /<p class="adm-sub-h">Tab School \d+<\/p>/, "the school's name heads its tabs");
  assert.match(menu, /<a class="adm-item is-active" href="\/admin">/, "under Schools");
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
  // A new class goes straight on to "import pupils from another class" (Leroy, Dec 11).
  assert.equal(made.headers.get("location"), `${page}/classes/${c.id}/import?done=class_new`);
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
  assert.ok(userPage.includes(`<a href="mailto:${login}">${login}</a>`));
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
  const mk = async (fields, kcUser, role = "pupil") => {
    const sub = randomUUID();
    if (kcUser) kc.users.set(sub, { id: sub, ...kcUser });
    const acc = await one(`insert into account (keycloak_sub, email, username) values ($1,$2,$3) returning *`, [sub, fields.email ?? null, fields.username ?? null]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Sig','Hiddenname') returning id`, [acc.id, t.groupId])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, t.school.id, role]);
    return id;
  };
  // An email login with Google linked, an unconfirmed email, an open session and wrong passwords.
  const email = `sig${n}@tab.example.sa`;
  const a1 = await mk({ email }, { username: email, email, emailVerified: false, password: { value: "x" }, identityProviders: ["google"],
    sessions: 2, lastSeen: "2026-12-10T09:30:00.000Z", failures: 3, lastFailure: "2026-12-10T09:00:00.000Z", lockedOut: true }, "teacher");
  const h1 = await (await get(`${page}/users/${a1}`, me)).text();
  assert.match(h1, /Signs in with<\/th><td>Email and password; Google/);
  assert.ok(h1.includes(`<a href="mailto:${email}">${email}</a> · <strong>not confirmed</strong>`));
  assert.match(h1, /2 sessions, last active 2026-12-10 09:30 UTC/);
  assert.match(h1, /3, last 2026-12-10 09:00 UTC · <strong>locked out for now<\/strong>/);
  assert.match(h1, /Email a password link/);
  assert.doesNotMatch(h1, /Make a new PIN/);

  // A pupil who joined by class link: username and password, so no PIN button. A pupil's login never shows.
  const a2 = await mk({ username: `joiner${n}` }, { username: `joiner${n}`, password: { value: "x" } });
  const h2 = await (await get(`${page}/users/${a2}`, me)).text();
  assert.match(h2, /Signs in with<\/th><td>Username and password/);
  assert.ok(!h2.includes(`joiner${n}`));
  assert.match(h2, /<th scope="row">Login<\/th><td>a username \(shown for staff only/);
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

  assert.ok(!h3.includes(card));

  // A staff member with a username login shows it.
  const a6 = await mk({ username: `techie${n}` }, { username: `techie${n}`, password: { value: "x" } }, "technician");
  assert.ok((await (await get(`${page}/users/${a6}`, me)).text()).includes(`<code>techie${n}</code>`));

  // The users list says how each signs in, with the login for staff only.
  const list = await (await get(`${page}?tab=users`, me)).text();
  assert.ok(list.includes(`Email: <code>${email}</code>`));
  assert.ok(list.includes(`Username: <code>techie${n}</code>`));
  assert.ok(!list.includes(`joiner${n}`) && !list.includes(card));
  assert.match(list, /<td>Pupil card<\/td>/);

  // Each read is audited, and the audit row holds no login.
  const row = await one(`select * from audit_log where action = 'admin.read.person_login' and target_id = $1 order by id desc limit 1`, [a1]);
  assert.equal(row.via_app, "ums-admin-web");
  assert.ok(!JSON.stringify(row).includes(email));
  const rows = await one(`select * from audit_log where action = 'admin.read.person_logins' order by id desc limit 1`);
  assert.doesNotMatch(JSON.stringify(rows), /joiner|techie|@/);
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
  // Choosing a class is a text filter over the table, not a dropdown; without scripts it filters on the server.
  assert.match(overview, /id="m_q" name="q" type="search"[^>]*data-filter-rows="sa-member-classes"/);
  assert.doesNotMatch(overview, /<select[^>]*name="class"/);
  assert.match(await (await get(`${page}?tab=members&q=mc${n}`, me)).text(), /Members class/);
  assert.match(await (await get(`${page}?tab=members&q=nothing-like-it`, me)).text(), /No classes match "nothing-like-it"/);
  assert.match(full, new RegExp(`<a href="${page}\\?tab=members">Choose another class</a>`));

  const ask = await post(`${page}/members/remove`, me, { class_id: c.id, person_id: t.pupil, role: "pupil" });
  assert.match(await ask.text(), /Take them out of the class\?/);
  await post(`${page}/members/remove`, me, { class_id: c.id, person_id: t.pupil, role: "pupil", confirm: "yes" });
  assert.equal((await one(`select status from class_member where class_id = $1 and person_id = $2`, [c.id, t.pupil])).status, "left");
});

test("making logins, names, PINs and sign-in details have no /v1/admin route; password resets have one", () => {
  const routes = admin.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
  assert.ok(routes.includes("get /classes/:id"));
  assert.ok(!routes.includes("post /people"));
  // Leroy, Dec 12 2026: the Claude connector may reset passwords (email link or set), never PINs.
  assert.deepEqual(routes.filter((r) => /password/.test(r)), ["post /people/:id/password"]);
  assert.ok(!routes.some((r) => /names|login|staff.?email|pin/.test(r)));
});

test("connector password reset: email or set, never a PIN; answers id + short name only; audited without the password", async () => {
  const t = await school();
  const me = await account({ admin: true });
  const run = (pid, body) => adminOp("admin.person.reset_password", { accountId: me.id, via: "ums-admin", params: { id: pid }, body });
  const p = await one(`select a.keycloak_sub, a.email from person pe join account a on a.id = pe.account_id where pe.id = $1`, [t.teacher]);

  const set = await run(t.teacher, { method: "set", password: "bisak-pass-9", temporary: false });
  assert.deepEqual(set, { person: { person_id: t.teacher, name: "Tess H." }, ok: true, method: "set", temporary: false });
  assert.deepEqual(kc.calls.at(-1), ["password", p.keycloak_sub, "bisak-pass-9", false]);
  // temporary defaults to true, as on the web page.
  assert.equal((await run(t.teacher, { method: "set", password: "bisak-pass-9" })).temporary, true);
  const sent = await run(t.teacher, { method: "email" });
  assert.equal(sent.method, "email");
  assert.deepEqual(kc.calls.at(-1), ["email", p.keycloak_sub]);
  for (const r of [set, sent]) assert.doesNotMatch(JSON.stringify(r), new RegExp(`Hiddenname|bisak-pass|${p.email}|${p.keycloak_sub}`));

  const rows = (await pool.query(`select * from audit_log where action = 'admin.person.reset_password' and target_id = $1 order by id`, [t.teacher])).rows;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.via_app === "ums-admin" && r.outcome === "ok"));
  assert.doesNotMatch(JSON.stringify(rows), /bisak-pass|Hiddenname/);

  // No PINs, no short or too-long passwords, not your own login, not a site admin's password.
  await assert.rejects(run(t.pupil, { method: "pin" }), (e) => e.status === 400);
  await assert.rejects(run(t.teacher, { method: "set", password: "short" }), (e) => e.status === 400);
  await assert.rejects(run(t.teacher, { method: "set", password: "x".repeat(129) }), (e) => e.status === 400);
  const mine = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Me','Admin') returning id`, [me.id, t.groupId])).id;
  await assert.rejects(run(mine, { method: "set", password: "bisak-pass-9" }), (e) => e.code === "self");
  const other = await account({ admin: true });
  const otherP = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Other','Admin') returning id`, [other.id, t.groupId])).id;
  await assert.rejects(run(otherP, { method: "set", password: "bisak-pass-9" }), (e) => e.code === "platform_admin");
  assert.equal((await run(otherP, { method: "email" })).method, "email");
  const refused = await one(`select * from audit_log where action = 'admin.person.reset_password' and outcome = 'refused' order by id desc limit 1`);
  assert.doesNotMatch(JSON.stringify(refused), /bisak-pass/);
});

test("user page shows a staff member's email, never a pupil's or a guardian's; the audit keeps no email", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const emailOf = async (pid) => (await one(`select a.email from person p join account a on a.id = p.account_id where p.id = $1`, [pid])).email;

  const teacherEmail = await emailOf(t.teacher);
  const teacherPage = await (await get(`${page}/users/${t.teacher}`, me)).text();
  assert.ok(teacherPage.includes(`<th scope="row">Email</th><td><a href="mailto:${teacherEmail}">${teacherEmail}</a>`));
  assert.doesNotMatch(teacherPage, /Hiddenname/);
  const row = await one(`select * from audit_log where action = 'admin.read.person_login' and target_id = $1 order by id desc limit 1`, [t.teacher]);
  assert.equal(row.via_app, "ums-admin-web");
  assert.equal(row.after.shown, true);
  assert.ok(!JSON.stringify(row).includes(teacherEmail));

  // A pupil with an email login: no email shown.
  const pupilEmail = await emailOf(t.pupil);
  const pupilPage = await (await get(`${page}/users/${t.pupil}`, me)).text();
  assert.match(pupilPage, /Pia H\./);
  assert.ok(!pupilPage.includes(pupilEmail));
  assert.doesNotMatch(pupilPage, /Email: /);
  assert.equal((await one(`select after from audit_log where action = 'admin.read.person_login' and target_id = $1 order by id desc limit 1`, [t.pupil])).after.shown, false);

  // Technicians and school admins count as staff; a role that has ended does not.
  for (const role of ["technician", "school_admin"]) {
    const acc = await account();
    const pid = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Sam','Hiddenname') returning id`, [acc.id, t.groupId])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pid, t.school.id, role]);
    assert.ok((await (await get(`${page}/users/${pid}`, me)).text()).includes(acc.email), role);
    await pool.query(`update membership set status = 'left', ended_at = now() where person_id = $1`, [pid]);
    assert.ok(!(await (await get(`${page}/users/${pid}`, me)).text()).includes(acc.email), `${role} who left`);
  }

  // A guardian (no school role) is not staff.
  const gAcc = await account();
  const guardian = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Gil','Hiddenname') returning id`, [gAcc.id, t.groupId])).id;
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [guardian, t.pupil]);
  assert.ok(!(await (await get(`${page}/users/${guardian}`, me)).text()).includes(gAcc.email));

  // The everything-about-this-person page stays as it was: no emails.
  assert.ok(!(await (await get(`/admin/people/${t.teacher}`, me)).text()).includes(teacherEmail));
});

test("classes tab: a text filter over name, code and subject, not a Show dropdown; disabled classes behind a tick", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const mk = (code, name, subject, status = "active") => pool.query(
    `insert into class (school_id, group_id, code, name, subject, status) values ($1,$2,$3,$4,$5,$6)`, [t.school.id, t.groupId, code, name, subject, status]);
  await mk("26-10-DT", "Design 10", "Design Technology");
  await mk("26-11-CS", "Computing 11", "Computer Science");
  await mk("25-10-DT", "Old Design 10", "Design Technology", "archived");
  const all = await (await get(`${page}?tab=classes`, me)).text();
  assert.doesNotMatch(all, /id="cl_status"|Active classes<\/option>/);
  assert.match(all, /<input[^>]*name="q"[^>]*data-filter-rows="sa-class-rows"/);
  assert.match(all, /<script src="\/signup\/assets\/js\/table-filter\.js\?v=/);
  assert.match(all, /data-label="26-10-DT Design 10 Design Technology"/);
  assert.match(all, /26-11-CS/);
  assert.doesNotMatch(all, /25-10-DT/);
  assert.match(all, /Make a class/);
  // Without scripts the form filters on the server: by subject, code or name, any case.
  const dt = await (await get(`${page}?tab=classes&q=design+tech`, me)).text();
  assert.match(dt, /26-10-DT/);
  assert.doesNotMatch(dt, /26-11-CS/);
  assert.match(await (await get(`${page}?tab=classes&q=11-cs`, me)).text(), /26-11-CS/);
  assert.match(await (await get(`${page}?tab=classes&q=%25`, me)).text(), /No classes match/);
  // Disabled classes come back with the tick, marked Disabled, with no Import button.
  const withOff = await (await get(`${page}?tab=classes&q=DT&disabled=yes`, me)).text();
  assert.match(withOff, /25-10-DT[^]*Disabled/);
  assert.match(withOff, /26-10-DT/);
  assert.match(withOff, /name="disabled" value="yes" checked/);
});

test("import pupils from another class: preview who comes over, confirm, skip people already in it or gone, one audit row", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const person = async (given, role, status = "active") => {
    const acc = await account();
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,'Hiddenname') returning id`, [acc.id, t.groupId, given])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,$4)`, [id, t.school.id, role, status]);
    return id;
  };
  const [ana, ben, gone] = [await person("Ana", "pupil"), await person("Ben", "pupil"), await person("Gil", "pupil", "left")];
  const cls = async (code, status = "active") => (await one(
    `insert into class (school_id, group_id, code, name, status) values ($1,$2,$3,$3,$4) returning id`, [t.school.id, t.groupId, code, status])).id;
  const old = await cls("25-10-DT", "archived");
  const put = (c, p, role, status = "active") => pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,$4)`, [c, p, role, status]);
  for (const p of [t.pupil, ana, ben, gone]) await put(old, p, "pupil");
  await put(old, t.teacher, "teacher");

  // Make the new class: on to the import page, which offers last year's (disabled) class.
  const made = await post(`${page}/classes`, me, { name: "Design 11", code: "26-11-DT" });
  const target = made.headers.get("location").match(/classes\/([0-9a-f-]{36})\/import/)[1];
  await put(target, ana, "pupil");
  const form = await (await get(made.headers.get("location"), me)).text();
  assert.match(form, /Class made\./);
  // The class is chosen from a table with a find-as-you-type box, never a dropdown.
  assert.match(form, /<input class="kp-input" id="imp_q" type="search"[^>]*data-filter-rows="sa-import-from"/);
  assert.doesNotMatch(form, /<select[^>]*name="from_class_id"/);
  assert.match(form, new RegExp(`<tr data-label="25-10-DT 25-10-DT"><td><label class="kp-check"><input class="kp-checkbox" type="radio" name="from_class_id" value="${old}" required><span>25-10-DT \\(disabled\\)</span></label></td><td>4</td><td>1</td></tr>`));
  assert.match(form, /Skip this/);
  // Row actions are 32x32 icon buttons; the words stay as tooltip and screen reader name.
  const classesTab = await (await get(`${page}?tab=classes`, me)).text();
  assert.match(classesTab, new RegExp(`<a class="kp-btn kp-secondary sa-icon-btn" href="${page}/classes/${target}/import" aria-label="Import pupils into [^"]+" title="Import pupils"><svg class="sa-icon"[^>]*aria-hidden="true"`));
  assert.match(classesTab, new RegExp(`href="${page}/classes/${target}" aria-label="Edit [^"]+" title="Edit"><svg`));
  assert.match(classesTab, /aria-label="Members of [^"]+" title="Members"><svg/);
  assert.match(classesTab, /data-copy="[^"]+"[^>]*aria-label="Copy link" title="Copy link" hidden><svg/);
  assert.doesNotMatch(classesTab, /sa-small-btn[^>]*>(Edit|Members|Import pupils|Copy link)</);

  // The check page lists who comes over (short names only) and what is skipped; nothing changes yet.
  const ask = await post(`${page}/classes/${target}/import`, me, { from_class_id: old });
  assert.equal(ask.status, 200);
  const html = await ask.text();
  assert.match(html, /Import into 26-11-DT · Design 11\?/);
  assert.match(html, /2 pupils\./);
  assert.match(html, /Pupils: Ben H\., Pia H\.</);
  assert.match(html, /Skipped: 1 person already in 26-11-DT · Design 11; 1 person no longer at the school/);
  assert.doesNotMatch(html, /Hiddenname|Gil|Tess/);
  assert.equal((await one(`select count(*)::int as n from class_member where class_id = $1`, [target])).n, 1);

  const done = await post(`${page}/classes/${target}/import`, me, { from_class_id: old, confirm: "yes" });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), `${page}?tab=members&done=imported&added=2&class=${target}`);
  assert.match(await (await get(done.headers.get("location"), me)).text(), /Imported: 2 people added to the class\./);
  const rows = (await pool.query(`select person_id, role from class_member where class_id = $1 and status = 'active' order by person_id`, [target])).rows;
  assert.deepEqual(rows.map((r) => r.person_id).sort(), [t.pupil, ana, ben].sort());
  assert.ok(rows.every((r) => r.role === "pupil"));
  // Still in the old class too.
  assert.equal((await one(`select count(*)::int as n from class_member where class_id = $1 and status = 'active'`, [old])).n, 5);
  const a = await one(`select * from audit_log where action = 'admin.class.import_members' order by id desc limit 1`);
  assert.equal(a.via_app, "ums-admin-web");
  assert.equal(a.target_id, target);
  assert.equal(a.after.added, 2);
  assert.equal(a.after.from_class_id, old);
  assert.equal(a.after.skipped_already_in, 1);
  assert.equal(a.after.skipped_not_at_school, 1);
  assert.doesNotMatch(JSON.stringify(a), /Hiddenname|Ben|Pia/);

  // Again: nobody new. With teachers ticked: just the teacher.
  assert.match(await (await post(`${page}/classes/${target}/import`, me, { from_class_id: old })).text(), /Nobody to import/);
  await post(`${page}/classes/${target}/import`, me, { from_class_id: old, teachers: "yes", confirm: "yes" });
  assert.equal((await one(`select role from class_member where class_id = $1 and person_id = $2`, [target, t.teacher])).role, "teacher");

  // Not from itself, not from another school's class, not into a disabled class.
  assert.equal((await post(`${page}/classes/${target}/import`, me, { from_class_id: target, confirm: "yes" })).status, 400);
  const other = await school();
  const theirs = (await one(`insert into class (school_id, group_id, code, name) values ($1,$2,'X','X') returning id`, [other.school.id, other.groupId])).id;
  assert.equal((await post(`${page}/classes/${target}/import`, me, { from_class_id: theirs, confirm: "yes" })).status, 409);
  assert.equal((await post(`${page}/classes/${old}/import`, me, { from_class_id: target, confirm: "yes" })).status, 409);
  // A non-admin can't.
  const nobody = await session(await account());
  assert.equal((await post(`${page}/classes/${target}/import`, nobody, { from_class_id: old, confirm: "yes" })).status, 403);
});

test("users: filter by part of an email or username, here and on Find people; the audit keeps no email", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const email = (await one(`select acc.email from person p join account acc on acc.id = p.account_id where p.id = $1`, [t.teacher])).email;
  const part = email.split("@")[0].toUpperCase();   // any case, any part

  const tab = await (await get(`${page}?tab=users&email=${encodeURIComponent(part)}`, me)).text();
  assert.match(tab, /id="u_email" name="email" type="search"/);
  assert.match(tab, /Tess H\./);
  assert.doesNotMatch(tab, /Pia H\./);
  assert.match(await (await get(`${page}?tab=users&email=zz-nobody-has-this`, me)).text(), /Nobody found/);
  assert.match(await (await get(`${page}?tab=users&email=ab`, me)).text(), /at least 3 characters/);

  const all = await (await get(`/admin/people?email=${encodeURIComponent(part)}`, me)).text();
  assert.match(all, /Tess H\./);
  assert.doesNotMatch(all, /Pia H\./);

  const rows = (await pool.query(`select after from audit_log where actor_account_id = $1 and action = 'admin.read.people_by_login'`, [me.account.id])).rows;
  assert.ok(rows.length >= 3);
  for (const r of rows) {
    assert.equal(r.after.login_filter, true);
    assert.doesNotMatch(JSON.stringify(r.after), new RegExp(part, "i"));
  }
});

test("class membership: one box finds people to add by first name, family name or email; the audit keeps no text", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  await post(`${page}/classes`, me, { name: "Find class", code: `FC${n}` });
  const c = await one(`select id from class where school_id = $1 and code = $2`, [t.school.id, `FC${n}`]);
  // A second pupil with another family name and an email with an underscore.
  const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `odd_one${n}@example.test`]);
  const other = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Omar','Zedwick') returning id`, [acc.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [other, t.school.id]);
  const find = async (text) => (await get(`${page}?tab=members&class=${c.id}&role=pupil&find=${encodeURIComponent(text)}`, me)).text();

  const form = await find("");
  assert.match(form, /First name, family name or email<\/label><input class="kp-input" id="m_first" name="find"/);
  assert.match(form, new RegExp(`value="${t.pupil}"`));
  assert.match(form, new RegExp(`value="${other}"`));
  for (const [text, who, not] of [["pi", t.pupil, other], ["ZED", other, t.pupil], ["hiddenname", t.pupil, other], [`odd_one${n}`, other, t.pupil]]) {
    const html = await find(text);
    assert.match(html, new RegExp(`name="person" value="${who}"`), text);
    assert.doesNotMatch(html, new RegExp(`name="person" value="${not}"`), text);
  }
  assert.doesNotMatch(await find("o_d"), new RegExp(`value="${other}"`));   // _ is not a wildcard in names
  const byFamily = await find("Zedwick");   // family names still never shown, only typed back into the box
  assert.match(byFamily, /Omar Z\./);
  assert.equal((byFamily.match(/Zedwick/g) ?? []).length, 1);
  assert.match(byFamily, /value="Zedwick"/);

  // Staff show their email; pupils show the short id, never their email.
  const teachers = await (await get(`${page}?tab=members&class=${c.id}&role=teacher`, me)).text();
  const tEmail = (await one(`select acc.email from person p join account acc on acc.id = p.account_id where p.id = $1`, [t.teacher])).email;
  assert.match(teachers, new RegExp(`Email or id</th>[^]*Tess H\\.</td><td><span class="sa-link">${tEmail.replace(/[.]/g, "\\.")}</span>`));
  assert.doesNotMatch(form, /odd_one/);
  assert.match(form, new RegExp(`Omar Z\\.</td><td><code>${other.slice(0, 8)}</code></td><td>None</td>`));
  // Pupils are told apart by the classes they are in now.
  const elsewhere = await one(`insert into class (school_id, group_id, code, name) values ($1,$2,$3,'Elsewhere') returning id`, [t.school.id, t.groupId, `EW${n}`]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [elsewhere.id, other]);
  assert.match(await find("omar"), new RegExp(`Omar Z\\.</td><td><code>${other.slice(0, 8)}</code></td><td>EW${n} · Elsewhere</td>`));

  const rows = (await pool.query(`select after from audit_log where actor_account_id = $1 and action = 'admin.read.people_search'`, [me.account.id])).rows;
  assert.ok(rows.length >= 5);
  for (const r of rows) assert.doesNotMatch(JSON.stringify(r.after), /zed|odd_one|hiddenname/i);
});

test("the Settings and breach contact tab shows the school's settings and its breach contact's addresses, read-only (GDPR day 3)", async () => {
  const t = await school();
  await pool.query(`update school set pupil_rankings = true, breach_contact_person_id = $2, breach_contact_email = 'dpo@tab.example.sa' where id = $1`, [t.school.id, t.teacher]);
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const html = await (await get(`${page}?tab=settings`, me)).text();
  assert.match(html, /<a href="[^"]*\?tab=settings"[^>]*>Settings and breach contact<\/a>/);
  assert.match(html, /Rankings: <strong>on<\/strong>/);
  assert.match(html, /Leaderboards: <strong>off<\/strong>/);
  assert.match(html, /Parent access: <strong>on<\/strong>/);
  assert.match(html, /<dd>Tess H\.?<\/dd>/);
  assert.match(html, /mailto:dpo@tab\.example\.sa/);
  assert.doesNotMatch(html, /<form[^>]*action="[^"]*settings/, "site admin can't change them");
});

test("a pupil can be made with no name; their objection to totals is saved; the UK page has no pilot form (design rules 2, 11, 25)", async () => {
  const boss = await session(await account({ admin: true })), s = (await school()).school ?? null;
  const id = s?.id ?? (await one(`select id from school order by created_at desc limit 1`)).id;
  const r = await adminOp("admin.person.create", { accountId: boss.account.id, body: { school_id: id, role: "pupil", login: `nameless${++n}${Date.now() % 1e6}`, password: "long-enough-1" } });
  const p = await one(`select p.id, p.given_name, a.display_name from person p join account a on a.id = p.account_id where p.id = $1`, [r.person.id ?? r.person.person_id]);
  assert.deepEqual([p.given_name, p.display_name], [null, null]);
  const open = async (path) => (await fetch(base + path, { headers: { cookie: boss.cookie } })).text();
  assert.match(await open(`/admin/people/${p.id}`), /Leave them out of totals/);
  const res = await fetch(`${base}/admin/people/${p.id}/totals`, { method: "POST", redirect: "manual", headers: { cookie: boss.cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: boss.csrf, objects: "yes" }) });
  assert.equal(res.status, 303);
  assert.match(await open(`/admin/people/${p.id}?done=totals_out`), /They no longer object/);

  assert.match(await open(`/admin/schools/${id}?tab=school`), /Pilot or school-wide/);
  const was = _setInstallation({ ...readInstallation({ UMS_INSTALLATION: "uk", UMS_HOSTING_REGION: "GB", UMS_BACKUP_REGION: "GB" }), school: true, teacher: true });
  try {
    const uk = await open(`/admin/schools/${id}?tab=school`);
    assert.match(uk, /Archive the school/);
    assert.doesNotMatch(uk, /Pilot or school-wide/);
  } finally { _setInstallation(was); }
});

test("a login used outside the school group: Claude can only email a link; the site admin pages need a tick, and work for someone with no other way", async () => {
  const t = await school();
  const me = await account({ admin: true }), web = await session(me);
  const acc = (await one(`select account_id as id from person where id = $1`, [t.pupil])).id;
  const other = (await one(`insert into "group" (kind, name, country_code) values ('school','Elsewhere','GB') returning id`)).id;
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [acc, other]);
  const claude = (body) => adminOp("admin.person.reset_password", { accountId: me.id, via: "ums-admin", params: { id: t.pupil }, body });
  const url = `/admin/schools/${t.school.id}/users/${t.pupil}`;

  for (const [email, says] of [[`own${n}@tab.example.sa`, /Forgot your password/], [null, /no other way to reset it/]]) {
    await pool.query(`update account set email = $2, username = $3 where id = $1`, [acc, email, `else${n}`]);
    const calls = kc.calls.length;
    await assert.rejects(claude({ method: "set", password: "long-pass-77", checked: true }), (e) => e.code === "used_elsewhere" && says.test(e.message) && /site admin pages/.test(e.message));
    const html = await (await get(url, web)).text();
    assert.match(html, /also used outside this school or class/);
    assert.match(html, /name="checked" value="yes" required/);
    assert.equal((await post(`${url}/password`, web, { method: "set", password: "long-pass-77" })).status, 409, "no tick");
    assert.equal((await post(`${url}/password`, web, { method: "pin", confirm: "yes" })).status, 409, "no tick");
    assert.equal(kc.calls.length, calls, "nothing changed");
    if (email) assert.equal((await claude({ method: "email" })).ok, true);
    assert.equal((await post(`${url}/password`, web, { method: "set", password: "long-pass-77", checked: "yes" })).status, 303);
    assert.equal(kc.calls.at(-1)[2], "long-pass-77");
    assert.equal((await one(`select after->>'checked' as c from audit_log where action = 'admin.person.password' and outcome = 'ok' order by id desc limit 1`)).c, "true");
  }
  assert.doesNotMatch(await (await get(`/admin/schools/${t.school.id}/users/${t.teacher}`, web)).text(), /name="checked"/, "a login used only here has no box");
});
