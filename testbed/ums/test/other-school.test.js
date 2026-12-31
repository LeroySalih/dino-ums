// Every page and every request, called with another school's and another child's ids
// (Version 1.1, Dec 30 2026; design rules 3 and 15). The list of routes is read from the
// source, so a new route that isn't sorted into a kind below fails the first test: say
// there what it takes, and the other tests then call it as people it isn't for.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { asViewer, pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const { signingKey } = await import("../src/keys.js");
const { createWebSession } = await import("../src/websession.js");
const { capsFor } = await import("../src/caps.js");
const { contextFor } = await import("../src/context.js");
const { schoolFlowsOn } = await import("./flows.mjs");
const { parentSees, parentSign, markPupilNoticeSeen } = await import("../src/pupilnotice.js");
const ex = await import("../src/exports.js");
const { waitingThroughRules } = await import("../src/access.js");
const { appsForExport } = await import("../src/appexports.js");

// --- the routes, from the source ------------------------------------------------------------

const MOUNT = { "noschoolpages.js": "/account/classes", "signup.js": "/signup", "wizard.js": "/signup", "admin.js": "/v1/admin", "schoolpeoplepages.js": "/school/:id", "parentcontactpages.js": "/account/parent-emails" };
const ROUTES = readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".js")).flatMap((f) =>
  [...readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8").matchAll(/\b\w+\.(get|post|put|patch|delete)\(\s*(["`])(\/[^"`]*)\2/g)]
    .map((m) => ({ file: f, method: m[1].toUpperCase(), path: ((MOUNT[f] ?? "") + m[3]).replace(/(.)\/$/, "$1") })))
  .map((r) => ({ ...r, key: `${r.method} ${r.path}` }));

/** No sign-in, or not about a person who is signed in: public pages, sign-up, webhooks, an app's own token. */
const PUBLIC = [/^GET \/(join(\/:code)?|health|v1\/installation|\.well-known\/jwks\.json|billing\/checkout|sign-up-flows|docs.*|legal.*|concern|v1\/legal)?$/,
  /^\w+ \/signup(\/|$)/, /^POST \/v1\/billing\/paddle\/webhook$/, /^GET \/v1\/apps\/changes$/, /^PUT \/v1\/apps\/functions$/, /^GET \/account\/(sign-in|sign-out|confirm)$/];
/** Opened by a secret in the address, not an id. What they check besides is in the tests named here. */
const SECRET = { "GET /pupil-notice/:token": "pupil-notice", "POST /pupil-notice/:token": "pupil-notice", "GET /parent-email/:token/:what": "parent-verify", "POST /parent-email/:token/:what": "parent-verify", "GET /school-check/:token": "agreements", "POST /school-check/:token": "agreements",
  "GET /export/:token": "exports", "POST /export/:token": "exports", "POST /v1/invitations/:token/accept": "all-flows-off" };
/** Site admins only, whatever the ids are. */
const siteAdminOnly = (r) => r.file === "siteadmin.js" || r.file === "admin.js";
/** About the signed-in person only: takes no id of a school, class or person. */
const OWN = ["GET /account", "GET /account/pupil-notice", "POST /account/pupil-notice", "GET /account/welcome", "GET /account/terms", "POST /account/terms", "GET /account/close", "POST /account/close",
  "GET /account/school", "POST /account/school", "POST /account/school/remove", "GET /account/join-requests", "GET /account/my-data.json", "GET /account/children/new", "GET /account/link-child", "POST /account/link-child",
  "GET /account/classes", "GET /account/parent-emails", "POST /account/classes", "GET /account/classes/agree", "POST /account/classes/agree", "GET /account/classes/agreement", "POST /account/classes/product-emails", "POST /account/classes/close-account",
  "GET /v1/me", "POST /v1/me/pupil-notice/seen", "POST /v1/me/legal/accept", "GET /v1/me/export", "GET /v1/me/apps", "GET /v1/me/groups", "GET /v1/me/person", "GET /v1/me/classes",
  "GET /v1/me/year-classes", "GET /v1/me/licensed-classes", "GET /v1/me/access", "GET /v1/me/school-settings", "GET /v1/me/children", "GET /v1/me/notices", "GET /v1/me/entitlements", "POST /v1/me/parent-links", "GET /v1/me/parent-links",
  "POST /v1/classes/join"];
