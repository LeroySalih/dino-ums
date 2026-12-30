// Function switches (company design rule 38, Leroy, Dec 30 2026): an app's release sends its
// list, a site admin switches each function on per flow, and apps read the final answer
// (docs/integration/08-functions.md).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const { _setInstallation, installation } = await import("../src/installation.js");
const { contextFor } = await import("../src/context.js");
const { FUNCTION_FLOWS, appFunctions, functionRoutes, saveSwitches } = await import("../src/functions.js");

let base, server, cookie, csrf, was;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const APPS = ["fn-one", "fn-two"];
const OFF = Object.fromEntries(FUNCTION_FLOWS.map((f) => [f, false]));
const fn = (code, more = {}) => ({ code, name: code.replace(/_/g, " "), description: `What ${code} does.`, ...more });
const TOKENS = {
  one: { azp: "fn-one", preferred_username: "service-account-fn-one" },
  two: { azp: "fn-two", preferred_username: "service-account-fn-two" },
  person: { azp: "fn-one", preferred_username: "rae", email: "rae@example.test" },
  stranger: { azp: "nobody", preferred_username: "service-account-nobody" },
};
const send = async (body, token = "one") => {
  const r = await fetch(`${base}/v1/apps/functions`, { method: "PUT", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const signIn = async (accountId) => { let c; await createWebSession(pool, { cookie: (k, v) => { c = `${k}=${v}`; } }, { accountId }); return c; };
const page = async (path) => (await fetch(base + path, { headers: { cookie }, redirect: "manual" })).text();
const post = (fields) => fetch(`${base}/admin/functions`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...fields }) });

