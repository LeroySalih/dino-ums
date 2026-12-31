// A school that has the app off (Dec 30 2026; src/appschools.js), through the real server with a stand-in
// Keycloak: in a trust, someone let in through one school hears nothing about the people of another where the
// app is off, also with a context token from before the switch-off. Everything is back, with the same ids, when it is on again.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");
process.env.UMS_KEY_FILE = join(mkdtempSync(join(tmpdir(), "ums-key-")), "key.json");
const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { signingKey } = await import("../src/keys.js");
const { capsFor } = await import("../src/caps.js");
const { setSchoolApp } = await import("../src/agreements.js");
const { schoolFlowsOn } = await import("./flows.mjs");

const APP = `ao${Date.now().toString(36)}`, tag = APP;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
let kc, kcUrl, kcKey, ums, base, n = 0, g, A, B;
const who = {};

async function person(name, places, group = g) {
  const account = await one(`insert into account (keycloak_sub, username, email, email_verified_at) values ($1,$2,$3,now()) returning *`, [randomUUID(), `${name}.${tag}`, `${name}.${tag}@example.test`]);
  const id = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,$3) returning id`, [account.id, group, name])).id;
  for (const [s, role] of places) {
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, s.id, role]);
    if (["teacher", "pupil"].includes(role)) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [s.cls, id, role]);
  }
  return (who[name] = { id, account, group });
}
async function school(name) {
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, access_rules) values ($1,$2,$3,'GB','verified','off') returning *`, [g, name, `${name}-${tag}`.toLowerCase()]);
  s.cls = (await one(`insert into class (school_id, group_id, name, code, year_group) values ($1,$2,$3,$3,7) returning id`, [s.id, g, `class${name}`])).id;
  return s;
}
/** A context token with everything the person can do anywhere: as one made before the switch-off. */
async function oldToken(p, data = "active") {
  const k = await signingKey();
  return new SignJWT({ acct: p.account.id, grp: p.group, caps: await capsFor(pool, p.id), data, flow: "school" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: k.kid })
    .setIssuer(base).setAudience(APP).setSubject(p.id).setIssuedAt().setExpirationTime("10m").sign(k.privateKey);
}
/** A context token as the app gets one now, from POST /v1/context. */
async function newToken(p) {
  const at = await new SignJWT({ azp: APP, sub: p.account.keycloak_sub, sid: "s" }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(`${kcUrl}/realms/mrsalih`).setIssuedAt().setExpirationTime("10m").sign(kcKey);
  const r = await fetch(`${base}/v1/context`, { method: "POST", headers: { authorization: `Bearer ${at}`, "content-type": "application/json" }, body: JSON.stringify({ group_id: p.group }) });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  return body.context_token;
}
async function call(token, method, path, body) {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const turn = (s, enabled) => tx((db) => setSchoolApp(db, { schoolId: s.id, appCode: APP, enabled, actor: { via: "test" } }));
const count = async (sql, p) => (await one(`select count(*)::int as n from ${sql}`, p)).n;

before(async () => {
  await migrate({ log: () => {} });
  const pair = await generateKeyPair("RS256", { extractable: true });
  kcKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k", alg: "RS256", use: "sig" };
  const app = express(); app.use(express.json(), express.urlencoded({ extended: false }));
  app.get(/\/certs$/, (_q, r) => r.json({ keys: [jwk] }));
  app.post(/\/token$/, (_q, r) => r.json({ access_token: "x", expires_in: 300 }));
  app.post(/\/users$/, (_q, r) => r.status(201).set("location", `/users/${randomUUID()}`).end());
  app.get(/\/users\/[^/]+$/, (q, r) => r.json({ id: q.path.split("/").pop(), username: "x", enabled: true, attributes: {} }));
  app.use((q, r) => (q.method === "GET" ? r.json([]) : r.status(204).end()));
  kc = app.listen(0, "127.0.0.1"); await new Promise((r) => kc.once("listening", r));
  kcUrl = `http://127.0.0.1:${kc.address().port}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used) values ($1,$1,$1,true,'p','d')`, [APP]);
  await schoolFlowsOn(pool, [APP]);
  await pool.query(`insert into installation_settings (guest, teacher, school, self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, teacher_no_school)
                    select true, true, true, false, 13, false, false, false where not exists (select 1 from installation_settings)`);

  g = (await one(`insert into "group" (kind, name, country_code) values ('organisation','Trust','GB') returning id`)).id;
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  A = await school("A"); B = await school("B");
  await person("both", [[A, "pupil"], [B, "pupil"]]);
  await person("onlyB", [[B, "pupil"]]);
  await person("teacher", [[A, "teacher"], [B, "teacher"]]);
  await person("teacherB", [[B, "teacher"]]);
  await person("leader", [[A, "teacher"], [B, "year_leader"]]);
  await pool.query(`insert into staff_year (person_id, school_id, year_group) values ($1,$2,7)`, [who.leader.id, B.id]);
  await person("outsider", [[A, "teacher"]]);
  await person("parent", []);
  for (const c of ["both", "onlyB"]) await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at) values ($1,$2,'mother','active',now())`, [who.parent.id, who[c].id]);
  await turn(A, true); await turn(B, true);

  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  ums = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url), stdio: "ignore",
    env: { ...process.env, NODE_OPTIONS: "", PORT: String(port), UMS_PUBLIC_URL: base, UMS_INSTALLATION: "", KC_PUBLIC_URL: kcUrl, KC_INTERNAL_URL: kcUrl } });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("UMS did not start");
});
after(async () => { ums?.kill(); kc?.close(); kc?.closeAllConnections(); await pool.query(`delete from installation_settings`); await pool.end(); });

/** Everything an app reads about these people, with a token for each. */
async function reads(make) {
  const t = await make(who.teacher), p = await make(who.parent), l = await make(who.leader);
  const get = async (token, path) => (await call(token, "GET", path)).body;
  return {
    classes: (await get(t, "/v1/me/classes")).classes.map((c) => [c.id, c.school_id]).sort(),
    children: (await get(p, "/v1/me/children")).children.map((c) => [c.person_id, [...c.school_ids].sort(), c.classes.map((x) => x.code).sort()]).sort(),
    settings: (await get(p, "/v1/me/school-settings")).schools.map((s) => [s.school_id, s.app_on]).sort(),
    led: (await get(l, "/v1/me/year-classes")).classes.map((c) => c.id),
  };
}
const sorted = (...x) => x.sort();

test("the app is off at one school of a trust: its people are in no list and every request about them is refused; on again, all is as before", async () => {
  await pool.query(`update school set access_rules = 'on' where id = $1`, [B.id]); // year leaders see classes only where the rules are on
  const before = await reads(newToken);
  assert.deepEqual(before.classes, sorted([A.cls, A.id], [B.cls, B.id]));
  assert.deepEqual(before.children, sorted([who.both.id, sorted(A.id, B.id), ["classA", "classB"]], [who.onlyB.id, [B.id], ["classB"]]));
  assert.deepEqual(before.led, [B.cls]);
  await pool.query(`update school set access_rules = 'off' where id = $1`, [B.id]);
  const old = { teacher: await oldToken(who.teacher), teacherB: await oldToken(who.teacherB) };
  for (const what of ["pin", "password"]) assert.equal((await call(old.teacher, "POST", `/v1/persons/${who.onlyB.id}/${what}`)).status, 200, `${what} while the app is on`);
  const changes = await count("account_change"), alerts = await count("audit_log where action = 'access.cross_school'");

  await turn(B, false);
  await pool.query(`update school set access_rules = 'on' where id = $1`, [B.id]);
  for (const make of [newToken, oldToken]) {
    const now = await reads(make);
    assert.deepEqual(now.classes, [[A.cls, A.id]]);
    assert.deepEqual(now.children, [[who.both.id, [A.id], ["classA"]]], "a child at both stays, with the school that has it on");
    assert.deepEqual(now.settings, sorted([A.id, true], [B.id, false]), "the settings still list both schools");
    assert.deepEqual(now.led, []);
  }
  // Every class in the list can be opened, and no other (Maths Ranger and Reading Ranger rely on it).
  for (const mode of ["on", "off"]) {
    await pool.query(`update school set access_rules = $2 where id = $1`, [B.id, mode]);
    for (const [name, token] of [["new", await newToken(who.teacher)], ["old", old.teacher], ["only at B, old", old.teacherB]]) {
      const people = await count("person");
      for (const [method, path, body] of [["GET", `/v1/classes/${B.cls}/members`], ["POST", `/v1/classes/${B.cls}/pupils`, {}], ["GET", `/v1/classes/${B.cls}/join-requests`],
        ["POST", `/v1/classes/${B.cls}/join-requests/${who.onlyB.id}/approve`], ["POST", `/v1/persons/${who.onlyB.id}/pin`], ["POST", `/v1/persons/${who.onlyB.id}/password`],
        ["GET", `/v1/persons/${who.onlyB.id}/fields`], ["PUT", `/v1/persons/${who.onlyB.id}/fields/given_name`, { value: "X" }], ["POST", `/v1/persons/${who.onlyB.id}/parent-code`]]) {
        const r = await call(token, method, path, body);
        assert.deepEqual([r.status, r.body.error, r.body.details], [403, "app_not_enabled", { app: APP }], `${method} ${path}, ${name} token, rules ${mode}: ${JSON.stringify(r.body)}`);
      }
      assert.equal(await count("person"), people, "no pupil was made");
    }
  }
  await pool.query(`update school set access_rules = 'off' where id = $1`, [B.id]);
  assert.deepEqual((await call(old.teacherB, "GET", "/v1/me/classes")).body.classes, [], "a teacher of only that school, until their token ends");
  const t = await newToken(who.teacher);
  assert.equal((await call(t, "GET", `/v1/classes/${A.cls}/members`)).status, 200);
  for (const what of ["pin", "password"]) assert.equal((await call(t, "POST", `/v1/persons/${who.both.id}/${what}`)).status, 200, `${what} of a child at both, by their teacher at the school that has it on`);
  assert.equal(await count("audit_log where action = 'access.cross_school'"), alerts, "nobody is flagged for asking about their own school");
  assert.equal(await count("account_change"), changes, "nothing in the changes feed tells an app to delete");

  // Someone who isn't at that school gets the usual refusal, and is flagged as before.
  const stranger = await call(await newToken(who.outsider), "GET", `/v1/classes/${B.cls}/members`);
  assert.deepEqual([stranger.status, stranger.body.error], [403, "forbidden"]);
  assert.equal(await count("audit_log where action = 'access.cross_school'"), alerts + 1);

  await turn(B, true);
  await pool.query(`update school set access_rules = 'on' where id = $1`, [B.id]);
  assert.deepEqual(await reads(newToken), before, "the same ids when it is on again");
  await pool.query(`update school set access_rules = 'off' where id = $1`, [B.id]);
  assert.equal((await call(await newToken(who.teacherB), "GET", `/v1/classes/${B.cls}/members`)).status, 200);
});

test("parents' links and codes at a school that has the app off: refused for its admin and teachers, with a token from before too", async () => {
  const admin = await person("adminB", [[B, "school_admin"]]);
  const token = await oldToken(admin), teacher = await oldToken(who.teacher);
  const made = await call(token, "POST", `/v1/persons/${who.onlyB.id}/parent-code`);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal((await call(token, "GET", `/v1/schools/${B.id}/parent-links`)).status, 200);
  const link = await one(`select id from guardianship where pupil_person_id = $1`, [who.onlyB.id]), code = await one(`select id from parent_link_code where pupil_person_id = $1`, [who.onlyB.id]);

  await turn(B, false);
  for (const [t, method, path] of [[token, "POST", `/v1/persons/${who.onlyB.id}/parent-code`], [teacher, "POST", `/v1/persons/${who.onlyB.id}/parent-code`], [token, "GET", `/v1/schools/${B.id}/parent-links`],
    [token, "DELETE", `/v1/schools/${B.id}/parent-links/${link.id}`], [token, "DELETE", `/v1/schools/${B.id}/parent-codes/${code.id}`]]) {
    const r = await call(t, method, path);
    assert.deepEqual([r.status, r.body.error], [403, "app_not_enabled"], `${method} ${path}`);
  }
  assert.equal((await one(`select status from guardianship where id = $1`, [link.id])).status, "active");
  assert.equal((await one(`select revoked_at from parent_link_code where id = $1`, [code.id])).revoked_at, null);
  assert.equal((await call(await oldToken(who.outsider), "GET", `/v1/schools/${B.id}/parent-links`)).body.error, "forbidden", "someone from another school hears nothing about the switch");
  assert.equal((await call(teacher, "POST", `/v1/persons/${who.both.id}/parent-code`)).status, 201, "a child at both, through the school that has it on");
  await turn(B, true);
  assert.equal((await call(token, "DELETE", `/v1/schools/${B.id}/parent-codes/${code.id}`)).status, 200);
});

test("the token names only schools, classes and children where the app is on; its data state doesn't change", async () => {
  const read = async (p) => decodeJwt(await newToken(p));
  const on = await read(who.teacher);
  assert.deepEqual(on.caps.map((c) => c.school).sort(), sorted(A.id, B.id));
  await turn(B, false);
  const off = await read(who.teacher);
  assert.deepEqual(off.caps, [{ r: "teacher", school: A.id, classes: [A.cls] }]);
  assert.deepEqual((await read(who.parent)).caps, [{ r: "guardian", pupils: [who.both.id] }]);
  assert.deepEqual([on.data, off.data], ["active", "active"]);
  await pool.query(`update app set approved = false where code = $1`, [APP]);
  assert.deepEqual((await call(await oldToken(who.teacher), "GET", "/v1/me/classes")).body.classes, [], "not approved any more: off everywhere");
  await pool.query(`update app set approved = true where code = $1`, [APP]);
  await turn(B, true);
});

test("a child's home account has no school switch, and its parent still sees them", async () => {
  const home = (await one(`insert into "group" (kind, name, country_code) values ('home','Home','GB') returning id`)).id;
  const [parent, child] = [await person("homeparent", [], home), await person("homechild", [], home)];
  await pool.query(`insert into group_role (person_id, role) values ($1,'owner')`, [parent.id]);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at, confirmed_via) values ($1,$2,'mother','active',now(),'home_account')`, [parent.id, child.id]);
  const r = await call(await oldToken(parent, "home"), "GET", "/v1/me/children");
  assert.deepEqual(r.body.children.map((c) => [c.person_id, c.school_ids]), [[child.id, []]]);
  assert.ok((await capsFor(pool, parent.id, { app: APP })).some((c) => c.r === "guardian" && c.pupils.includes(child.id)));
});