/** Take someone else's id in the body: called below in "an id in the body". */
const BODY = ["POST /v1/context", "POST /v1/classes", "POST /v1/me/exports", "POST /v1/me/notices/seen", "POST /account/exports"];
/** What goes in each part of an address, from the place being attacked. A route not matched here must be added. */
const FILL = [
  [/^\/v1\/schools\/:id/, (v) => ({ id: v.school })], [/^\/v1\/classes\/:id/, (v) => ({ id: v.cls })], [/^\/v1\/persons\/:id/, (v) => ({ id: v.pupil })],
  [/^\/v1\/groups\/:id/, (v) => ({ id: v.group })], [/^\/v1\/invitations\/:id$/, (v) => ({ id: v.invitation })], [/^\/school\/:id/, (v) => ({ id: v.school })],
  [/^\/account\/join-requests\//, (v) => ({ classId: v.cls, personId: v.waiting })], [/^\/account\/children\/:gid/, (v) => ({ gid: v.homeGroup })], [/^\/account\/parent-emails\/:class/, () => ({})], [/^\/account\/classes\/:id/, (v) => ({ id: v.noSchoolClass })],
];
const PARTS = (v) => ({ gid: v.link, cid: v.code, person_id: v.waiting, verb: "approve", app: v.app, code: v.app, field: "given_name", key: v.field, role: "teacher", token: "x".repeat(32),
  inv: v.invitation, person: v.people.teacher.id, class: v.cls });

const isPublic = (r) => PUBLIC.some((p) => p.test(r.key));
const fillFor = (r) => FILL.find(([re]) => re.test(r.path));
const FOREIGN = ROUTES.filter((r) => r.path.includes(":") && !isPublic(r) && !(r.key in SECRET) && !siteAdminOnly(r) && fillFor(r))
  .flatMap((r) => (r.path.includes("${verb}") ? ["approve", "reject"].map((v) => ({ ...r, path: r.path.replace("${verb}", v) })) : [r]));
const address = (r, v) => {
  const parts = { ...PARTS(v), ...fillFor(r)[1](v) };
  return r.path.replace(/:(\w+)/g, (_m, k) => { assert.ok(parts[k], `${r.key}: nothing to put in :${k}`); return parts[k]; });
};

test("every page and request is sorted: a new one must say whose it is", () => {
  assert.ok(ROUTES.length > 250, `found only ${ROUTES.length} routes`);
  const unsorted = ROUTES.filter((r) => !isPublic(r) && !(r.key in SECRET) && !siteAdminOnly(r) && !OWN.includes(r.key) && !BODY.includes(r.key) && !(r.path.includes(":") && fillFor(r)));
  assert.deepEqual(unsorted.map((r) => `${r.file}: ${r.key}`), [], "add it to OWN, BODY, FILL, SECRET or PUBLIC in test/other-school.test.js");
  const known = new Set(ROUTES.map((r) => r.key));
  assert.deepEqual([...OWN, ...BODY, ...Object.keys(SECRET)].filter((k) => !known.has(k)), [], "no longer there");
  for (const f of new Set(Object.values(SECRET))) assert.ok(readFileSync(new URL(`./${f}.test.js`, import.meta.url), "utf8").length, f);
});

// --- people and schools ---------------------------------------------------------------------

const tag = Date.now().toString(36), APP = `os${tag}`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
let n = 0, key, kcServer, kcUrl, ums, base, dir;
const SECRET_WORD = /zzsecret/i;   // in every name, username and class name at the places being attacked

async function place(name, group = null, { on = true } = {}) {
  const g = group ?? (await one(`insert into "group" (kind, name, country_code) values ('organisation',$1,'GB') returning id`, [`Trust ${++n}`])).id;
  if (!group) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification, access_rules) values ($1,$2,$3,'GB','verified',$4) returning id`,
    [g, `School ${++n}`, `os-${n}-${tag}`, on ? "on" : "off"])).id;
  const cls = (await one(`insert into class (school_id, group_id, name, code, year_group) values ($1,$2,$3,$3,7) returning id`, [s, g, `${name}7A`])).id;
  const people = {};
  const person = async (who, role, { cm = null, status = "active" } = {}) => {
    const a = await one(`insert into account (keycloak_sub, email, username, email_verified_at) values ($1,$2,$3,now()) returning *`, [randomUUID(), `${name}-${who}-${++n}-${tag}@example.test`, `${name}.${who}.${n}${tag}`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`, [a.id, g, `${name}${who}`, `${name}family`])).id;
    if (role) await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,$4,now())`, [id, s, role, status]);
    if (cm) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,$4)`, [cls, id, role, cm]);
    people[who] = { id, account: a, group: g };
    return id;
  };
  const v = { group: g, school: s, cls, app: APP, people };
  v.pupil = await person("pupil", "pupil", { cm: "active" });
  v.pupil2 = await person("pupil2", "pupil", { cm: "active" });
  v.waiting = await person("waiting", "pupil", { cm: "pending", status: "pending" });
  await person("teacher", "teacher", { cm: "active" });
  v.admin = await person("admin", "school_admin");
  v.parent = await person("parent", null);
  v.link = (await one(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at) values ($1,$2,'mother','active',now()) returning id`, [v.parent, v.pupil])).id;
  v.code = (await one(`insert into parent_link_code (group_id, school_id, pupil_person_id, code_hash, created_by, created_capacity, expires_at) values ($1,$2,$3,$4,$5,'t', now() + interval '5 days') returning id`,
    [g, s, v.pupil2, randomUUID(), v.admin])).id;
  v.invitation = (await one(`insert into invitation (group_id, school_id, role, email, token_hash, expires_at) values ($1,$2,'teacher',$3,$4, now() + interval '5 days') returning id`, [g, s, `${name}-invited-${n}@example.test`, randomUUID()])).id;
  v.field = `own_${randomUUID().slice(-12)}`;
  await pool.query(`insert into pupil_field (key, label, encrypted, kind, school_id, purpose, position) values ($1,$2,true,'text',$3,'To test',99)`, [v.field, `${name}field`, s]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,$2)`, [s, APP]);
  for (const k of ["basic", "sign_in", "additional"]) await pool.query(`insert into school_app_scope (school_id, app_code, group_key, actions) values ($1,$2,$3,$4)`, [s, APP, k, ["create", "read", "update", "delete"]]);
  // A child's home account and a class of a teacher without a school, neither of them the attackers'.
  v.homeGroup = (await one(`insert into "group" (kind, name, country_code) values ('home','Home','GB') returning id`)).id;
  const ns = (await one(`insert into "group" (kind, name, country_code) values ('no_school','Own classes','GB') returning id`)).id;
  const personal = (await one(`insert into school (group_id, name, short_code, country_code, is_personal) values ($1,'Own',$2,'GB',true) returning id`, [ns, `osp-${++n}-${tag}`])).id;
  v.noSchoolClass = (await one(`insert into class (school_id, group_id, name, code, last_used_at) values ($1,$2,$3,$3,now()) returning id`, [personal, ns, `${name}own`])).id;
  return v;
}

