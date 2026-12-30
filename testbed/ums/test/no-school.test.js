// Classes run by a teacher without a school (Leroy, Dec 27 2026; src/noschool.js,
// src/noschoolpages.js, docs/design/22-teacher-without-a-school.md). Runs the
// whole UMS server against a stand-in Keycloak, because Maths Ranger builds on
// exactly these answers. Against a throwaway *_test database.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { owner } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const inst = await import("../src/installation.js");
const ns = await import("../src/noschool.js");
const { ANIMALS, COLOURS, madeUpNames, nameKey } = await import("../src/madeupnames.js");
const { classPdf } = await import("../src/classpdf.js");
const { createWebSession } = await import("../src/websession.js");
const { currentVersions } = await import("../src/legal.js");
const { completeSignup } = await import("../src/signup.js");
const { notice } = await import("../src/pupilnotice.js");
const { activityTotals } = await import("../src/admin.js");
const { removePerson } = await import("../src/removal.js");

const tag = Date.now().toString(36);
const APP = `rang${tag}`, OTHER = `other${tag}`, RETURN = `https://${APP}.example.test/#/teacher`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const ON = { ...inst.installation(), teacherNoSchool: true };
let n = 0, key, kcServer, kcUrl, ums, base, dir;

// --- a stand-in Keycloak ---------------------------------------------------------
const users = new Map(); // id -> { username, pin, loggedOut }
let failPin = false, failEnable = false;
const kcFake = {
  createUser: async (u) => { const id = randomUUID(); users.set(id, { ...u }); return id; },
  setPin: async (id, pin) => { if (failPin) throw new Error("no pin today"); users.get(id).pin = pin; },
  deleteUser: async (id) => { users.delete(id); },
  endUserSessions: async (id) => { users.get(id).loggedOut = true; },
  setEnabled: async (id, enabled) => { if (failEnable) throw new Error("not today"); users.get(id).enabled = enabled; },
  withoutAccountPages: async (id) => { users.get(id).noAccountPages = true; },
};
async function keycloakServer(req, res) {
  let body = "";
  for await (const c of req) body += c;
  const url = new URL(req.url, "http://kc"), id = /\/users\/([0-9a-f-]{36})/.exec(url.pathname)?.[1];
  const json = (v, status = 200, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(v));
  if (url.pathname.endsWith("/certs")) return json({ keys: [{ ...(await exportJWK(key.publicKey)), kid: "k", alg: "RS256", use: "sig" }] });
  if (url.pathname.endsWith("/token")) {
    const f = new URLSearchParams(body);
    if (f.get("grant_type") === "client_credentials") return json({ access_token: "service", expires_in: 300 });
    return json({ id_token: Buffer.from(f.get("code"), "base64url").toString() });
  }
  if (req.method === "POST" && url.pathname.endsWith("/users")) return json({}, 201, { location: `${kcUrl}/users/${await kcFake.createUser(JSON.parse(body))}` });
  if (url.pathname.endsWith("/pin")) { await kcFake.setPin(id, JSON.parse(body).pin); return res.writeHead(204).end(); }
  if (url.pathname.endsWith("/role-mappings/realm")) {
    if (req.method === "DELETE") { await kcFake.withoutAccountPages(id); return res.writeHead(204).end(); }
    return json([{ id: "r", name: "default-roles-mrsalih" }]);
  }
  if (req.method === "PUT" && id && users.has(id)) { await kcFake.setEnabled(id, JSON.parse(body).enabled); return res.writeHead(204).end(); }
  if (url.pathname.endsWith("/logout")) { await kcFake.endUserSessions(id); return res.writeHead(204).end(); }
  if (req.method === "GET" && url.pathname.endsWith(`/users/${id}`)) return users.has(id) ? json({ id, ...users.get(id) }) : json({}, 404);
  if (req.method === "DELETE") { await kcFake.deleteUser(id); return res.writeHead(204).end(); }
  return json([]);
}
const issuer = () => `${kcUrl}/realms/mrsalih`;
const kcToken = (claims) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k" }).setIssuer(issuer()).setIssuedAt().setExpirationTime("10m").sign(key.privateKey);

// The server only reads the switches at start, so it runs with this one on; a
// second one, off, is checked in "switched off".
async function startUms() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url).pathname, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT: String(port), UMS_PUBLIC_URL: `http://127.0.0.1:${port}`, KC_PUBLIC_URL: kcUrl, KC_INTERNAL_URL: kcUrl, UMS_KEY_FILE: join(dir, "key.json") } });
  let log = "";
  await new Promise((ok, no) => {
    const see = (d) => { log += d; if (log.includes("UMS listening")) ok(); };
    child.stdout.on("data", see); child.stderr.on("data", see);
    child.on("exit", () => no(new Error(`UMS stopped: ${log}`)));
  });
  return { child, url: `http://127.0.0.1:${port}`, log: () => log };
}
const setSwitch = (on) => pool.query(
  `insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, guest, teacher, school, teacher_no_school)
   values (false, 13, false, false, true, true, true, $1) on conflict (only_row) do update set teacher_no_school = excluded.teacher_no_school`, [on]);

before(async () => {
  await migrate({ log: () => {} });
  key = await generateKeyPair("RS256", { extractable: true });
  kcServer = createServer((q, s) => keycloakServer(q, s).catch((e) => s.writeHead(500).end(e.message)));
  await new Promise((r) => kcServer.listen(0, "127.0.0.1", r));
  kcUrl = `http://127.0.0.1:${kcServer.address().port}`;
  dir = mkdtempSync(join(tmpdir(), "ums-"));
  await pool.query(`update app set no_school_classes = false`);
  for (const [code, takes] of [[APP, true], [OTHER, false]]) {
    await pool.query(`insert into app (code, name, keycloak_client_id, approved, no_school_classes, return_urls, purpose, data_used) values ($1,$1,$1,true,$2,$3,'p','d')`, [code, takes, [`https://${code}.example.test/`]]);
  }
  await setSwitch(true);
  ums = await startUms();
  base = ums.url;
  inst._setInstallation(ON);
  ns._setKeycloak(kcFake);
});
afterEach(() => { inst._setInstallation(ON); failPin = false; failEnable = false; });
after(async () => {
  ums?.child.removeAllListeners("exit");
  ums?.child.kill();
  kcServer?.close();
  await pool.query(`delete from installation_settings`);
  if (dir) rmSync(dir, { recursive: true, force: true });
  await pool.end();
});

