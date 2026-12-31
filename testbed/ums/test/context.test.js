// Who gets a context token (src/context.js), the Keycloak client -> app
// lookup, and the audit of refused POST /v1/context calls. Set up like the
// Maths Ranger report (Dec 9 2026): a pilot school, a new app added by the
// site admin and switched on, its licence covering only some classes.
// Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { schoolFlowsOn } from "./flows.mjs";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const { contextFor, auditContextRefusal } = await import("../src/context.js");
const { appForClient, checkAppsConfig, createApp } = await import("../src/apps.js");
const { setLicensedClasses, licensedMap } = await import("../src/licensedclasses.js");

let n = 0;
const uniq = () => `ctx${Date.now().toString(36)}${++n}`;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const actor = { capacity: "test", via: "test" };

/** A pilot school (no agreement), a new app switched on, 3 classes, staff and pupils. */
async function setup() {
  const code = uniq();
  await createApp(pool, { code, name: "Test app", keycloak_client_id: code, approved: true, purpose: "p", data_used: "d" });
  await schoolFlowsOn(pool, [code]);
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [uniq()])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, rollout, pilot_until) values ($1,$2,$3,'SA','pilot', null) returning *`,
    [g, uniq(), uniq()]);
  await pool.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,true)`, [s.id, code]);
  const mk = async (roles) => {
    const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), `${uniq()}@example.test`]);
    const pe = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'P') returning id`, [acc.id, g])).id;
    for (const r of roles) await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [pe, s.id, r]);
    return { accountId: acc.id, personId: pe };
  };
  const classes = [];
  for (let i = 0; i < 3; i++) classes.push((await one(`insert into class (school_id, group_id, name, code) values ($1,$2,$3,$3) returning id`, [s.id, g, uniq()])).id);
  const staff = await mk(["school_admin", "teacher", "technician"]);
  const pupilIn = await mk(["pupil"]), pupilOut = await mk(["pupil"]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [classes[0], pupilIn.personId]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [classes[2], pupilOut.personId]);
  return { code, groupId: g, school: s, classes, staff, pupilIn, pupilOut };
}

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("a new app's client finds it through the app table, with nothing in UMS_APPS", async () => {
  const t = await setup();
  assert.equal(await appForClient(pool, t.code), t.code);
});

test("the licensed-classes choice never blocks sign-in: staff and pupils of uncovered classes still get a context", async () => {
  const t = await setup();
  await setLicensedClasses(pool, { schoolId: t.school.id, appCode: t.code, classIds: [t.classes[0], t.classes[1]], actor });
  for (const who of [t.staff, t.pupilIn, t.pupilOut]) {
    const r = await contextFor(pool, { account: { id: who.accountId }, appCode: t.code });
    assert.equal(r.flow, "school", "the flow the function switches go by");
    assert.equal(r.person.id, who.personId);
    assert.equal(r.groupId, t.groupId);
  }
  // Even a choice of no classes at all.
  await setLicensedClasses(pool, { schoolId: t.school.id, appCode: t.code, classIds: [], actor });
  assert.equal((await contextFor(pool, { account: { id: t.staff.accountId }, appCode: t.code })).person.id, t.staff.personId);
  assert.equal((await contextFor(pool, { account: { id: t.pupilOut.accountId }, appCode: t.code })).person.id, t.pupilOut.personId);
  // The app learns coverage per class afterwards.
  await setLicensedClasses(pool, { schoolId: t.school.id, appCode: t.code, classIds: [t.classes[0]], actor });
  const m = await licensedMap(pool, t.classes, t.code);
  assert.deepEqual(t.classes.map((c) => m.get(c)), [true, false, false]);
});

test("app_not_enabled when the app is off, and the message names the app UMS resolved", async () => {
  const t = await setup();
  await pool.query(`update school_app set enabled = false where school_id = $1 and app_code = $2`, [t.school.id, t.code]);
  await assert.rejects(contextFor(pool, { account: { id: t.staff.accountId }, appCode: t.code }),
    (e) => e.status === 403 && e.code === "app_not_enabled" && e.message.includes(`(${t.code})`) && e.details.app === t.code && e.person.id === t.staff.personId);
});

test("a UMS_APPS entry can't send a client the app table knows to another app (the Dec 9 Maths Ranger refusal)", async () => {
  const t = await setup();
  const saved = { ...config.apps };
  try {
    config.apps[t.code] = "dino"; // stale or mistyped .env entry
    config.apps["only-in-env"] = "dino";
    assert.equal(await appForClient(pool, t.code), t.code, "the table wins");
    assert.equal(await appForClient(pool, "only-in-env"), "dino", "UMS_APPS still maps clients the table doesn't name");
    assert.ok((await contextFor(pool, { account: { id: t.staff.accountId }, appCode: await appForClient(pool, t.code) })).person);
  } finally {
    for (const k of Object.keys(config.apps)) delete config.apps[k];
    Object.assign(config.apps, saved);
  }
});

test("start-up check flags UMS_APPS entries that can't work", async () => {
  const t = await setup();
  const p = await checkAppsConfig(pool, { [t.code]: "dino", "x-client": "no-such-app", "half-entry": undefined, "dino-lite": "dino" });
  assert.equal(p.length, 3, p.join("\n"));
  assert.ok(p.some((x) => x.includes(`the app table maps it to "${t.code}"`)));
  assert.ok(p.some((x) => x.includes(`no app "no-such-app"`)));
  assert.ok(p.some((x) => x.includes(`"half-entry" has no app code`)));
});

test("refused context calls are audited with ids and the error code only", async () => {
  const t = await setup();
  await pool.query(`update school_app set enabled = false where school_id = $1 and app_code = $2`, [t.school.id, t.code]);
  const err = await contextFor(pool, { account: { id: t.staff.accountId }, appCode: t.code }).catch((e) => e);
  await auditContextRefusal(pool, { err, accountId: t.staff.accountId, appCode: t.code, clientId: t.code, person: err.person, groupId: err.groupId });
  const row = await one(`select * from audit_log where actor_account_id = $1 order by id desc limit 1`, [t.staff.accountId]);
  assert.equal(row.action, "context.refused.app_not_enabled");
  assert.equal(row.outcome, "refused");
  assert.equal(row.via_app, t.code);
  assert.equal(row.actor_person_id, t.staff.personId);
  assert.equal(row.group_id, t.groupId);
  assert.deepEqual(row.after, { code: "app_not_enabled", status: 403, app: t.code, client: t.code });
  // An unknown client: no app, no person; the client id goes in via_app.
  const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `${uniq()}@example.test`]);
  await auditContextRefusal(pool, { err: { status: 403, code: "unknown_client" }, accountId: acc.id, clientId: "mystery" });
  const r2 = await one(`select * from audit_log where actor_account_id = $1 order by id desc limit 1`, [acc.id]);
  assert.equal(r2.action, "context.refused.unknown_client");
  assert.equal(r2.via_app, "mystery");
});