const headers = {};
/** Everything one person sends: a context token, a Keycloak token, and their session on UMS's own pages. */
async function as(p) {
  if (headers[p.id]) return headers[p.id];
  const context = await new SignJWT({ acct: p.account.id, grp: p.group, caps: await capsFor(pool, p.id), data: "active", flow: "school" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setIssuer(config.publicUrl).setAudience(APP).setSubject(p.id).setIssuedAt().setExpirationTime("10m").sign((await signingKey()).privateKey);
  const kc = await new SignJWT({ azp: APP, sub: p.account.keycloak_sub }).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(`${kcUrl}/realms/mrsalih`).setIssuedAt().setExpirationTime("10m").sign(key.privateKey);
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: p.account.id, mfa: true });
  return (headers[p.id] = { context, kc, cookie, csrf });
}
/** Good enough for every request's own checks, so that what refuses is who is asking. */
const GOOD = { enabled: true, value: "Hacked", role: "teacher", given_name: "Hacked", email: "hacked@example.test", name: "Hacked", label: "Hacked", mode: "off", decision: "approve", sure: "yes", confirm: "yes", classes_shown: "yes", password: "Hacked-pass-1", password2: "Hacked-pass-1" };
async function call(p, method, path, body = {}, token = "context") {
  const h = await as(p), web = !path.startsWith("/v1/");
  const r = await fetch(base + path, { method, redirect: "manual",
    headers: web ? { cookie: h.cookie, "content-type": "application/x-www-form-urlencoded" } : { authorization: `Bearer ${h[token]}`, "content-type": "application/json" },
    body: method === "GET" ? undefined : web ? new URLSearchParams({ csrf: h.csrf, ...GOOD, ...body }) : JSON.stringify({ ...GOOD, ...body }) });
  return { status: r.status, text: await r.text() };
}
/** Everything kept about a place, to see that nothing changed. */
async function kept(v) {
  const groups = [v.group, v.homeGroup, (await one(`select group_id as g from class where id = $1`, [v.noSchoolClass])).g];
  const out = {};
  for (const [t, where] of Object.entries({ school: "id = $1", class: "school_id = $1", membership: "school_id = $1", school_app: "school_id = $1", school_role: "school_id = $1", access_rule: "school_id = $1",
    pupil_field: "school_id = $1", staff_year: "school_id = $1", school_app_scope: "school_id = $1", parent_link_code: "school_id = $1", invitation: "school_id = $1",
    class_member: "class_id in (select id from class where school_id = $1)", guardianship: "pupil_person_id in (select person_id from membership where school_id = $1)",
    person: "id in (select person_id from membership where school_id = $1)", pupil_detail: "person_id in (select person_id from membership where school_id = $1)" })) {
    out[t] = (await pool.query(`select to_jsonb(t) as r from ${t} t where ${where} order by to_jsonb(t)::text`, [v.school])).rows;
  }
  for (const t of ["person", "class", "subscription", "school_agreement", "data_export"]) out[`group ${t}`] = (await pool.query(`select to_jsonb(t) as r from ${t} t where group_id = any($1) ${t === "data_export" || t === "class" || t === "person" ? "and false" : ""} order by to_jsonb(t)::text`, [groups])).rows;
  out.others = (await pool.query(`select to_jsonb(c) as r from class c where id = $1`, [v.noSchoolClass])).rows;
  return out;
}

