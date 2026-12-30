// The real API server (src/server.js) with a stand-in Keycloak: a pupil with no
// name (GDPR rule 2), refusals at another school (rule 15), totals (rule 11) and
// the country apps read (rule 35).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { SignJWT } from "jose";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");
process.env.UMS_KEY_FILE = join(mkdtempSync(join(tmpdir(), "ums-key-")), "key.json");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { signingKey } = await import("../src/keys.js");
const { capsFor } = await import("../src/caps.js");
const PORT = 4300 + (process.pid % 500), base = `http://127.0.0.1:${PORT}`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const made = [];
let server, kc, n = 0;

async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','API','GB') returning id`)).id;
  const s = (await one(`insert into school (group_id, name, short_code, country_code, verification, access_rules) values ($1,'API school',$2,'GB','verified','off') returning id`, [g, `api-${++n}-${Date.now().toString(36)}`])).id;
  await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Principal')`, [g]);
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [s]);
  const c = (await one(`insert into class (school_id, group_id, name) values ($1,$2,'7A') returning id`, [s, g])).id;
  const acct = (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `api-${n}-${Date.now()}@example.test`])).id;
  const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Tess') returning id`, [acct, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'teacher','active')`, [p, s]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'teacher','active')`, [c, p]);
  return { g, s, c, acct, p };
}
async function call(who, method, path, body) {
  const key = await signingKey();
  const token = await new SignJWT({ acct: who.acct, grp: who.g, caps: await capsFor(pool, who.p), data: "active" }).setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: key.kid })
    .setIssuer(base).setAudience("dino").setSubject(who.p).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

before(async () => {
  await migrate({ log: () => {} }); await schoolFlowsOn(pool);
  await pool.query(`insert into installation_settings (guest, teacher, school, self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, teacher_no_school)
                    select true, true, true, false, 13, false, false, false where not exists (select 1 from installation_settings)`);
  const app = express(); app.use(express.json(), express.urlencoded({ extended: false }));
  app.post(/\/token$/, (_req, res) => res.json({ access_token: "x", expires_in: 300 }));
  app.post(/\/users$/, (req, res) => { made.push(req.body); res.status(201).set("location", `/users/${randomUUID()}`).end(); });
  app.use((req, res) => (req.method === "GET" ? res.json([]) : res.status(204).end()));
  kc = app.listen(0); await new Promise((r) => kc.once("listening", r));
  server = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url), stdio: "ignore",
    env: { ...process.env, NODE_OPTIONS: "", PORT: String(PORT), UMS_PUBLIC_URL: base, UMS_INSTALLATION: "", KC_INTERNAL_URL: `http://127.0.0.1:${kc.address().port}` } });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("UMS did not start");
});
after(async () => {
  server?.kill(); kc?.close(); kc?.closeAllConnections();
  await pool.query(`delete from installation_settings`);
  await pool.end();
});

test("a teacher adds a pupil with no name; the account has the school's country", async () => {
  const t = await school();
  const r = await call(t, "POST", `/v1/classes/${t.c}/pupils`, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [p] = r.body.pupils;
  assert.match(p.pin, /^\d+$/);
  const row = await one(`select p.given_name, p.family_name, a.display_name, a.country_code from person p join account a on a.id = p.account_id where p.id = $1`, [p.person_id]);
  assert.deepEqual(row, { given_name: null, family_name: null, display_name: null, country_code: "GB" });
  assert.equal(made.at(-1).firstName, undefined);
  assert.equal((await call(t, "POST", `/v1/classes/${t.c}/pupils`, [null])).status, 400);
});

test("asking for another school's class is refused and written down as an alert; your own is not", async () => {
  const [mine, other] = [await school(), await school()];
  assert.equal((await call(mine, "GET", `/v1/classes/${mine.c}/members`)).status, 200);
  const r = await call(mine, "GET", `/v1/classes/${other.c}/members`);
  assert.ok([403, 404].includes(r.status));
  assert.equal((await call(mine, "GET", `/v1/schools/${mine.s}/export`)).status !== 200, true, "refused at their own school");
  const rows = (await pool.query(`select flag, target_id, via_app from audit_log where action = 'access.cross_school' and actor_account_id = $1`, [mine.acct])).rows;
  assert.deepEqual(rows, [{ flag: "high", target_id: other.c, via_app: "dino" }]);
});

test("school settings say, for each school, whether the app that asks is on there (a trust, as a parent)", async () => {
  const t = await school();
  const s2 = (await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,'Other school',$2,'GB','verified') returning id`, [t.g, `api-${++n}-${Date.now().toString(36)}`])).id;
  const someone = async () => {
    const acct = (await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `api-${++n}-${Date.now()}@example.test`])).id;
    return { g: t.g, acct, p: (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Kim') returning id`, [acct, t.g])).id };
  };
  const [child, parent] = [await someone(), await someone()];
  for (const s of [t.s, s2]) await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [child.p, s]);
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at) values ($1,$2,'mother','active',now())`, [parent.p, child.p]);
  const approved = (await one(`select approved from app where code = 'dino'`)).approved;
  await pool.query(`update app set approved = true where code = 'dino'`);
  const set = (s, on) => pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,'dino',$2) on conflict (school_id, app_code) do update set enabled = $2`, [s, on]);
  const on = async (who = parent) => { const x = new Map((await call(who, "GET", "/v1/me/school-settings")).body.schools.map((y) => [y.school_id, y.app_on])); return [x.get(t.s), x.get(s2)]; };
  try {
    await pool.query(`insert into school_app (school_id, app_code) values ($1,'db-sim')`, [s2]);
    await set(t.s, true);
    assert.deepEqual(await on(), [true, false], "never chosen at the second school, where only another app is on");
    assert.deepEqual(await on(child), [true, false], "the same for a pupil");
    await set(s2, true);
    assert.deepEqual(await on(), [true, true]);
    await set(s2, false);
    assert.deepEqual(await on(), [true, false], "off at the next request, with no new sign-in");
    await pool.query(`update app set approved = false where code = 'dino'`);
    assert.deepEqual(await on(), [false, false], "not approved by the site admin: off everywhere");
    await pool.query(`update app set approved = true where code = 'dino'`);
    await pool.query(`update school set status = 'archived' where id = $1`, [t.s]);
    assert.deepEqual(await on(), [undefined, false], "an archived school isn't listed");
  } finally { await pool.query(`update app set approved = $1 where code = 'dino'`, [approved]); }
});

test("apps read the opt-in for totals, and that no country is set", async () => {
  const t = await school();
  const s = (await call(t, "GET", "/v1/me/school-settings")).body;
  assert.deepEqual([s.schools[0].data_use, s.schools[0].join, s.pupil.in_totals], [{ anonymised: false, identifiable: false, min_pupils: 10 }, { names: false, email: false }, false]);
  const i = await (await fetch(`${base}/v1/installation`)).json();
  assert.deepEqual([i.installation, i.country, i.show_monitoring_notice], ["sa", null, true]);
});