// --- a login that also opens something outside the school group (src/usedelsewhere.js) ---

const loginOf = async (sql, p) => one(`insert into account (keycloak_sub, username, email, self_signed_up_at, home_parent_account_id) values ${sql} returning *`, p);
const pupilAt = async (account, s) => {
  const id = (await one(`insert into person (account_id, group_id) values ($1,$2) returning id`, [account.id, s.group_id])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [id, s.id]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [s.cls, id]);
  return id;
};
const homeOf = async (account) => {
  const home = (await one(`insert into "group" (kind, name, country_code) values ('home','Home','GB') returning id`)).id;
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [account.id, home]);
  return home;
};

test("a teacher can't reset a login that opens more than the school's things, and is told who can", async () => {
  const token = await newToken(who.teacher);
  const reset = async (id, what) => call(token, "POST", `/v1/persons/${id}/${what}`);
  const refused = async (id, by, says, name) => {
    for (const what of ["password", "pin"]) {
      const r = await reset(id, what);
      assert.deepEqual([r.status, r.body.error, r.body.details], [409, "used_elsewhere", { reset_by: by }], `${name}, ${what}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.message, says, name);
      assert.equal(r.body.temporary_password ?? r.body.pin, undefined);
    }
  };
  const notices = await count("account_notice");

  const alone = await loginOf(`($1,$2,$3,now(),null)`, [randomUUID(), `alone.${tag}`, `alone.${tag}@example.test`]);
  await homeOf(alone);
  await refused(await pupilAt(alone, A), "own_email", /Forgot your password\?.*email address/, "signed up alone");

  const kid = await loginOf(`($1,$2,null,null,$3)`, [randomUUID(), `kid.${tag}`, who.parent.account.id]);
  const home = await homeOf(kid), kidHere = await pupilAt(kid, A);
  await refused(kidHere, "parent", /Their parent can do it/, "home account");
  await pool.query(`update "group" set home_paused_at = now() where id = $1`, [home]);
  await refused(kidHere, "mr_salih", /Write to privacy@mr-salih\.org/, "home account that is paused: the parent can't");
  await pool.query(`update "group" set home_paused_at = null where id = $1`, [home]);

  const mum = await loginOf(`($1,null,$2,null,null)`, [randomUUID(), `mum.${tag}@example.test`]);
  const mumHere = await pupilAt(mum, A);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'mother','active')`, [mumHere, who.both.id]);
  await refused(mumHere, "own_email", /Forgot your password/, "a parent's link in the same school");

  const g2 = (await one(`insert into "group" (kind, name, country_code) values ('school','Elsewhere','GB') returning id`)).id;
  const two = await loginOf(`($1,$2,null,null,null)`, [randomUUID(), `two.${tag}`]);
  await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [two.id, g2]);
  await refused(await pupilAt(two, A), "mr_salih", /Write to/, "two school groups and no email address");
  assert.equal(await count("account_notice"), notices, "nobody is told of a reset that didn't happen");

  // Normal pupils: at one school, at two of the same group, with a parent, with an address the school recorded.
  await pool.query(`update account set email = $2 where id = $1`, [who.onlyB.account.id, `rec.${tag}@example.test`]);
  for (const id of [who.both.id, who.onlyB.id]) for (const what of ["password", "pin"]) assert.equal((await reset(id, what)).status, 200, what);
});