let mine, trust, other;
before(async () => {
  await migrate({ log: () => {} });
  key = await generateKeyPair("RS256", { extractable: true });
  kcServer = createServer(async (_q, s) => s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [{ ...(await exportJWK(key.publicKey)), kid: "k", alg: "RS256", use: "sig" }] })));
  await new Promise((r) => kcServer.listen(0, "127.0.0.1", r));
  kcUrl = `http://127.0.0.1:${kcServer.address().port}`;
  dir = mkdtempSync(join(tmpdir(), "ums-other-"));
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, purpose, data_used) values ($1,$1,$1,true,'p','d')`, [APP]);
  for (const k of ["basic", "sign_in", "additional"]) await pool.query(`insert into app_scope (app_code, group_key, actions) values ($1,$2,$3)`, [APP, k, ["create", "read", "update", "delete"]]);
  await schoolFlowsOn(pool, [APP]);
  await signingKey();
  mine = await place("mine");
  trust = await place("zzsecrettrust", mine.group);   // another school of the same trust
  other = await place("zzsecretother");               // a school of another group
  const port = 20000 + Math.floor(Math.random() * 20000);
  ums = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PORT: String(port), KC_PUBLIC_URL: kcUrl, KC_INTERNAL_URL: kcUrl } });
  let log = "";
  await new Promise((ok, no) => {
    for (const s of [ums.stdout, ums.stderr]) s.on("data", (d) => { log += d; if (log.includes("UMS listening")) ok(); });
    ums.on("exit", () => no(new Error(`UMS stopped: ${log}`)));
  });
  base = `http://127.0.0.1:${port}`;
});
after(async () => {
  ums?.removeAllListeners("exit");
  ums?.kill();
  kcServer?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  await pool.end();
});

const REFUSED = [403, 404, 410];
/** Calls every request that takes an id as this person, with that place's ids. */
async function attack(who, v, routes) {
  const wrong = [];
  for (const r of routes) {
    const res = await call(who, r.method, address(r, v));
    if (!REFUSED.includes(res.status)) wrong.push(`${r.key} answered ${res.status}: ${res.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160)}`);
    else if (SECRET_WORD.test(res.text)) wrong.push(`${r.key} was refused but names someone`);
  }
  return wrong;
}

for (const [where, pick] of [["another school of the same trust", () => trust], ["a school of another group", () => other]]) {
  test(`every request with the ids of ${where} is refused, names nobody and changes nothing`, async () => {
    const v = pick(), was = await kept(v);
    for (const who of ["admin", "teacher", "parent", "pupil"]) {
      // A trust has one plan, which its members may read; everything else is per school.
      const routes = FOREIGN.filter((r) => !(v.group === mine.group && r.path.startsWith("/v1/groups/")));
      assert.ok(routes.length > 60, `only ${routes.length}`);
      assert.deepEqual(await attack(mine.people[who], v, routes), [], who);
    }
    assert.deepEqual(await kept(v), was);
  });
}

test("a pupil or parent with another child's ids at the same school is refused too", async () => {
  const child = { ...mine, pupil: mine.pupil2 }, was = await kept(mine);
  const routes = FOREIGN.filter((r) => !r.path.startsWith("/v1/groups/") && !r.path.startsWith("/account/c"));
  for (const who of ["parent", "pupil"]) assert.deepEqual(await attack(mine.people[who], child, routes), [], who);
  assert.deepEqual(await kept(mine), was);
});