// --- helpers -------------------------------------------------------------------------
async function newTeacher() {
  const a = await one(`insert into account (keycloak_sub, email, email_verified_at, display_name) values ($1,$2,now(),'Test Teacher') returning *`, [randomUUID(), `t${++n}-${tag}@example.test`]);
  users.set(a.keycloak_sub, {});
  let cookie;
  const s = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: a.id });
  return { ...a, cookie, csrf: s.csrf };
}
const get = (path, who) => fetch(base + path, { headers: who ? { cookie: who.cookie } : {}, redirect: "manual" });
const post = (path, who, form = {}) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(who ? { cookie: who.cookie } : {}) }, body: new URLSearchParams({ ...(who ? { csrf: who.csrf } : {}), ...form }) });
const api = async (path, token, body) => {
  const r = await fetch(base + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const signedIn = (sub, app = APP) => kcToken({ sub, azp: app });
async function context(sub, app = APP) {
  const r = await api("/v1/context", await signedIn(sub, app), {});
  return { ...r, token: r.body.context_token ?? r.body.token };
}
const agree = (t) => tx((db) => ns.acceptAgreement(db, { account: t, name: "Test Teacher", version: ns.classAgreement.version }));
/** A teacher with a class, made through the rules (not the pages). */
async function classOf(pupils = 3, more = {}) {
  const t = more.teacher ?? await newTeacher();
  if (!more.teacher) await agree(t);
  const made = await ns.createNoSchoolClass({ account: t, name: more.name ?? "Tuesday maths", pupils, yearGroup: more.yearGroup });
  const cls = await ns.ownClass(pool, t.id, made.class_id);
  return { t, cls, sheet: made.sheet, pupils: await ns.classPupils(pool, cls.id) };
}
const FROM = `?app=${APP}&return_to=${encodeURIComponent(RETURN)}`;
const feed = async (ids) => (await pool.query(`select person_id, change, reason, class_id, apps from account_change where person_id = any($1::uuid[]) order by id`, [ids])).rows;

// --- made-up names and the PDF ------------------------------------------------------------

test("made-up names: colour and animal, never the same twice in a class, and no two pupils share an animal while there are enough", () => {
  const names = madeUpNames(40);
  assert.equal(new Set(names).size, 40);
  assert.equal(new Set(names.map((x) => x.split(" ")[1])).size, 40);
  for (const x of names) { const [c, a] = x.split(" "); assert.ok(COLOURS.includes(c) && ANIMALS.includes(a), x); }
  const all = madeUpNames(COLOURS.length * 2, names);
  assert.ok(!all.some((x) => names.includes(x)));
  assert.equal(nameKey("Red Goose"), "red-goose");
});

test("the PDF: a blank space for each name, a slip per pupil, brackets kept safe, 40 pupils on six pages", () => {
  const rows = madeUpNames(40).map((name, i) => ({ name, pin: String(100000 + i) }));
  const pdf = classPdf({ className: "Set (2) \\ maths", code: "K7MNP2", rows, site: "app.example.test" }).toString("latin1");
  assert.match(pdf, /^%PDF-1\.4/);
  assert.equal(pdf.match(/\/Type \/Page /g).length, 6);
  assert.match(pdf, /Pupil's name/);
  assert.match(pdf, /Keep this paper safe/);
  assert.ok(pdf.includes("Set \\(2\\) \\\\ maths"));
  for (const r of rows) assert.equal(pdf.split(`(${r.pin})`).length - 1, 2, "on the list and on a slip");
  // Every object is where the table at the end says it is.
  const at = [...pdf.slice(pdf.lastIndexOf("xref\n0")).matchAll(/^(\d{10}) 00000 n/gm)].map((m) => Number(m[1]));
  at.forEach((p, i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj`, p)));
});

// --- the teacher, through the pages ----------------------------------------------------------

test("from sign-up to a printed class: account, agreement, class, PINs and PDF", async () => {
  assert.match(await (await get(`/signup?app=${APP}`)).text(), /\/signup\/class\?app=/);
  assert.match(await (await get(`/signup/class${FROM}`)).text(), /Create my teacher account/);
  assert.equal((await post("/signup", null, { kind: "class_teacher", app: APP })).status, 400, "the Terms must be ticked");
  const agreeValue = /name="agree" value="([^"]+)"/.exec(await (await get("/signup/class")).text())[1].replaceAll("&quot;", '"');
  const off = await post("/signup", null, { kind: "class_teacher", app: APP, return_to: RETURN, agree: agreeValue });
  const kc = new URL(off.headers.get("location"));
  assert.match(kc.pathname, /registrations$/);
  const sub = randomUUID(), email = `new${tag}@example.test`;
  const idToken = await kcToken({ sub, email, email_verified: true, given_name: "Test", family_name: "Teacher", nonce: kc.searchParams.get("nonce"), aud: kc.searchParams.get("client_id") });
  const back = await fetch(`${base}/signup/callback?state=${kc.searchParams.get("state")}&code=${Buffer.from(idToken).toString("base64url")}`,
    { redirect: "manual", headers: { cookie: off.headers.get("set-cookie").split(";")[0] } });
  assert.equal(back.status, 303, await back.clone().text());
  assert.equal(back.headers.get("location"), `/account/classes${FROM}`);
  const acc = await one(`select * from account where keycloak_sub = $1`, [sub]);
  assert.equal(acc.email, email);
  assert.equal((await one(`select count(*)::int as n from legal_acceptance where account_id = $1 and context = 'class_teacher_signup'`, [acc.id])).n, 2);
  const cookie = back.headers.getSetCookie().find((c) => c.startsWith("ums_web=")).split(";")[0];
  const me = { cookie };

  // The agreement comes first.
  let page = await (await get(`/account/classes${FROM}`, me)).text();
  assert.match(page, /Do not type a pupil’s real name/);
  me.csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
  assert.equal((await post("/account/classes", me, { name: "Set 2", pupils: "4" })).status, 403, "no class before the agreement");
  assert.equal((await post("/account/classes/agree", me, { signer: "Test Teacher", version: ns.classAgreement.version })).status, 400);
  assert.equal((await post("/account/classes/agree", me, { signer: "Test Teacher", version: "old", agree: "yes" })).status, 400);
  assert.equal((await post("/account/classes/agree", me, { signer: "Test Teacher", version: ns.classAgreement.version, agree: "yes", app: APP, return_to: RETURN })).status, 303);
  const signed = await one(`select signer_name, version, ip from class_agreement where account_id = $1`, [acc.id]);
  assert.equal(signed.signer_name, "Test Teacher");
  assert.ok(signed.ip);

  page = await (await get(`/account/classes${FROM}`, me)).text();
  assert.match(page, /How many pupils\?/);
  assert.match(page, new RegExp(`Back to ${APP}`));
  for (const bad of [{ name: "", pupils: "4" }, { name: "a@b.test", pupils: "4" }, { name: "Set 2", pupils: "41" }, { name: "Set 2", pupils: "0" }, { name: "Set 2", pupils: "4", year: "14" }]) {
    assert.equal((await post("/account/classes", me, bad)).status, 400, JSON.stringify(bad));
  }
  const made = await post("/account/classes", me, { name: "Set 2", pupils: "4", year: "5", app: APP, return_to: RETURN });
  assert.equal(made.status, 303, await made.clone().text());
  const sheet = made.headers.get("location");
  page = await (await get(sheet, me)).text();
  const pins = [...page.matchAll(/<td>(\w+ \w+)<\/td><td><code>(\d+)<\/code>/g)].map((m) => [m[1], m[2]]);
  assert.equal(pins.length, 4);
  const code = /<strong>([B-Z2-9]{6})<\/strong>/.exec(page)[1];
  assert.ok([...users.values()].filter((u) => u.username?.startsWith(code.toLowerCase())).every((u) => u.noAccountPages), "no pupil can open Keycloak's account pages");
  for (const [name, pin] of pins) assert.equal([...users.values()].find((u) => u.username === `${code.toLowerCase()}.${nameKey(name)}`)?.pin, pin, name);
  const pdf = await get(sheet.replace("?", ".pdf?"), me);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.equal(pdf.headers.get("cache-control"), "no-store");
  const body = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
  for (const [name, pin] of pins) assert.ok(body.includes(`(${name})`) && body.includes(`(${pin})`));
  assert.ok(body.includes(`Go to ${APP}.example.test`));
  // Nobody else, and not once the hour is over.
  assert.equal((await get(sheet, await newTeacher())).status, 404);
  const row = await one(`select sealed from class_pin_sheet where account_id = $1`, [acc.id]);
  assert.ok(!row.sealed.includes(pins[0][1]), "PINs are sealed in the database");
  await pool.query(`update class_pin_sheet set expires_at = now() - interval '1 second' where account_id = $1`, [acc.id]);
  assert.equal((await get(sheet, me)).status, 410);
  assert.match(await (await get("/account", me)).text(), /My classes/);
  assert.match(await (await get("/account/classes/agreement", me)).text(), /Class agreement for teachers without a school/);
});

test("who can't: a pupil, an unchecked email address, staff at a school", async () => {
  const { pupils } = await classOf(1);
  const pupil = await one(`select * from account where id = $1`, [pupils[0].account_id]);
  assert.equal((await ns.mayRunClasses(pool, pupil)).reason, "pupil");
  assert.equal((await ns.mayRunClasses(pool, { ...(await newTeacher()), email_verified_at: null })).reason, "email");
  const t = await newTeacher();
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','S','GB') returning id`)).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code) values ($1,'S',$2,'GB') returning id`, [g, `s${++n}${tag}`])).id;
  const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'T') returning id`, [t.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [p, s]);
  assert.equal((await ns.mayRunClasses(pool, t)).reason, "school");
  await assert.rejects(agree(t), { code: "not_allowed_school" });
  assert.equal((await get("/account/classes", t)).status, 403);
});

test("the class page: new PINs, add and remove pupils, delete; each asks first and needs the form's own csrf", async () => {
  const { t, cls, pupils } = await classOf(3);
  const url = `/account/classes/${cls.id}`, [p, q] = pupils;
  const before = users.get(p.keycloak_sub).pin, qPin = users.get(q.keycloak_sub).pin;
  const page = await (await get(url, t)).text();
  for (const x of pupils) assert.ok(page.includes(x.name));
  assert.ok(!page.includes(before), "no PIN on the class page");
  assert.equal((await post(`${url}/pupils/${p.person_id}/pin`, { ...t, csrf: "no" }, { sure: "yes" })).status, 403);
  assert.match(await (await post(`${url}/pupils/${p.person_id}/pin`, t)).text(), /Make a new PIN/);
  assert.equal(users.get(p.keycloak_sub).pin, before, "asked, not done");
  const r = await post(`${url}/pupils/${p.person_id}/pin`, t, { sure: "yes" });
  const now = users.get(p.keycloak_sub);
  assert.match(await (await get(r.headers.get("location"), t)).text(), new RegExp(`<code>${now.pin}</code>`));
  assert.ok(now.loggedOut);
  assert.equal(users.get(q.keycloak_sub).pin, qPin, "the others keep theirs");
  assert.equal((await post(`${url}/pins`, t, { sure: "yes" })).status, 303);
  assert.ok(users.get(q.keycloak_sub).loggedOut);

  assert.equal((await post(`${url}/pupils`, t, { pupils: "38" })).status, 400, "40 at most");
  assert.equal((await post(`${url}/pupils`, t, { pupils: "2" })).status, 303);
  assert.equal((await ns.classPupils(pool, cls.id)).length, 5);

  assert.equal((await post(`${url}/pupils/${p.person_id}/remove`, t, { sure: "yes" })).status, 303);
  assert.equal(users.has(p.keycloak_sub), false);
  assert.deepEqual(await feed([p.person_id]), [{ person_id: p.person_id, change: "removed", reason: "class_pupil_removed", class_id: null, apps: [APP] }],
    "apps that take these classes hear of it, even if the pupil never signed in");

  const stranger = await newTeacher();
  for (const path of [url, `${url}/pins`, `${url}/delete`]) assert.equal((path === url ? await get(path, stranger) : await post(path, stranger, { sure: "yes" })).status, 404, path);

  const left = await ns.classPupils(pool, cls.id);
  assert.equal((await post(`${url}/delete`, t, { sure: "yes" })).status, 303);
  assert.equal(await one(`select 1 from class where id = $1`, [cls.id]), undefined);
  const rows = await feed(left.map((x) => x.person_id));
  assert.equal(rows.length, 4);
  for (const x of rows) assert.deepEqual([x.change, x.reason, x.class_id], ["removed", "class_deleted", cls.id]);
  for (const x of left) assert.equal(users.has(x.keycloak_sub), false);
});

test("the last pupil goes only with the class", async () => {
  const { t, cls, pupils } = await classOf(1);
  await assert.rejects(ns.removePupil({ account: t, classId: cls.id, personId: pupils[0].person_id }), { code: "last_pupil" });
});

test("if Keycloak fails half way, no class and no logins are left behind", async () => {
  const t = await newTeacher();
  await agree(t);
  const size = users.size;
  failPin = true;
  await assert.rejects(ns.createNoSchoolClass({ account: t, name: "Set 3", pupils: 12 }), /no pin today/);
  assert.equal(users.size, size);
  assert.deepEqual(await ns.myNoSchoolClasses(pool, t.id), []);
});

test(`${ns.MAX_CLASSES} classes at most`, async () => {
  const { t } = await classOf(1);
  for (let i = 1; i < ns.MAX_CLASSES; i++) await ns.createNoSchoolClass({ account: t, name: `Set ${i}`, pupils: 1 });
  await assert.rejects(ns.createNoSchoolClass({ account: t, name: "One more", pupils: 1 }), { code: "too_many_classes" });
});

// --- what apps get (the contract with Maths Ranger) ------------------------------------------------

test("GET /v1/installation says whether these classes are on, and their limits", async () => {
  const v = await (await fetch(`${base}/v1/installation`)).json();
  assert.equal(v.flows.teacher_no_school, true);
  assert.deepEqual(v.teacher_no_school, { enabled: true, max_classes: 10, max_pupils: 40, unused_delete_days: 90 });
});

test("the teacher in an app: group, token, classes, members, settings; the app can't change the class", async () => {
  const { t, cls, pupils } = await classOf(2, { yearGroup: "6" });
  const groups = await api("/v1/me/groups", await signedIn(t.keycloak_sub));
  const place = await one(`select id, group_id from person where account_id = $1`, [t.id]);
  assert.deepEqual(groups.body.groups, [{ group_id: place.group_id, name: "My classes", kind: "no_school", person_id: place.id, schools: [],
    caps: [{ r: "teacher", school: null, classes: [cls.id] }], data_state: "no_school", read_only_until: null }]);
  assert.ok((await api("/v1/me/apps", await signedIn(t.keycloak_sub))).status === 200);

  const c = await context(t.keycloak_sub);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const claims = decodeJwt(c.token);
  assert.equal(claims.data, "no_school");
  assert.equal(claims.flow, "teacher_no_school", "the flow the app's function switches go by");
  assert.equal(claims.sub, place.id);
  assert.deepEqual(claims.caps, [{ r: "teacher", school: null, classes: [cls.id] }]);

  assert.equal((await api("/v1/me/person", c.token)).body.group_kind, "no_school");
  const mine = (await api("/v1/me/classes", c.token)).body.classes;
  assert.equal(mine.length, 1);
  const { id, code, name, year_group: year, role, school_id: sid, school_name: sname, join_code: jc, join_url: ju, licensed, no_school: no, delete_on: del, manage_url: url } = mine[0];
  assert.deepEqual({ id, code, name, year, role, sid, sname, jc, ju, licensed, no, url },
    { id: cls.id, code: cls.code, name: "Tuesday maths", year: 6, role: "teacher", sid: null, sname: null, jc: null, ju: null, licensed: null, no: true, url: `${base}/account/classes/${cls.id}` });
  assert.match(del, /^\d{4}-\d\d-\d\d$/);
  assert.equal(Math.round((new Date(del) - Date.now()) / 86_400_000) >= 89, true);

  // Reading the members counts as using the class.
  await pool.query(`update class set last_used_at = now() - interval '50 days' where id = $1`, [cls.id]);
  const m = await api(`/v1/classes/${cls.id}/members`, c.token);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const p = m.body.members.find((x) => x.person_id === pupils[0].person_id);
  assert.deepEqual([p.role, p.given_name, p.family_name ?? null, p.email ?? null, p.username], ["pupil", pupils[0].name, null, null, `${cls.code.toLowerCase()}.${nameKey(pupils[0].name)}`]);
  assert.ok(Date.now() - (await one(`select last_used_at from class where id = $1`, [cls.id])).last_used_at < 60_000);

  // Reading them with use=false doesn't, nor does the list of classes. Anything else does.
  const daysAgo = async () => Math.round((Date.now() - (await one(`select last_used_at from class where id = $1`, [cls.id])).last_used_at) / 86_400_000);
  await pool.query(`update class set last_used_at = now() - interval '50 days' where id = $1`, [cls.id]);
  const quiet = await api(`/v1/classes/${cls.id}/members?use=false`, c.token);
  assert.deepEqual([quiet.status, quiet.body.members], [200, m.body.members]);
  await api("/v1/me/classes", c.token);
  assert.equal(await daysAgo(), 50);
  await api(`/v1/classes/${cls.id}/members?use=true`, c.token);
  assert.equal(await daysAgo(), 0);

  const settings = (await api("/v1/me/school-settings", c.token)).body;
  assert.deepEqual(settings.schools, []);
  assert.deepEqual(settings.no_school, { pupils: { leaderboards: false, rankings: false, sharing: false }, teacher_messages: false, data_use: { anonymised: false, identifiable: false } });

  for (const [path, body] of [["/v1/classes", { name: "x" }], [`/v1/classes/${cls.id}/pupils`, [{ given_name: "Real" }]], [`/v1/persons/${pupils[0].person_id}/pin`, {}], [`/v1/persons/${pupils[0].person_id}/password`, {}]]) {
    const r = await api(path, c.token, body);
    assert.deepEqual([r.status, r.body.error, r.body.details?.url ?? r.body.url], [403, "use_ums_class_page", `${base}/account/classes`], path);
  }
  const other = await classOf(1);
  assert.ok([403, 404].includes((await api(`/v1/classes/${other.cls.id}/members`, c.token)).status), "not another teacher's class");
});

test("the pupil in an app: a made-up name, counts as a young pupil, and signing in keeps the class", async () => {
  const { cls, pupils } = await classOf(2);
  await pool.query(`update class set last_used_at = now() - interval '80 days' where id = $1`, [cls.id]);
  const c = await context(pupils[0].keycloak_sub);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.deepEqual(decodeJwt(c.token).caps, [{ r: "pupil", school: null, classes: [cls.id] }]);
  assert.ok(Date.now() - (await one(`select last_used_at from class where id = $1`, [cls.id])).last_used_at < 60_000);
  const me = (await api("/v1/me/person", c.token)).body;
  assert.deepEqual([me.given_name, me.family_name], [pupils[0].name, null]);
  const mine = (await api("/v1/me/classes", c.token)).body.classes[0];
  assert.deepEqual([mine.role, mine.manage_url, mine.no_school], ["pupil", null, true]);
  assert.equal((await api("/v1/me/school-settings", c.token)).body.pupil.older, false);
  assert.equal((await api(`/v1/classes/${cls.id}/members`, c.token)).status, 403);
});

test("an app that isn't ticked for these classes doesn't get them", async () => {
  const { t } = await classOf(1);
  assert.deepEqual((await api("/v1/me/groups", await signedIn(t.keycloak_sub, OTHER))).body.groups, []);
  const c = await context(t.keycloak_sub, OTHER);
  assert.deepEqual([c.status, c.body.error], [403, "app_not_for_no_school"]);
});

// Leroy, Dec 30 2026: "it should be refused by UMS".
test("a teacher from an app that doesn't take these classes: no account, no class, no pupils; their classes stay, and UMS's own pages work", async () => {
  const from = `?app=${OTHER}`, title = new RegExp(`${OTHER} isn&#39;t open for sign-up yet`);
  const isRefused = async (r) => { assert.equal(r.status, 403); assert.match(await r.text(), title); };
  await isRefused(await get(`/signup${from}`));
  await isRefused(await get(`/signup/class${from}`));
  const v = currentVersions();
  await isRefused(await post("/signup", null, { kind: "class_teacher", app: OTHER, agree: `terms:${v.terms};privacy:${v.privacy}` }));
  const t = await newTeacher();
  const first = await get(`/account/classes${from}`, t);
  assert.equal(first.status, 403);
  assert.match(await first.text(), /isn&#39;t open for sign-up yet, so you can't make a class from there/);
  assert.equal((await post("/account/classes/agree", t, { app: OTHER, signer: "Test Teacher", agree: "yes", version: ns.classAgreement.version })).status, 403);
  assert.equal((await one(`select count(*)::int as n from class_agreement where account_id = $1`, [t.id])).n, 0);

  const made = await classOf(2), logins = users.size;
  assert.equal((await post("/account/classes", made.t, { app: OTHER, name: "Friday maths", pupils: "3" })).status, 403);
  assert.equal((await post(`/account/classes/${made.cls.id}/pupils`, made.t, { app: OTHER, pupils: "1" })).status, 403);
  assert.deepEqual([(await ns.myNoSchoolClasses(pool, made.t.id)).length, (await ns.classPupils(pool, made.cls.id)).length, users.size], [1, 2, logins]);
  const page = await (await get(`/account/classes${from}`, made.t)).text();
  assert.ok(page.includes(made.cls.code), "their class is still there to look after");
  assert.equal((await post(`/account/classes/${made.cls.id}/pupils`, made.t, { pupils: "1" })).status, 303, "from UMS itself");
});

test("switched off in the app while the teacher is at Keycloak: no UMS account, and the new login goes again; an older login stays", async () => {
  const v = currentVersions();
  const signUp = async (createdTimestamp) => {
    const off = await post("/signup", null, { kind: "class_teacher", app: APP, agree: `terms:${v.terms};privacy:${v.privacy}` });
    const kc = new URL(off.headers.get("location")), sub = randomUUID();
    users.set(sub, { createdTimestamp: createdTimestamp ?? Date.now() });
    await pool.query(`update app set no_school_classes = false where code = $1`, [APP]);
    const idToken = await kcToken({ sub, email: `late${++n}${tag}@example.test`, email_verified: true, nonce: kc.searchParams.get("nonce"), aud: kc.searchParams.get("client_id") });
    const r = await fetch(`${base}/signup/callback?state=${kc.searchParams.get("state")}&code=${Buffer.from(idToken).toString("base64url")}`,
      { redirect: "manual", headers: { cookie: off.headers.get("set-cookie").split(";")[0] } });
    await pool.query(`update app set no_school_classes = true where code = $1`, [APP]);
    assert.equal((await one(`select count(*)::int as n from account where keycloak_sub = $1`, [sub])).n, 0);
    return { status: r.status, html: await r.text(), sub };
  };
  const late = await signUp();
  assert.equal(late.status, 403);
  assert.match(late.html, new RegExp(`${APP} isn&#39;t open for sign-up yet`));
  assert.match(late.html, /No account was made\./);
  assert.equal(users.has(late.sub), false);
  const older = await signUp(Date.now() - 86_400_000);
  assert.equal(older.status, 403);
  assert.ok(users.has(older.sub));
});

// --- 90 days --------------------------------------------------------------------------------------------

test("a class nobody used for 90 days goes with its pupils; a used one and the teacher stay", async () => {
  const { t, cls, pupils } = await classOf(2);
  const kept = await classOf(1, { teacher: t, name: "In use" });
  await pool.query(`update class set last_used_at = now() - interval '89 days' where id = $1`, [cls.id]);
  assert.ok(!(await ns.runUnusedClasses()).deleted.includes(cls.id), "89 days: not yet");
  await pool.query(`update class set last_used_at = now() - interval '91 days' where id = $1`, [cls.id]);
  assert.deepEqual((await ns.runUnusedClasses()).deleted, [cls.id]);
  const rows = await feed(pupils.map((p) => p.person_id));
  assert.equal(rows.length, 2);
  for (const x of rows) assert.deepEqual([x.change, x.reason, x.class_id, x.apps], ["removed", "class_unused_90_days", cls.id, [APP]]);
  for (const p of pupils) assert.equal(await one(`select 1 from account where id = $1`, [p.account_id]), undefined);
  for (const p of pupils) assert.equal(users.has(p.keycloak_sub), false);
  assert.deepEqual((await ns.myNoSchoolClasses(pool, t.id)).map((c) => c.id), [kept.cls.id]);

  // The same, as an app reads it.
  const token = await kcToken({ sub: randomUUID(), azp: APP, preferred_username: `service-account-${APP}` });
  const changes = (await api("/v1/apps/changes?after=0&limit=500", token)).body.changes;
  assert.ok(changes.some((x) => x.person_id === pupils[0].person_id && x.change === "removed" && x.reason === "class_unused_90_days" && x.class_id === cls.id));
});

test("an app that is unticked later still hears about every pupil of a teacher who used it; one that was never ticked hears nothing", async () => {
  const LATER = `later${++n}${tag}`, NEVER = `never${n}${tag}`;
  for (const [code, takes] of [[LATER, true], [NEVER, false]]) {
    await pool.query(`insert into app (code, name, keycloak_client_id, approved, no_school_classes) values ($1,$1,$1,true,$2)`, [code, takes]);
  }
  const { t, cls, pupils } = await classOf(2), other = await classOf(1);
  assert.equal((await context(t.keycloak_sub, LATER)).status, 200);
  // The teacher also uses the app that was never ticked, for something else.
  await pool.query(`insert into app_access (account_id, app_code, status, source) values ($1,$2,'active','first_sign_in')`, [t.id, NEVER]);
  await pool.query(`update app set no_school_classes = false where code = $1`, [LATER]);
  await ns.deleteOwnClass({ account: t, classId: cls.id });
  await ns.deleteOwnClass({ account: other.t, classId: other.cls.id });
  // Nobody signed in as a pupil, but the teacher could have set them work.
  assert.deepEqual((await feed(pupils.map((p) => p.person_id))).map((x) => x.apps), [[APP, LATER].sort(), [APP, LATER].sort()]);
  assert.ok((await classRows(cls.id)).at(-1).apps.includes(LATER));
  assert.deepEqual((await feed([other.pupils[0].person_id]))[0].apps, [APP], "not about a teacher who never used it");
});

const classRows = async (id) => (await pool.query(`select person_id, change, reason, class_id, apps from account_change where class_id = $1 order by id`, [id])).rows;

test("apps hear of every deleted class once, after its pupils, and the teacher isn't removed", async () => {
  const { t, cls, pupils } = await classOf(2);
  const teacher = (await one(`select id from person where account_id = $1`, [t.id])).id;
  await ns.deleteOwnClass({ account: t, classId: cls.id });
  const rows = await classRows(cls.id);
  assert.deepEqual(rows.map((x) => x.change), ["removed", "removed", "class_removed"]);
  assert.deepEqual(rows.slice(0, 2).map((x) => x.person_id).sort(), pupils.map((p) => p.person_id).sort());
  assert.deepEqual(rows[2], { person_id: teacher, change: "class_removed", reason: "class_deleted", class_id: cls.id, apps: [APP] });
  assert.ok(await one(`select 1 from person where id = $1`, [teacher]));
});

test("apps also hear of a deleted class with no pupils left", async () => {
  const { t, cls, pupils } = await classOf(1);
  const teacher = (await one(`select id from person where account_id = $1`, [t.id])).id;
  // The teacher can't remove the last pupil, but a site admin can remove any person.
  await tx((db) => removePerson(db, pupils[0].person_id, { adminAccountId: null, deleteLogin: async () => {} }));
  assert.deepEqual(await classRows(cls.id), []);
  await pool.query(`update class set last_used_at = now() - interval '91 days' where id = $1`, [cls.id]);
  assert.deepEqual((await ns.runUnusedClasses()).deleted, [cls.id]);
  assert.deepEqual(await classRows(cls.id), [{ person_id: teacher, change: "class_removed", reason: "class_unused_90_days", class_id: cls.id, apps: [APP] }]);
});

test("the 90-day job really deletes, whatever the retention jobs' preview setting says", async () => {
  const { config } = await import("../src/config.js");
  assert.equal(config.retention.jobs, "preview", "the default, which these tests run with");
  const { cls } = await classOf(1);
  await pool.query(`update class set last_used_at = now() - interval '91 days' where id = $1`, [cls.id]);
  await ns.runUnusedClasses();
  assert.equal(await one(`select 1 from class where id = $1`, [cls.id]), undefined);
});

test("a school's class never counts as unused, however old it is", async () => {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','S','GB') returning id`)).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code) values ($1,'S',$2,'GB') returning id`, [g, `s${++n}${tag}`])).id;
  const c = (await one(`insert into class (school_id, group_id, name, code) values ($1,$2,'Old','OLD1') returning id`, [s, g])).id;
  await ns.touchClasses(pool, [c]);
  assert.equal((await one(`select last_used_at from class where id = $1`, [c])).last_used_at, null);
  assert.ok(!(await ns.runUnusedClasses({ now: new Date(Date.now() + 3650 * 86_400_000) })).deleted.includes(c));
});

test("removing the teacher takes their classes, pupils and logins with them, and ends the agreement record", async () => {
  const { t, cls, pupils } = await classOf(2);
  const place = await one(`select id from person where account_id = $1`, [t.id]);
  const gone = [];
  await tx((db) => removePerson(db, place.id, { adminAccountId: null, pupilLogins: true, deleteLogin: async (sub) => { gone.push(sub); } }));
  assert.equal(await one(`select 1 from class where id = $1`, [cls.id]), undefined);
  assert.deepEqual(gone.sort(), [t.keycloak_sub, ...pupils.map((p) => p.keycloak_sub)].sort());
  // The class first, then the teacher, whom apps can tell from any other removal.
  const [last, ...rest] = (await feed([place.id, ...pupils.map((p) => p.person_id)])).reverse();
  assert.deepEqual(last, { person_id: place.id, change: "removed", reason: "class_teacher_removed", class_id: null, apps: [APP] });
  assert.deepEqual(rest.map((x) => [x.change, x.reason, x.class_id]), [["class_removed", "class_deleted", cls.id], ["removed", "class_deleted", cls.id], ["removed", "class_deleted", cls.id]]);
  assert.ok((await one(`select ended_at from class_agreement where account_id = $1`, [t.id])).ended_at);
});

const daysAgo = (d) => new Date(Date.now() - d * 86_400_000);
const accountRow = (id) => one(`select status, closed_at, delete_after from account where id = $1`, [id]);

test("the teacher closes their own account on the page: nobody signs in any more, and it is all deleted 90 days later", async () => {
  const { t, cls, pupils } = await classOf(2);
  const teacher = (await one(`select id from person where account_id = $1`, [t.id])).id;
  const everyone = [teacher, ...pupils.map((p) => p.person_id)], subs = [t.keycloak_sub, ...pupils.map((p) => p.keycloak_sub)];
  assert.match(await (await get("/account/classes", t)).text(), /Close my account/);
  const ask = await (await post("/account/classes/close-account", t)).text();
  assert.match(ask, /Close your account\?/);
  assert.match(ask, /We delete your account in 90 days/);
  assert.match(ask, /it may go sooner than your account/);
  assert.match(ask, /If you change your mind before then, write to privacy@mr-salih\.org/);
  assert.equal((await accountRow(t.id)).status, "active", "nothing happens before the second click");

  const done = await post("/account/classes/close-account", t, { sure: "yes" });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Your account is closed/);
  const row = await accountRow(t.id);
  assert.equal(row.status, "suspended");
  assert.equal(row.delete_after - row.closed_at, 90 * 86_400_000);
  for (const sub of subs) {
    assert.ok(users.get(sub).enabled === false && users.get(sub).loggedOut);
    const refused = await context(sub);
    assert.deepEqual([refused.status, refused.body.error], [403, "account_not_active"], "also with a Keycloak token from before");
  }
  assert.equal((await get("/account/classes", t)).status, 303, "signed out");
  assert.ok(await one(`select 1 from class where id = $1`, [cls.id]), "nothing is deleted yet");
  assert.deepEqual((await feed(everyone)).map((x) => [x.change, x.reason]), Array(3).fill(["archived", "login_suspended"]));
  assert.equal((await one(`select ended_at from class_agreement where account_id = $1`, [t.id])).ended_at, null);

  // The day before, nothing. On the day, the class goes first and then the teacher.
  const { runUnusedClasses, runClosedAccounts } = ns;
  await runClosedAccounts({ now: new Date(row.delete_after - 60_000) });
  assert.ok(await one(`select 1 from account where id = $1`, [t.id]));
  await runUnusedClasses({ now: new Date(+row.delete_after + 1000) });
  assert.equal(await one(`select 1 from class where id = $1`, [cls.id]), undefined, "never later than the account");
  assert.ok((await runClosedAccounts({ now: row.delete_after })).deleted.includes(t.id));
  assert.equal(await one(`select 1 from account where id = any($1::uuid[])`, [[t.id, ...pupils.map((p) => p.account_id)]]), undefined);
  for (const sub of subs) assert.ok(!users.has(sub));
  assert.deepEqual((await feed(everyone)).slice(3).map((x) => [x.change, x.reason]),
    [["removed", "class_unused_90_days"], ["removed", "class_unused_90_days"], ["class_removed", "class_unused_90_days"], ["removed", "class_teacher_removed"]]);
  const record = await one(`select signer_name, ended_at from class_agreement where account_id = $1`, [t.id]);
  assert.ok(record.ended_at && record.signer_name === "Test Teacher");
});

test("a class goes 90 days after its last use while its teacher's account is closed, and any class left goes with the account", async () => {
  const { t, cls, pupils } = await classOf(1);
  const second = await classOf(1, { teacher: t, name: "Set 3" });
  await pool.query(`update class set last_used_at = $2 where id = $1`, [cls.id, daysAgo(60)]);
  const { delete_after } = await ns.closeOwnAccount({ account: t });
  await ns.runUnusedClasses({ now: new Date(Date.now() + 31 * 86_400_000) });
  assert.equal(await one(`select 1 from class where id = $1`, [cls.id]), undefined);
  assert.ok(await one(`select 1 from class where id = $1`, [second.cls.id]));
  assert.ok(!users.has(pupils[0].keycloak_sub));
  // The class sweep hasn't run: the account's own job takes the last class and its pupils' logins.
  assert.ok((await ns.runClosedAccounts({ now: delete_after })).deleted.includes(t.id));
  assert.equal(await one(`select 1 from class where id = $1`, [second.cls.id]), undefined);
  assert.ok(!users.has(second.pupils[0].keycloak_sub));
});

test("closing sends the teacher an email with the date and how to undo it", async () => {
  const { t } = await classOf(1);
  const sent = [];
  const { delete_after } = await ns.closeOwnAccount({ account: t, sendMail: async (m) => { sent.push(m); } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, t.email);
  assert.ok(sent[0].text.includes(delete_after.toISOString().slice(0, 10)));
  assert.match(sent[0].text, /If you change your mind[\s\S]*privacy@mr-salih\.org/);
  const other = await classOf(1);
  await ns.closeOwnAccount({ account: other.t, sendMail: async () => { throw new Error("no mail today"); } });
  assert.equal((await accountRow(other.t.id)).status, "suspended", "an email that fails doesn't undo it");
});

test("a site admin switches a closed account on again: the pupils come back too, except where the class code was closed", async () => {
  const { t, cls, pupils } = await classOf(2);
  const shut = await classOf(1, { teacher: t, name: "Finished" });
  await ns.setCodeOpen({ account: t, classId: shut.cls.id, open: false });
  // One pupil was already switched off by a site admin, for another reason.
  await pool.query(`update account set status = 'suspended' where id = $1`, [pupils[1].account_id]);
  await ns.closeOwnAccount({ account: t });

  const { admin } = await import("../src/admin.js");
  const route = admin.stack.find((l) => l.route?.path === "/accounts/:id/status").route.stack.at(-1).handle;
  const boss = await newTeacher();
  // The route calls Keycloak itself, so its calls go to the stand-in.
  const { config } = await import("../src/config.js"), realFetch = globalThis.fetch;
  globalThis.fetch = (url, how) => realFetch(String(url).replace(config.keycloak.internalUrl, kcUrl), how);
  const answer = await new Promise((resolve, reject) => {
    const res = { status(s) { this.code = s; return this; }, json: (b) => resolve(b), set() { return this; } };
    Promise.resolve(route({ params: { id: t.id }, body: { status: "active" }, query: {}, headers: {}, get: () => undefined, adminAccountId: boss.id }, res, reject)).catch(reject);
  }).finally(() => { globalThis.fetch = realFetch; });
  assert.deepEqual(answer, { account: { id: t.id, status: "active" } });

  assert.deepEqual(await accountRow(t.id), { status: "active", closed_at: null, delete_after: null });
  assert.deepEqual(await accountRow(pupils[0].account_id), { status: "active", closed_at: null, delete_after: null });
  assert.equal(users.get(pupils[0].keycloak_sub).enabled, true);
  assert.equal((await context(pupils[0].keycloak_sub)).status, 200);
  assert.equal((await accountRow(pupils[1].account_id)).status, "suspended");
  assert.equal((await accountRow(shut.pupils[0].account_id)).status, "active");
  assert.equal(users.get(shut.pupils[0].keycloak_sub).enabled, false, "the class code is still closed");
  assert.deepEqual((await feed([pupils[0].person_id])).map((x) => [x.change, x.reason]), [["archived", "login_suspended"], ["restored", "login_active"]]);
  assert.ok(!(await ns.runClosedAccounts({ now: new Date(Date.now() + 91 * 86_400_000) })).deleted.includes(t.id));
  assert.ok(await one(`select 1 from class where id = $1`, [cls.id]));
});

test("a teacher who also uses the account for something else keeps the login and deletes the classes at once", async () => {
  const { t, pupils } = await classOf(1);
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','S','GB') returning id`)).id;
  await pool.query(`insert into person (account_id, group_id, given_name) values ($1,$2,'T')`, [t.id, g]);
  await assert.rejects(ns.closeOwnAccount({ account: t }), { code: "cannot_close_account" });
  assert.match(await (await get("/account/classes", t)).text(), /Delete all my classes/);
  assert.equal((await post("/account/classes/close-account", t, { sure: "yes" })).status, 303);
  assert.equal((await accountRow(t.id)).status, "active");
  assert.ok(users.has(t.keycloak_sub) && !users.has(pupils[0].keycloak_sub));
  assert.ok((await one(`select ended_at from class_agreement where account_id = $1`, [t.id])).ended_at);
});

test("if Keycloak can't be reached, the account doesn't close, and a due one is tried again", async () => {
  const { t, cls, pupils } = await classOf(2);
  await assert.rejects(ns.closeOwnAccount({ account: t, kc: { ...kcFake, endUserSessions: async (id) => { if (id === pupils[1].keycloak_sub) throw new Error("Keycloak is down"); } } }));
  for (const id of [t.id, ...pupils.map((p) => p.account_id)]) assert.deepEqual(await accountRow(id), { status: "active", closed_at: null, delete_after: null });
  for (const sub of [t.keycloak_sub, ...pupils.map((p) => p.keycloak_sub)]) assert.notEqual(users.get(sub).enabled, false);

  await ns.closeOwnAccount({ account: t, now: daysAgo(91) });
  assert.ok(!(await ns.runClosedAccounts({ deleteLogin: async () => { throw new Error("Keycloak is down"); } })).deleted.includes(t.id));
  assert.ok(await one(`select 1 from class where id = $1`, [cls.id]));
  assert.ok((await ns.runClosedAccounts()).deleted.includes(t.id));
});

test("the home accounts' close page sends a teacher to My classes, and its job leaves their closed account alone", async () => {
  const { t, cls } = await classOf(1);
  const page = await get("/account/close", t);
  assert.equal(page.status, 403);
  assert.match(await page.text(), /You have classes of your own\. Close your account under My classes\./);
  await ns.closeOwnAccount({ account: t, now: daysAgo(91) });
  const home = await import("../src/closeaccount.js");
  assert.ok(!(await home.runClosedAccounts()).deleted.includes(t.id));
  assert.ok(await one(`select 1 from class where id = $1`, [cls.id]));
  assert.ok((await ns.runClosedAccounts()).deleted.includes(t.id));
});

test("no job can remove a teacher and leave the pupils' logins behind", async () => {
  const { t, cls } = await classOf(1);
  const place = await one(`select id from person where account_id = $1`, [t.id]);
  await assert.rejects(tx((db) => removePerson(db, place.id, { deleteLogin: async () => {} })), { code: "pupil_logins" });
  assert.ok(await one(`select 1 from class where id = $1`, [cls.id]));
});

// --- the class code -------------------------------------------------------------------------------------------

test("the teacher closes the class code and opens it again; a full class stays open", async () => {
  const { t, cls, pupils } = await classOf(ns.MAX_PUPILS);
  const sub = pupils[0].keycloak_sub, teacherSub = t.keycloak_sub;
  assert.equal((await context(sub)).status, 200, "every slot is in use and the code is open");
  let page = await (await get(`/account/classes/${cls.id}`, t)).text();
  assert.match(page, /Close the class code/);

  assert.equal((await post(`/account/classes/${cls.id}/code`, t, { open: "no" })).status, 303);
  assert.ok(pupils.every((p) => users.get(p.keycloak_sub).enabled === false && users.get(p.keycloak_sub).loggedOut));
  const refused = await context(sub);
  assert.deepEqual([refused.status, refused.body.error], [403, "class_code_closed"]);
  const c = await context(teacherSub);
  assert.equal(c.status, 200, "the teacher still sees the class");
  assert.equal((await api("/v1/me/classes", c.token)).body.classes[0].code_open, false);
  page = await (await get(`/account/classes/${cls.id}`, t)).text();
  assert.match(page, /Open the class code/);
  assert.doesNotMatch(page, /Add pupils/);

  assert.equal((await post(`/account/classes/${cls.id}/code`, t, { open: "yes" })).status, 303);
  assert.ok(pupils.every((p) => users.get(p.keycloak_sub).enabled));
  assert.equal((await context(sub)).status, 200);
  assert.equal((await api("/v1/me/classes", c.token)).body.classes[0].code_open, true);
});

test("a closed class takes no new pupils, another teacher can't open it, and it stays closed if Keycloak fails", async () => {
  const { t, cls } = await classOf(1);
  await ns.setCodeOpen({ account: t, classId: cls.id, open: false });
  await assert.rejects(ns.addPupils({ account: t, classId: cls.id, pupils: 1 }), { code: "class_code_closed" });
  await assert.rejects(ns.setCodeOpen({ account: await newTeacher(), classId: cls.id, open: true }), { code: "not_found" });
  failEnable = true;
  await assert.rejects(ns.setCodeOpen({ account: t, classId: cls.id, open: true }));
  assert.ok((await ns.ownClass(pool, t.id, cls.id)).code_closed_at);
});

// --- the approved texts ------------------------------------------------------------------------------------------

test("a teacher who accepted an older version accepts the new one before another class or more pupils; their class keeps working", async () => {
  const { t, cls, pupils } = await classOf(1);
  // As if they had accepted the version before this one. The record itself can't be changed.
  await owner.query(`alter table class_agreement disable trigger class_agreement_locked`);
  await pool.query(`update class_agreement set version = '1' where account_id = $1`, [t.id]);
  await owner.query(`alter table class_agreement enable trigger class_agreement_locked`);
  assert.match(await (await get("/account/classes", t)).text(), /The class agreement has changed\. Read and accept it/);
  await assert.rejects(ns.createNoSchoolClass({ account: t, name: "Next", pupils: 1 }), { code: "agreement_required" });
  await assert.rejects(ns.addPupils({ account: t, classId: cls.id, pupils: 1 }), { code: "agreement_required" });
  assert.equal((await context(pupils[0].keycloak_sub)).status, 200, "the pupils still sign in");
  assert.equal((await get(`/account/classes/${cls.id}`, t)).status, 200);

  const page = await (await get("/account/classes/agree", t)).text();
  assert.match(page, /Version 3, approved 28 December 2026\./);
  assert.ok(page.includes("5.1 You can delete a pupil, delete a class or close your account at any time. When you close your account, you and your pupils can no longer sign in. We delete the account 90 days later."));
  await agree(t);
  const rows = (await pool.query(`select version, ended_at from class_agreement where account_id = $1 order by version`, [t.id])).rows;
  assert.deepEqual(rows, [{ version: "1", ended_at: null }, { version: "3", ended_at: null }], "both records are kept");
  await ns.addPupils({ account: t, classId: cls.id, pupils: 1 });
});

test("the agreement is version 3, with its own words beside the box, which is not ticked", async () => {
  const t = await newTeacher();
  const page = await (await get("/account/classes", t)).text();
  assert.match(page, /Version 3, approved 28 December 2026\./);
  assert.match(page, /I will keep the printed class list safe\./);
  assert.match(page, /<input class="kp-checkbox" type="checkbox" name="agree" value="yes" required>/);
  assert.match(page, /<h4>Are you worried about something\?<\/h4>/, "with the pupils' notice, which the teacher shows parents (3.5)");
  assert.doesNotMatch(page, /draft/i);
});

// --- product emails (company design rule 4) ------------------------------------------------------------------

test("product emails: a separate, empty box at sign-up; the choice and its date are kept, and can change", async () => {
  const accept = { version: ns.classAgreement.version, signer: "Test Teacher", agree: "yes" };
  const box = (html) => /<input class="kp-checkbox" type="checkbox" name="product_emails" value="yes"( checked)?>/.exec(html);
  const audits = async (t) => (await pool.query(`select after from audit_log where actor_account_id = $1 and action = 'noschool.product_emails' order by id`, [t.id])).rows.map((r) => r.after.agreed);

  // Not ticked: accepted all the same, and "no" is stored.
  const no = await newTeacher();
  const page = await (await get("/account/classes", no)).text();
  assert.ok(box(page), "its own box, not required");
  assert.equal(box(page)[1], undefined, "and empty");
  assert.equal(await ns.productEmails(pool, no.id), null, "never asked means no");
  assert.equal((await post("/account/classes/agree", no, accept)).status, 303);
  assert.equal((await ns.productEmails(pool, no.id)).agreed, false);
  assert.ok(Date.now() - (await ns.productEmails(pool, no.id)).chosen_at < 60_000);

  // Ticked, but the agreement's box forgotten: nothing is stored, and the tick is still there.
  const t = await newTeacher();
  const again = await (await post("/account/classes/agree", t, { ...accept, agree: "", product_emails: "yes" })).text();
  assert.equal(box(again)[1], " checked");
  assert.equal(await ns.productEmails(pool, t.id), null);
  assert.equal((await post("/account/classes/agree", t, { ...accept, product_emails: "yes" })).status, 303);
  assert.equal((await ns.productEmails(pool, t.id)).agreed, true);
  assert.equal((await one(`select wording from product_email_choice where account_id = $1`, [t.id])).wording, ns.PRODUCT_EMAILS);

  // Saving the same choice keeps its date; changing it gives a new one.
  await pool.query(`update product_email_choice set chosen_at = now() - interval '40 days' where account_id = $1`, [t.id]);
  const old = (await ns.productEmails(pool, t.id)).chosen_at;
  await post("/account/classes/product-emails", t, { product_emails: "yes" });
  assert.deepEqual((await ns.productEmails(pool, t.id)).chosen_at, old);
  assert.equal(box(await (await get("/account/classes", t)).text())[1], " checked");
  const saved = await post("/account/classes/product-emails", t);
  assert.equal(saved.headers.get("location"), "/account/classes?done=emails#emails");
  assert.match(await (await get("/account/classes?done=emails", t)).text(), /Saved\. We won't email you news about our apps\./);
  const now = await ns.productEmails(pool, t.id);
  assert.equal(now.agreed, false);
  assert.ok(now.chosen_at > old);
  assert.deepEqual(await audits(t), [true, false]);

  // A new version of the agreement doesn't ask again, or change the choice.
  await post("/account/classes/product-emails", t, { product_emails: "yes" });
  await owner.query(`alter table class_agreement disable trigger class_agreement_locked`);
  await pool.query(`update class_agreement set version = '1' where account_id = $1`, [t.id]);
  await owner.query(`alter table class_agreement enable trigger class_agreement_locked`);
  assert.equal(box(await (await get("/account/classes/agree", t)).text()), null);
  await post("/account/classes/agree", t, accept);
  assert.equal((await ns.productEmails(pool, t.id)).agreed, true);

  // It is in their own export, and goes with the account.
  const { selfExport } = await import("../src/exports.js");
  assert.equal((await selfExport(pool, t.id)).product_emails.agreed, true);
  await ns.closeOwnAccount({ account: t, now: daysAgo(91) });
  await ns.runClosedAccounts();
  assert.equal(await ns.productEmails(pool, t.id), null);
});

test("product emails: only a teacher who accepted the agreement has the choice", async () => {
  const t = await newTeacher();
  assert.equal((await post("/account/classes/product-emails", t, { product_emails: "yes" })).status, 403);
  assert.equal(await ns.productEmails(pool, t.id), null);
});

test("the class sign-in page shows the pupil notice, word for word", async () => {
  const plain = (h) => h.replace(/<[^>]+>/g, " ").replace(/&(ldquo|rdquo|rsquo|quot|#39);/g, (_, k) => ({ ldquo: "“", rdquo: "”", rsquo: "’", quot: '"', "#39": "'" })[k]).replace(/\s+/g, " ").trim();
  const ftl = readFileSync(new URL("../../keycloak/themes/dino/login/pupil-class.ftl", import.meta.url), "utf8");
  const shown = plain(/<\/h2>([\s\S]*?)<\/section>/.exec(ftl)[1]);
  assert.equal(shown, plain(notice("no-school").sections.map((s) => `${s.heading} ${s.html}`).join(" ")));
  const page = await (await get("/legal/pupils/no-school")).text();
  assert.match(page, /<a href="https:\/\/www\.childline\.org\.uk"/);
  assert.doesNotMatch(page, /What each app keeps/);
});

test("these pupils are in no activity totals", async () => {
  const { pupils } = await classOf(1);
  assert.equal((await context(pupils[0].keycloak_sub)).status, 200);
  const p = await one(`select group_id from person where id = $1`, [pupils[0].person_id]);
  assert.equal((await one(`select count(*)::int as n from activity_event where group_id = $1`, [p.group_id])).n, 1);
  const r = await activityTotals(pool, { groupId: p.group_id });
  assert.deepEqual([r.events, r.people, r.by_day], [0, 0, []]);
});

// --- switched off -------------------------------------------------------------------------------------------

test("switched off: no new teachers, classes or pupils; classes that exist stay, but no app takes them", async () => {
  const { t, cls, pupils } = await classOf(2);
  inst._setInstallation({ ...ON, teacherNoSchool: false });
  await assert.rejects(ns.createNoSchoolClass({ account: t, name: "x", pupils: 1 }), { code: "teacher_no_school_flow_off" });
  await assert.rejects(ns.addPupils({ account: t, classId: cls.id, pupils: 1 }), { code: "teacher_no_school_flow_off" });
  await assert.rejects(tx((db) => completeSignup(db, { session: { kind: "class_teacher", legal_versions: currentVersions() },
    user: { sub: randomUUID(), email: `off${tag}@example.test`, email_verified: true } })), { code: "teacher_no_school_flow_off" });
  await ns.newPins({ account: t, classId: cls.id });
  await setSwitch(false);
  const off = await startUms();
  try {
    assert.equal((await fetch(`${off.url}/signup/class`)).status, 403);
    assert.doesNotMatch(await (await fetch(`${off.url}/signup`)).text(), /signup\/class/);
    const page = await (await fetch(`${off.url}/account/classes`, { headers: { cookie: t.cookie } })).text();
    assert.match(page, /New classes are switched off for now/);
    assert.ok(page.includes(cls.code));
    const r = await fetch(`${off.url}/v1/context`, { method: "POST", headers: { authorization: `Bearer ${await signedIn(pupils[0].keycloak_sub)}`, "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error, "app_not_for_no_school");
    // The app's own answer, with no sign-in (docs/integration/06-rules.md).
    const mine = await (await fetch(`${off.url}/v1/installation?app=${APP}`)).json();
    assert.deepEqual([mine.app, mine.flows.teacher_no_school, mine.teacher_no_school.enabled], [APP, false, false]);
    const unknown = await fetch(`${off.url}/v1/installation?app=nobody`);
    assert.deepEqual([unknown.status, (await unknown.json()).error], [404, "unknown_app"]);
    assert.equal((await (await fetch(`${off.url}/v1/installation`)).json()).app, undefined);
  } finally {
    off.child.removeAllListeners("exit");
    off.child.kill();
    await setSwitch(true);
  }
});

test("new PINs leave out a pupil whose login is also used at a school, and say so", async () => {
  const { t, cls, pupils } = await classOf(2);
  const url = `/account/classes/${cls.id}`, [p, q] = pupils;
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','Elsewhere','GB') returning id`)).id;
  await pool.query(`insert into person (account_id, group_id) select account_id, $2 from person where id = $1`, [p.person_id, g]);
  const old = [users.get(p.keycloak_sub).pin, users.get(q.keycloak_sub).pin];
  const no = await post(`${url}/pupils/${p.person_id}/pin`, t, { sure: "yes" });
  assert.equal(no.status, 409);
  assert.match(await no.text(), /also used outside your school or class.*Write to privacy@mr-salih\.org/s);
  const all = await post(`${url}/pins`, t, { sure: "yes" });
  const html = await (await get(all.headers.get("location"), t)).text();
  assert.match(html, /1 pupil kept their old PIN/);
  assert.equal(users.get(p.keycloak_sub).pin, old[0]);
  assert.notEqual(users.get(q.keycloak_sub).pin, old[1]);
});