before(async () => {
  await migrate({ log: () => {} });
  was = _setInstallation({ ...installation(), guest: true, school: true, selfSignup: true, parentHomeAccounts: false, teacherNoSchool: true });
  for (const code of APPS) await pool.query(
    `insert into app (code, name, keycloak_client_id, data_mode, approved, guest, self_signup, parent_home_accounts, teacher_flow, school_flow, no_school_classes)
     values ($1,$2,$1,'school_agreement',true,true,false,true,true,true,true) on conflict (code) do nothing`, [code, code === "fn-one" ? "One App" : "Two App"]);
  await pool.query(`delete from app_function`);
  await pool.query(`delete from function_all_apps`);
  const app = express();
  app.use(express.json());
  app.use(functionRoutes({ db: pool, tx, verify: async (t) => { if (!TOKENS[t]) throw new Error("bad signature"); return TOKENS[t]; } }));
  app.use(web);
  app.use(siteAdmin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.code ?? "internal", message: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  const acc = await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`, [randomUUID(), `fn-${Date.now()}@example.test`]);
  cookie = await signIn(acc.id);
  csrf = /name="csrf" value="([^"]+)"/.exec(await page("/admin/sign-in-flows"))[1];
});
after(async () => {
  _setInstallation(was);
  await pool.query(`delete from app where code = any($1)`, [APPS]);
  await pool.query(`delete from function_all_apps`);
  server?.close();
  await pool.end();
});

test("a release sends its list with the app's own token; everything new starts off", async () => {
  const r = await send({ release: "abc1234", functions: [fn("practice"), fn("set_tests", { flows: ["school", "teacher_no_school"] })] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { app: "fn-one", release: "abc1234", listed: ["practice", "set_tests"], added: ["practice", "set_tests"], no_longer_listed: [] });
  assert.deepEqual(await appFunctions(pool, "fn-one"), { practice: OFF, set_tests: OFF });
  assert.deepEqual(await appFunctions(pool, "fn-two"), {}, "an app that sent nothing has no function on");
  const again = await send({ release: "abc1234", functions: [fn("practice"), fn("set_tests", { flows: ["school", "teacher_no_school"] })] });
  assert.deepEqual(again.body.added, [], "sending it twice changes nothing");
  assert.equal((await one(`select count(*)::int as n from audit_log where action = 'app.functions.sent' and via_app = 'fn-one'`)).n >= 2, true);
});

test("only an app's own token may send a list", async () => {
  const list = { release: "x1", functions: [fn("practice")] };
  assert.equal((await send(list, null)).status, 401);
  assert.equal((await send(list, "forged")).body.error, "bad_token");
  assert.equal((await send(list, "person")).body.error, "app_token_required");
  assert.equal((await send(list, "stranger")).body.error, "unknown_client");
});

test("a list with a mistake is refused whole, and says what is wrong", async () => {
  const before = await appFunctions(pool, "fn-one");
  const cases = [
    [{ functions: [fn("practice")] }, /release/], [{ release: "a b", functions: [fn("practice")] }, /release/],
    [{ release: "x" }, /list of 1 to 40/], [{ release: "x", functions: [] }, /list of 1 to 40/],
    [{ release: "x", functions: Array.from({ length: 41 }, (_, i) => fn(`f_${i}`)) }, /list of 1 to 40/],
    [{ release: "x", functions: [fn("ok_one"), fn("Set-Tests")] }, /Function 2/], [{ release: "x", functions: [null] }, /Function 1/],
    [{ release: "x", functions: [fn("same"), fn("same")] }, /twice/],
    [{ release: "x", functions: [fn("ok_one", { name: "" })] }, /ok_one: name/], [{ release: "x", functions: [fn("ok_one", { description: "a\nb" })] }, /description/],
    [{ release: "x", functions: [fn("ok_one", { flows: [] })] }, /flows/], [{ release: "x", functions: [fn("ok_one", { flows: ["teacher"] })] }, /flows/],
  ];
  for (const [body, why] of cases) {
    const r = await send(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(r.body.error, "bad_request");
    assert.match(r.body.message, why);
  }
  assert.deepEqual(await appFunctions(pool, "fn-one"), before, "nothing was saved");
});

test("a flow that a design rule forbids can't be asked for or switched on", async () => {
  for (const [code, flow] of [["leaderboards", "pupil"], ["leaderboards", "guest"], ["pupil_messages", "teacher_no_school"], ["device_jobs", "guest"]]) {
    const r = await send({ release: "x", functions: [fn(code, { flows: ["school", flow] })] }, "two");
    assert.equal(r.body.error, "flow_not_allowed", `${code} ${flow}`);
  }
  assert.equal((await send({ release: "x", functions: [fn("leaderboards")] }, "two")).status, 200);
  await assert.rejects(tx((c) => saveSwitches(c, { apps: { "fn-two": { leaderboards: ["school", "pupil"] } } })), { code: "flow_not_allowed" });
  await tx((c) => saveSwitches(c, { apps: { "fn-two": { leaderboards: ["school"] } } }));
  // Even a tick that got into the table some other way does nothing.
  await pool.query(`update app_function set on_flows = $1 where app_code = 'fn-two' and code = 'leaderboards'`, [[...FUNCTION_FLOWS]]);
  assert.deepEqual(await appFunctions(pool, "fn-two"), { leaderboards: { ...OFF, school: true } });
});

test("a function is on only while its flow is open in the app", async () => {
  await tx((c) => saveSwitches(c, { apps: { "fn-one": { practice: [...FUNCTION_FLOWS] } } }));
  // Pupil is off in the app, Pupil + Parent is off for all apps.
  const on = { ...OFF, guest: true, school: true, teacher_no_school: true };
  assert.deepEqual((await appFunctions(pool, "fn-one")).practice, on);
  await pool.query(`update app set school_flow = false where code = 'fn-one'`);
  assert.equal((await appFunctions(pool, "fn-one")).practice.school, false);
  await pool.query(`update app set school_flow = true, approved = false where code = 'fn-one'`);
  assert.deepEqual((await appFunctions(pool, "fn-one")).practice, { ...OFF, guest: true }, "an app that isn't approved signs nobody in");
  await pool.query(`update app set approved = true where code = 'fn-one'`);
});

test("a function left out of the next list is off, and comes back as it was with the version before", async () => {
  const r = await send({ release: "new1", functions: [fn("set_tests", { flows: ["school"] })] });
  assert.deepEqual(r.body.no_longer_listed, ["practice"]);
  assert.deepEqual(Object.keys(await appFunctions(pool, "fn-one")), ["set_tests"]);
  await assert.rejects(tx((c) => saveSwitches(c, { apps: { "fn-one": { practice: ["school"] } } })), { code: "not_listed" });
  assert.match(await page("/admin/functions"), /No longer in the app, so off: practice/);
  const back = await send({ release: "abc1234", functions: [fn("practice"), fn("set_tests")] });
  assert.deepEqual(back.body.added, []);
  assert.equal((await appFunctions(pool, "fn-one")).practice.school, true);
});

test("the page switches a function on after a check, for one app only", async () => {
  await send({ release: "two1", functions: [fn("practice"), fn("printing")] }, "two");
  const html = await page("/admin/functions");
  assert.match(html, /<h2 id="app-fn-one">One App<\/h2>/);
  assert.match(html, /<h2 id="all-apps">All apps<\/h2>/, "practice is in both apps");
  const fields = { app: "fn-two", "has:practice": "yes", "has:printing": "yes", "fn:printing:school": "yes", "fn:printing:pupil": "yes" };
  const check = await (await post(fields)).text();
  assert.match(check, /printing goes on in Two App for School\./);
  assert.match(check, /printing is ticked in Two App for Pupil, but does nothing until that way in is open\./);
  assert.equal((await appFunctions(pool, "fn-two")).printing.school, false, "nothing changes before the yes");
  assert.equal((await post({ ...fields, confirm: "yes" })).status, 303);
  assert.deepEqual((await appFunctions(pool, "fn-two")).printing, { ...OFF, school: true });
  assert.equal((await appFunctions(pool, "fn-one")).practice.school, true, "the other app's ticks are untouched");
  const row = await one(`select before, after from audit_log where action = 'admin.functions.update' order by id desc limit 1`);
  assert.deepEqual(row.after, { apps: { "fn-two": { printing: ["pupil", "school"] } }, all_off: {} });
});

test("off in All apps is off everywhere, and the apps' own ticks are kept", async () => {
  const fields = { app: "", "has:practice": "yes", ...Object.fromEntries(FUNCTION_FLOWS.filter((f) => f !== "school").map((f) => [`fn:practice:${f}`, "yes"])) };
  assert.match(await (await post(fields)).text(), /practice goes off in One App for School, also for people using it now/);
  await post({ ...fields, confirm: "yes" });
  const now = (await appFunctions(pool, "fn-one")).practice;
  assert.equal(now.school, false);
  assert.equal(now.guest, true);
  assert.match(await page("/admin/functions"), /Off in all apps/);
  await post({ ...fields, "fn:practice:school": "yes", confirm: "yes" });
  assert.equal((await appFunctions(pool, "fn-one")).practice.school, true);
});

test("a function that a release added after the page was opened isn't touched by a save", async () => {
  await tx((c) => saveSwitches(c, { apps: { "fn-two": { practice: ["school"] } } }));
  await post({ app: "fn-two", "has:printing": "yes", confirm: "yes" });
  const now = await appFunctions(pool, "fn-two");
  assert.equal(now.practice.school, true);
  assert.equal(now.printing.school, false);
});

test("only a site admin opens or saves the page", async () => {
  const acc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `fnx-${Date.now()}@example.test`]);
  const mine = await signIn(acc.id);
  for (const opts of [{}, { method: "POST" }]) {
    const r = await fetch(`${base}/admin/functions`, { ...opts, headers: { cookie: mine }, redirect: "manual" });
    assert.ok([302, 303, 403, 404].includes(r.status), String(r.status));
  }
});

test("a person's flow is worked out by UMS: a pupil on their own, and a child whose parent made the account", async () => {
  const before = _setInstallation({ ...installation(), selfSignup: true, parentHomeAccounts: true });
  await pool.query(`update app set self_signup = true, parent_home_accounts = true where code = 'fn-one'`);
  try {
    for (const alone of [true, false]) {
      const acc = await one(`insert into account (keycloak_sub, username, self_signed_up_at) values ($1,$2, case when $3 then now() end) returning *`, [randomUUID(), `fnh${Date.now()}${alone}`, alone]);
      const g = await one(`insert into "group" (kind, name, country_code) values ('home','Home','GB') returning id`);
      await pool.query(`insert into person (account_id, group_id) values ($1,$2)`, [acc.id, g.id]);
      assert.equal((await contextFor(pool, { account: acc, appCode: "fn-one" })).flow, alone ? "pupil" : "pupil_parent");
    }
  } finally { _setInstallation(before); }
});