test("your own school's address with another school's class, pupil, link or code inside it", async () => {
  const { admin } = mine.people, was = [await kept(trust), await kept(other)];
  for (const v of [trust, other]) {
    const m = mine.school;
    for (const [method, path] of [["POST", `/v1/classes/${mine.cls}/join-requests/${v.waiting}/approve`], ["POST", `/v1/classes/${mine.cls}/join-requests/${v.waiting}/reject`],
      ["DELETE", `/v1/schools/${m}/parent-links/${v.link}`], ["DELETE", `/v1/schools/${m}/parent-codes/${v.code}`], ["POST", `/account/join-requests/${mine.cls}/${v.waiting}`],
      ["POST", `/school/${m}/parent-links/${v.link}/remove`], ["POST", `/school/${m}/parent-codes/${v.code}/cancel`],
      ["GET", `/school/${m}/staff/invitations/${v.invitation}`], ["POST", `/school/${m}/staff/invitations/${v.invitation}`], ["POST", `/school/${m}/staff/invitations/${v.invitation}/withdraw`],
      ["GET", `/school/${m}/staff/${v.people.teacher.id}`], ...["", "/archive", "/restore"].map((x) => ["POST", `/school/${m}/staff/${v.people.teacher.id}${x}`]),
      ["GET", `/school/${m}/class-list/${v.cls}`], ...["", "/archive", "/restore"].map((x) => ["POST", `/school/${m}/class-list/${v.cls}${x}`])]) {
      const r = await call(admin, method, path);
      assert.equal(r.status, 404, `${method} ${path}: ${r.status}`);
      assert.doesNotMatch(r.text, SECRET_WORD);
    }
    for (const [path, body] of [["parent-codes", { pupil: v.pupil }], ["pupil-email", { pupil: v.pupil }], ["breach-contact", { person_id: v.admin }], ["year-leaders", { person_id: v.people.teacher.id, year: "7" }],
      ["licensed-classes/tick", { app: APP, class: v.cls, on: "yes" }], ["staff/invite", { email: `new-${n}-${tag}@example.test`, role: "teacher", class: v.cls }],
      ["class-list/new", { name: "Mine 8B", code: "8B", teacher: v.people.teacher.id }], [`staff/${mine.people.teacher.id}`, { class: v.cls }], [`class-list/${mine.cls}`, { name: "Mine", teacher: v.people.teacher.id }],
      [`access/fields/${v.field}`, {}], [`access/fields/${v.field}/remove`, {}]]) {
      const r = await call(admin, "POST", `/school/${m}/${path}`, body);
      assert.ok(r.status >= 400 && r.status < 500, `/school/.../${path}: ${r.status}`);
      assert.doesNotMatch(r.text, SECRET_WORD);
    }
  }
  assert.deepEqual([await kept(trust), await kept(other)], was);
});

test("an id in the body: another school's id is refused, and nothing is made there", async () => {
  const was = [await kept(trust), await kept(other)];
  for (const v of [trust, other]) for (const who of ["admin", "teacher", "parent", "pupil"]) {
    const p = mine.people[who];
    const cls = await call(p, "POST", "/v1/classes", { school_id: v.school, name: "Hacked", year_group: 7 });
    assert.ok([403, 404].includes(cls.status), `POST /v1/classes as ${who}: ${cls.status} ${cls.text}`);
    assert.equal((await call(p, "POST", "/v1/me/exports", { school_id: v.school, class_ids: [v.cls] })).status, 403, who);
    assert.equal((await call(p, "POST", "/account/exports", { school_id: v.school })).status, 404, who);
    if (v.group !== mine.group) assert.equal((await call(p, "POST", "/v1/context", { group_id: v.group }, "kc")).status, 403, who);
  }
  const note = (await one(`insert into account_notice (account_id, kind) values ($1,'password_reset') returning id`, [other.people.pupil.account.id])).id;
  await call(mine.people.pupil, "POST", "/v1/me/notices/seen", { ids: [note] }, "kc");
  assert.equal((await one(`select seen_at from account_notice where id = $1`, [note])).seen_at, null, "someone else's notice stays unread");
  assert.deepEqual([await kept(trust), await kept(other)], was);
});

test("what a person reads about themselves never names anyone at another school, or another child", async () => {
  for (const who of ["admin", "teacher", "parent", "pupil"]) for (const k of OWN.filter((x) => x.startsWith("GET "))) {
    const path = k.slice(4);
    for (const token of path.startsWith("/v1/") ? ["context", "kc"] : ["context"]) {
      const r = await call(mine.people[who], "GET", path, {}, token);
      assert.ok(r.status < 500, `${k} as ${who}: ${r.status} ${r.text}`);
      assert.doesNotMatch(r.text, SECRET_WORD, `${k} as ${who}`);
      if (who === "parent" || who === "pupil") assert.doesNotMatch(r.text, /minepupil2|minewaiting/, `${k} as ${who}`);
    }
  }
});

