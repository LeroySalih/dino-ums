// The apps' part of a bulk export (design rule 14, Dec 29 2026), and the feed's
// row for a deleted school (rule 13). Against a throwaway *_test database, with
// a stand-in app on this machine.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { jwtVerify } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const ex = await import("../src/exports.js");
const { cleanExportUrl } = await import("../src/apps.js");
const { LIMITS } = await import("../src/appexports.js");
const { appChanges, NOBODY } = await import("../src/changes.js");
const { deleteGroupsAndAccounts } = await import("../src/cleanup.js");
const { signingKey } = await import("../src/keys.js");
const { config } = await import("../src/config.js");
const { web } = await import("../src/web.js");
const mailer = await import("../src/mailer.js");

let n = 0, base, server, appServer, appUrl;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const APP = `work-${Date.now()}`, OFF = `off-${Date.now()}`, PLAIN = `plain-${Date.now()}`;
const asked = [];
let answer = (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"answers":[]}');
const mailbox = [];

before(async () => {
  await migrate({ log: () => {} });
  mailer._setSender(async (m) => { mailbox.push(m); return true; });
  const app = express();
  app.use(web);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  appServer = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    asked.push({ path: req.url, body: JSON.parse(body) });
    answer(res);
  });
  await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
  appUrl = `http://127.0.0.1:${appServer.address().port}/api/ums/export`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, export_url) values ($1,'Work App',$1,true,$4), ($2,'Off App',$2,true,$4), ($3,'Plain App',$3,true,null)`, [APP, OFF, PLAIN, appUrl]);
});
after(async () => {
  mailer._setSender(null);
  server?.close(); appServer?.close();
  await pool.query(`update app set export_url = null where code = any($1)`, [[APP, OFF]]);
  await pool.end();
});

/** A school with an admin, a teacher with one class and one pupil in it; APP and PLAIN on, OFF off. */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`Ax ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'GB','verified') returning *`, [g, `Ax School ${n}`, `ax-${n}-${Date.now()}`]);
  const mk = async (role) => {
    const a = await one(`insert into account (keycloak_sub, email, created_at) values ($1,$2, now() - interval '30 days') returning id`, [randomUUID(), `ax${++n}-${Date.now()}@school.test`]);
    const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pat') returning id`, [a.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [p, s.id, role]);
    return { account: a.id, person: p };
  };
  const admin = await mk("school_admin"), teacher = await mk("teacher"), pupil = await mk("pupil"), left = await mk("pupil");
  const cls = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s.id, g])).id;
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active'), ($1,$3,'pupil','active'), ($1,$4,'pupil','left')`, [cls, teacher.person, pupil.person, left.person]);
  await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,true), ($1,$3,false), ($1,$4,true)`, [s.id, APP, OFF, PLAIN]);
  return { g, s, admin, teacher, pupil, left, cls };
}
/** Asks for a link and returns a signed-in browser (with an authenticator code) at it. */
async function browserAt(t, kind) {
  const who = kind === "school" ? t.admin : t.teacher;
  mailbox.length = 0;
  await tx((db) => (kind === "school" ? ex.requestSchoolExport : ex.requestTeacherExport)(db, { personId: who.person, accountId: who.account, schoolId: t.s.id }));
  const path = `/export/${/\/export\/([\w-]+)/.exec(mailbox[0].text)[1]}`;
  const token = randomBytes(32).toString("base64url"), csrf = randomBytes(8).toString("hex");
  await pool.query(`insert into web_session (id_hash, account_id, csrf, expires_at, mfa_at) values ($1,$2,$3, now() + interval '1 hour', now())`, [createHash("sha256").update(token).digest("hex"), who.account, csrf]);
  const headers = { cookie: `ums_web=${token}` };
  mailbox.length = 0;
  asked.length = 0;
  return { page: () => fetch(base + path, { headers }),
    download: (form = {}) => fetch(base + path, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...form }) }) };
}
const claims = async (ask, aud) => {
  const { payload, protectedHeader } = await jwtVerify(ask.body.request, (await signingKey()).publicKey, { issuer: config.publicUrl, audience: aud });
  assert.equal(protectedHeader.typ, "app-export+jwt");
  assert.ok(payload.exp - payload.iat <= 300 && payload.jti);
  return payload;
};

test("a teacher's export has the app's work in it, asked for with their classes and the pupils in them now", async () => {
  const t = await school();
  const work = { answers: [{ person_id: t.pupil.person, note: "é".repeat(200_000) }] };
  answer = (res) => { const b = Buffer.from(JSON.stringify(work)); res.writeHead(200, { "content-type": "application/json" }); res.write(b.subarray(0, 70_001)); setTimeout(() => res.end(b.subarray(70_001)), 20); };
  const b = await browserAt(t, "classes");
  assert.match(await (await b.page()).text(), /The work kept in Work App is in it too/);
  assert.equal(asked.length, 0, "nothing is asked for until Download");
  const r = await b.download();
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-disposition"), /class-export\.json/);
  const d = await r.json();
  assert.deepEqual(d.apps, { [APP]: work });
  assert.equal(d.classes.length, 1);
  assert.match(d.note, /Work kept in Work App is under "apps"/);
  assert.equal(asked.length, 1, "not the app that is switched off, or has no address");
  assert.equal(asked[0].path, "/api/ums/export", "the exact address");
  const c = await claims(asked[0], APP);
  assert.equal(c.sub, t.teacher.person);
  assert.equal(c.grp, t.g);
  assert.equal(c.scope, "classes");
  assert.deepEqual(c.classes, [{ id: t.cls, pupils: [t.pupil.person] }]);
  const log = await one(`select after from audit_log where action = 'export.download' and group_id = $1`, [t.g]);
  assert.deepEqual([log.after.apps, log.after.apps_missing], [[APP], []]);
  assert.equal((await b.download()).status, 410, "once only");
});

test("a school's export asks for the whole school, also from an app that is switched off now", async () => {
  const t = await school();
  answer = (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"tests":[1]}');
  const d = await (await (await browserAt(t, "school")).download()).json();
  assert.deepEqual(d.apps, { [APP]: { tests: [1] }, [OFF]: { tests: [1] } });
  const all = [];
  for (const a of asked) all.push(await claims(a, [APP, OFF]));
  assert.deepEqual(all.map((c) => c.aud).sort(), [APP, OFF].sort(), "a token for each app");
  assert.ok(all.every((c) => c.scope === "school" && c.classes === undefined && c.grp === t.g));
});

test("an app that doesn't answer, breaks off or isn't right: nothing is downloaded and the link still works", async () => {
  const t = await school();
  const b = await browserAt(t, "classes");
  const bad = {
    refused: (res) => res.writeHead(401, { "content-type": "application/json" }).end('{"error":"x"}'),
    "broke off": (res) => { res.writeHead(200, { "content-type": "application/json" }); res.write('{"answers":[1,'); setTimeout(() => res.destroy(), 20); },
    "a web page": (res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>hello</p>"),
    "cut short": (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"answers":[1,'),
    "sent elsewhere": (res) => res.writeHead(302, { location: `${appUrl}2` }).end(),
    "never answered": () => {},
  };
  const ms = LIMITS.ms;
  LIMITS.ms = 500;
  try {
    for (const [what, how] of Object.entries(bad)) {
      answer = how;
      const r = await b.download();
      assert.equal(r.status, 502, what);
      assert.equal(r.headers.get("content-disposition"), null, what);
      assert.match(await r.text(), /couldn't get the work kept in Work App.*your link still works/s, what);
    }
  } finally { LIMITS.ms = ms; }
  assert.equal(mailbox.length, 0, "no download, so nobody is told of one");
  // The person chooses to go without it: the file says so, and so does the log.
  answer = bad.refused;
  const r = await b.download({ without: "yes" });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.apps[APP].missing, true);
  assert.match(d.note, /NOT COMPLETE: Work App/);
  const log = await one(`select after from audit_log where action = 'export.download' and group_id = $1`, [t.g]);
  assert.deepEqual([log.after.apps, log.after.apps_missing], [[], [APP]]);
});

test("someone who is no longer a school admin: the apps aren't even asked", async () => {
  const t = await school();
  const b = await browserAt(t, "school");
  await pool.query(`update membership set status = 'left' where person_id = $1`, [t.admin.person]);
  assert.equal((await b.download()).status, 403);
  assert.equal(asked.length, 0);
});

test("the export address: https, kept exactly as typed", () => {
  assert.equal(cleanExportUrl(" https://app.test/api/ums/export "), "https://app.test/api/ums/export");
  assert.equal(cleanExportUrl(""), null);
  for (const u of ["http://app.test/x", "ftp://app.test", "nonsense", "https://app.test/x?a=1", "https://a:b@app.test/x"]) assert.throws(() => cleanExportUrl(u), (e) => e.status === 400, u);
});

test("a deleted school: every app that may hold something gets one group_removed row, after its people's", async () => {
  const t = await school(), other = await school();
  // An app nobody at the school has on, that the teacher used once.
  const used = `used-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved) values ($1,'Used',$1,true)`, [used]);
  await pool.query(`insert into app_access (account_id, app_code, source) values ($1,$2,'first_sign_in')`, [t.teacher.account, used]);
  const start = Number((await one(`select coalesce(max(id),0) as id from account_change`)).id);
  await tx(async (db) => {
    await db.query(`select set_config('ums.removal_reason', 'school_data_deleted', true)`);
    await deleteGroupsAndAccounts(db, [t.g], [t.admin.account, t.teacher.account, t.pupil.account, t.left.account]);
  });
  for (const app of [APP, OFF, PLAIN, used]) {
    const { changes } = await appChanges(pool, app, { after: start });
    const last = changes.at(-1);
    assert.equal(changes.filter((c) => c.change === "group_removed").length, 1, app);
    assert.deepEqual({ ...last, id: 0, occurred_at: 0 }, { id: 0, occurred_at: 0, person_id: NOBODY, group_id: t.g, school_id: null, role: null, class_id: null, change: "group_removed", reason: "school_data_deleted" });
    assert.ok(typeof last.person_id === "string" && last.person_id, "apps refuse a page with an empty person_id");
  }
  assert.equal((await appChanges(pool, APP, { after: start })).changes.filter((c) => c.change === "removed").length, 4);
  assert.ok(await one(`select 1 as x from "group" where id = $1`, [other.g]));

  // A home account's group is no school: its person's row says it all.
  const home = (await one(`insert into "group" (kind, name, country_code) values ('home','h','GB') returning id`)).id;
  await tx((db) => deleteGroupsAndAccounts(db, [home], []));
  assert.equal(await one(`select 1 as x from account_change where group_id = $1`, [home]), undefined);
});