test("site admin pages and the admin connector's API refuse everyone at a school", async () => {
  for (const r of ROUTES.filter(siteAdminOnly)) {
    const path = r.path.replace(/:(\w+)/g, (_m, k) => ({ code: APP, verb: "approve" }[k] ?? mine.school));
    const res = await call(mine.people.admin, r.method, path);
    assert.ok([401, 403].includes(res.status), `${r.key}: ${res.status}`);
  }
});

// --- the changes for Version 1.1 --------------------------------------------------------------

test("a school export in a trust has only the asker's school, and the apps are asked for its classes only", async () => {
  const mailbox = [];
  const sendMail = async (m) => { mailbox.push(m); return true; };
  // A pupil and a teacher at both schools, a pupil who moved to the other one, and sign-ins of each.
  const at = (id, s, role, status = "active") => pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,$4)`, [id, s, role, status]);
  const add = async (name) => {
    const a = (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `${name}-${++n}-${tag}@example.test`])).id;
    return (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,$3) returning id`, [a, mine.group, name])).id;
  };
  const moved = await add("moved"), newParent = await add("zzsecretnewparent"), both = await add("both");
  await at(moved, mine.school, "pupil", "left"); await at(moved, trust.school, "pupil");
  await at(both, mine.school, "teacher"); await at(both, trust.school, "teacher");
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'father','active')`, [newParent, moved]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','left')`, [mine.cls, moved]);
  const event = (person, cls = null) => pool.query(`insert into activity_event (app_code, idempotency_key, group_id, class_id, person_id, event_type, occurred_at) values ($1,$2,$3,$4,$5,'login',now())`, [APP, randomUUID(), mine.group, cls, person]);
  for (const p of [mine.pupil, trust.pupil, moved, both]) await event(p);
  await event(trust.pupil, trust.cls); await event(mine.pupil, mine.cls);

  const { admin } = mine.people;
  await tx((db) => ex.requestSchoolExport(db, { personId: admin.id, accountId: admin.account.id, schoolId: mine.school, sendMail }));
  const token = /\/export\/([\w-]+)/.exec(mailbox[0].text)[1];
  const plan = await ex.planAppExports(pool, { token, accountId: admin.account.id });
  assert.deepEqual(plan.ask.classes, [{ id: mine.cls, pupils: [mine.pupil, mine.pupil2].sort() }], "nobody who is at the other school now, or still waiting");
  const { data: d } = await tx((db) => ex.useExport(db, { token, accountId: admin.account.id, sendMail }));
  assert.equal(d.only_school, mine.school);
  assert.doesNotMatch(JSON.stringify(d), SECRET_WORD);
  for (const id of [trust.school, trust.cls, trust.pupil, trust.parent, trust.field]) assert.ok(!JSON.stringify(d).includes(id));
  assert.deepEqual(d.schools.map((s) => s.id), [mine.school]);
  const ids = d.people.map((p) => p.id);
  for (const id of [mine.pupil, mine.pupil2, mine.waiting, mine.parent, admin.id, moved, both]) assert.ok(ids.includes(id));
  assert.equal(ids.length, 8);
  assert.deepEqual(d.memberships.filter((m) => m.person_id === both).map((m) => m.school_id), [mine.school]);
  assert.deepEqual(d.guardianships.map((g) => g.pupil_person_id), [mine.pupil]);
  assert.deepEqual(d.activity.map((e) => [e.person_id, e.class_id]).sort(), [[mine.pupil, null], [mine.pupil, mine.cls]].sort());
  assert.deepEqual(d.data_agreements.map((a) => a.signer_name), [null], "the agreement is the trust's; who signed it isn't at this school");
  const whole = await ex.schoolExport(pool, other.group);
  assert.equal(whole.people.length, 6, "a school on its own gets everything, as before");
  assert.equal(whole.only_school, undefined);
  assert.deepEqual((await appsForExport(pool, { kind: "school", school_id: mine.school })).length, 0, "no export address set");
});

test("pupils waiting to join: the school's rules decide what an app gets, and nobody waiting goes missing", async () => {
  const ask = async (who = "teacher") => JSON.parse((await call(mine.people[who], "GET", `/v1/classes/${mine.cls}/join-requests`)).text);
  let r = await ask();
  assert.equal(r.access_rules, "on");
  assert.deepEqual(r.requests.map((x) => [x.person_id, x.given_name, x.family_name, x.family_initial]), [[mine.waiting, "minewaiting", "restricted", "M"]], "the shipped rules: first name and initial");
  await pool.query(`update school_app_scope set actions = '{create}' where school_id = $1 and group_key = 'basic'`, [mine.school]);
  r = await ask();
  assert.deepEqual([r.requests[0].given_name, r.requests[0].family_initial, r.requests[0].person_id], ["restricted", "restricted", mine.waiting]);
  await pool.query(`update school_app_scope set actions = '{create,read,update,delete}' where school_id = $1 and group_key = 'basic'`, [mine.school]);

  const cls = await one(`select * from class where id = $1`, [mine.cls]);
  const rows = [{ person_id: mine.waiting, given_name: "Ari", family_name: "Moss" }], ctx = { sub: mine.people.teacher.id, aud: APP };
  const log = [];
  await pool.query(`update school set access_rules = 'shadow' where id = $1`, [mine.school]);
  assert.deepEqual((await asViewer(ctx.sub, (db) => waitingThroughRules(db, { ctx, cls, rows, log: (l) => log.push(l) }))).rows, rows, "trying out: as before");
  assert.match(log[0], /would_restrict=family_name/);
  assert.doesNotMatch(log[0], /Ari|Moss/);
  await pool.query(`update school set access_rules = 'on' where id = $1`, [mine.school]);
  let calls = 0;
  const broken = { query: async (...a) => { if (++calls > 1) throw new Error("down"); return pool.query(...a); } };
  await assert.rejects(waitingThroughRules(broken, { ctx, cls, rows }), { code: "access_check_failed" });
});

test("a parent's list: school ids, a username only without a name, and no child who has left", async () => {
  const children = async () => JSON.parse((await call(mine.people.parent, "GET", "/v1/me/children")).text).children;
  let [c] = await children();
  assert.deepEqual([c.person_id, c.given_name, c.username, c.school_ids, c.can_view_progress], [mine.pupil, "minepupil", null, [mine.school], true]);
  await pool.query(`update person set given_name = null where id = $1`, [mine.pupil]);
  [c] = await children();
  assert.equal(c.username, mine.people.pupil.account.username);
  await pool.query(`update person set given_name = 'minepupil' where id = $1`, [mine.pupil]);

  const enter = () => contextFor(pool, { account: mine.people.parent.account, appCode: APP });
  assert.equal((await enter()).person.id, mine.parent);
  const { account } = mine.people.pupil;
  const none = { scores: false, practice: false, topics: false, working_out: false, written_answers: false, averages: false };
  assert.deepEqual(await parentSees(pool, account.id), { progress: true, details: false, items: { ...none, scores: true, practice: true, topics: true } });
  await pool.query(`update membership set status = 'left' where person_id = $1`, [mine.pupil]);
  assert.deepEqual(await children(), []);
  assert.deepEqual(await capsFor(pool, mine.parent), []);
  assert.deepEqual(await parentSees(pool, account.id), { progress: false, details: false, items: none });
  await assert.rejects(enter(), { code: "no_role", status: 403 }, "not parent_access_off: the school did nothing");
  await pool.query(`update membership set status = 'active' where person_id = $1`, [mine.pupil]);

  // The app must be on at the child's own school, not just somewhere in the trust.
  await pool.query(`update school_app set enabled = false where school_id = $1`, [mine.school]);
  await assert.rejects(enter(), { code: "app_not_enabled" });
  await pool.query(`update school_app set enabled = true where school_id = $1`, [mine.school]);
  await pool.query(`update school set parent_access = false where id = $1`, [mine.school]);
  await assert.rejects(enter(), { code: "parent_access_off" });
  await pool.query(`update school set parent_access = true where id = $1`, [mine.school]);
  await pool.query(`update guardianship set status = 'revoked' where id = $1`, [mine.link]);
  await assert.rejects(enter(), { code: "no_role" });
  await pool.query(`update guardianship set status = 'active' where id = $1`, [mine.link]);
  // A pupil waiting to be let in has no role yet, and still gets in.
  assert.equal((await contextFor(pool, { account: mine.people.waiting.account, appCode: APP })).person.id, mine.waiting);
});

test("the sign on a pupil's pages says what a parent can see, and goes when they can't (rule 20)", async () => {
  const { pupil, pupil2, teacher } = mine.people;
  const sign = async (p) => /class="adm-parent-sign"[^>]*>.*?<span>([^<]+)</s.exec((await call(p, "GET", "/account/pupil-notice")).text)?.[1] ?? null;
  const flags = async (p) => { const n = JSON.parse((await call(p, "GET", "/v1/me", {}, "kc")).text).pupil_notice; return [n.parent_can_see, n.parent_can_see_progress, n.parent_can_see_details]; };
  assert.equal(await sign(pupil), "Your parent can see your progress");
  assert.deepEqual(await flags(pupil), [true, true, false]);
  assert.equal(await sign(pupil2), null, "nobody is linked");
  assert.deepEqual(await flags(pupil2), [false, false, false]);
  assert.doesNotMatch((await call(teacher, "GET", "/account")).text, /adm-parent-sign/);

  await pool.query(`insert into pupil_field_role (field_key, role) values ($1,'guardian')`, [mine.field]);
  assert.equal(await sign(pupil), "Your parent can see your progress and some details about you");
  await pool.query(`update guardianship set can_view_progress = false where id = $1`, [mine.link]);
  assert.equal(await sign(pupil), "Your parent can see some details about you");
  assert.deepEqual(await flags(pupil), [true, false, true], "parent_can_see alone would have said progress");
  await pool.query(`update guardianship set can_view_progress = true where id = $1`, [mine.link]);

  // The school chooses item by item; with every item off there is no progress to speak of.
  await pool.query(`update school set parent_working_out = true, parent_practice = false where id = $1`, [mine.school]);
  assert.deepEqual(JSON.parse((await call(pupil, "GET", "/v1/me", {}, "kc")).text).pupil_notice.parent_sees, { scores: true, practice: false, topics: true, working_out: true, written_answers: false, averages: false });
  const told = JSON.parse((await call(pupil, "GET", "/v1/me", {}, "kc")).text).pupil_notice;
  assert.match(told.parent_text, /They can also see your working out in Maths Ranger, in tests and extra practice you have handed in\.$/);
  assert.match(told.version, /\+working-out$/, "so the notice is shown again");
  assert.equal(told.needs_showing, true);
  // Written answers in Reading Ranger: a tick of their own, and the notice says so before the pupil writes more.
  const notice = async () => JSON.parse((await call(pupil, "GET", "/v1/me", {}, "kc")).text).pupil_notice;
  await markPupilNoticeSeen(pool, pupil.account.id, told);
  assert.equal((await notice()).needs_showing, false);
  await pool.query(`update school set parent_written_answers = true where id = $1`, [mine.school]);
  const both = await notice();
  assert.equal(both.parent_sees.written_answers, true);
  assert.match(both.parent_text, /in tests and extra practice you have handed in\. They can also see the answers you write in Reading Ranger, in tests you have handed in\.$/);
  const also = " They can also see your working out in Maths Ranger, in tests and extra practice you have handed in. They can also see the answers you write in Reading Ranger, in tests you have handed in.";
  assert.ok(both.parent_text.endsWith(also));
  assert.equal(await sign(pupil), `Your parent can see your progress and some details about you.${also}`, "the sign says the same as the notice");
  assert.match(both.version, /\+working-out\+written-answers$/);
  assert.equal(both.needs_showing, true, "shown again");
  await pool.query(`update school set parent_access = false where id = $1`, [mine.school]);
  const off = await notice();
  assert.equal(off.parent_sees.written_answers, false, "nothing while parent access is off");
  assert.doesNotMatch(off.parent_text + off.version, /Reading Ranger|written/);
  assert.equal(await sign(pupil), null, "and no sign");
  await pool.query(`update school set parent_access = true, parent_working_out = false where id = $1`, [mine.school]);
  const written = await notice();
  assert.match(written.version, /\+written-answers$/);
  assert.doesNotMatch(written.parent_text + written.version, /working.out/);
  assert.match(await sign(pupil), /about you\. They can also see the answers you write in Reading Ranger, in tests you have handed in\.$/);
  await pool.query(`update school set parent_written_answers = null, parent_working_out = true where id = $1`, [mine.school]);
  await pool.query(`update school set parent_scores = false, parent_topics = false, parent_working_out = false where id = $1`, [mine.school]);
  assert.deepEqual(await flags(pupil), [true, false, true]);
  assert.equal(await sign(pupil), "Your parent can see some details about you");
  const settings = (await call(mine.people.admin, "GET", `/school/${mine.school}?section=settings`)).text;
  assert.match(settings, /value="parent_scores">/);
  assert.match(settings, /parents can also see minefield/);
  await pool.query(`update school set parent_working_out = null, parent_practice = null, parent_scores = null, parent_topics = null where id = $1`, [mine.school]);

  for (const [off, on] of [[`update account set status = 'suspended' where id = '${mine.people.parent.account.id}'`, `update account set status = 'active' where id = '${mine.people.parent.account.id}'`],
    [`update school set parent_access = false where id = '${mine.school}'`, `update school set parent_access = true where id = '${mine.school}'`],
    [`update guardianship set status = 'revoked' where id = '${mine.link}'`, `update guardianship set status = 'active' where id = '${mine.link}'`]]) {
    await pool.query(off);
    assert.equal(await sign(pupil), null, off);
    await pool.query(on);
  }
  assert.equal(parentSign({ progress: false, details: false }), null);
});
