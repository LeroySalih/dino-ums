// Other previews signing in through the UMS preview (src/previewapps.js), and the made-up school Maths
// Ranger's preview expects (src/previewlogins.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { byOwner, owner } = await import("./logins.js");
const { migrate } = await import("../src/migrate.js");
const { readList, saveList, saveSwitches } = await import("../src/functions.js");
const { setPreviewLogins, setPreviewTestSchool, TEST_SCHOOL } = await import("../src/previewlogins.js");
const { readPreviewApp, connectKeycloak, connectUms, previewFunctionsOn, keycloakClient } = await import("../src/previewapps.js");

async function ensureAccount(db, { email }) {
  const found = (await db.query(`select * from account where email = $1`, [email])).rows[0];
  return { account: found ?? (await db.query(`insert into account (keycloak_sub, email) values ($1,$2) returning *`, [randomUUID(), email])).rows[0] };
}
const file = (o = {}) => ({ client: "maths-ranger", name: "Maths Ranger", origin: "https://maths-ranger-preview.example.org", callback: "/auth/callback", secret: "s".repeat(43), ...o });
const app = (o) => readPreviewApp(JSON.stringify(file(o)));

before(async () => { await migrate({ reset: true, log: () => {} }); });
after(async () => { await pool.end(); });

test("an app's file is checked: only a preview's address, and never one of UMS's own clients", () => {
  assert.equal(app().schools, true);
  for (const o of [{ origin: "https://maths-ranger.example.org" }, { origin: "http://x-preview.example.org" }, { origin: "https://x-preview.example.org/a" },
    { client: "ums-backend" }, { client: "dino" }, { client: "X" }, { callback: "https://evil" }, { secret: "short" }, { name: "" }]) assert.throws(() => app(o), /preview app/, JSON.stringify(o));
  assert.throws(() => readPreviewApp("{"), /not valid JSON/);
});

test("Keycloak: a client is made once, then updated in place", async () => {
  for (const have of [[], [{ id: "k1" }]]) {
    const calls = [];
    const fetchFn = async (url, o) => { calls.push([o.method, new URL(url).pathname, o.body]); return { ok: true, status: 200, json: async () => (url.includes("/token") ? { access_token: "t" } : have) }; };
    await connectKeycloak([app()], { url: "http://kc/auth", password: "p", fetchFn, log: () => {} });
    const [method, path, body] = calls.at(-1);
    assert.deepEqual([method, path], have.length ? ["PUT", "/auth/admin/realms/mrsalih/clients/k1"] : ["POST", "/auth/admin/realms/mrsalih/clients"]);
    assert.deepEqual(JSON.parse(body).redirectUris, ["https://maths-ranger-preview.example.org/auth/callback"]);
  }
  assert.equal(keycloakClient(app()).attributes["pkce.code.challenge.method"], "S256");
  await assert.rejects(connectKeycloak([], { url: "http://kc", password: "p", fetchFn: async () => ({ ok: false, status: 401 }) }), /refused its admin/);
});

test("the made-up school has the ids Maths Ranger's preview expects, once, however often it runs", async () => {
  for (let i = 0; i < 2; i++) await tx(async (db) => { await setPreviewLogins(db, { password: "x", ensureAccount }); await setPreviewTestSchool(db, { password: "x", ensureAccount }); });
  const rows = (await pool.query(`select cm.person_id, cm.role, c.group_id, s.is_test from class_member cm join class c on c.id = cm.class_id join school s on s.id = c.school_id where c.id = $1 order by cm.role desc`, [TEST_SCHOOL.classId])).rows;
  assert.deepEqual(rows, TEST_SCHOOL.people.filter((p) => p.role !== "school_admin").map((p) => ({ person_id: p.id, role: p.role, group_id: TEST_SCHOOL.group, is_test: true })));
});

test("UMS: approved, with the preview's address, and on at the made-up schools; a school's later choice is kept", async () => {
  const apps = [app(), app({ client: "db-sim", name: "Database Practice", origin: "https://db-sim-preview.example.org" }), app({ client: "dash-preview", name: "Dashboard", schools: false })];
  const run = () => byOwner((db) => connectUms(db, apps));
  await run();
  const row = async (code) => (await pool.query(`select approved, return_urls from app where code = $1`, [code])).rows[0];
  assert.deepEqual(await row("maths-ranger"), { approved: true, return_urls: ["https://maths-ranger-preview.example.org/"] });
  assert.deepEqual((await row("db-sim")).return_urls, ["https://db-sim-preview.example.org/"], "the live address from the migrations is replaced");
  const on = async (t, code) => (await pool.query(`select count(*)::int n from ${t} where app_code = $1`, [code])).rows[0].n;
  assert.deepEqual([await on("school_app", "maths-ranger"), await on("school_app_scope", "maths-ranger")], [4, 8]);
  assert.equal(await on("school_app", "dash-preview"), 0);
  const flows = async (code) => (await pool.query(`select guest, self_signup, parent_home_accounts, teacher_flow, school_flow, no_school_classes from app where code = $1`, [code])).rows.map(Object.values)[0];
  assert.deepEqual(await flows("maths-ranger"), Array(6).fill(true), "every sign-in flow, to try them");
  await pool.query(`update app set guest = false where code = 'maths-ranger'`);
  await pool.query(`update school_app set enabled = false where app_code = 'maths-ranger'`);
  await pool.query(`delete from school_app_scope where app_code = 'maths-ranger' and group_key = 'basic'`);
  await run();
  assert.equal((await flows("maths-ranger"))[0], false, "a later choice on the page is kept");
  assert.equal(await on("school_app_scope", "maths-ranger"), 4);
  assert.equal((await pool.query(`select count(*)::int n from school_app where app_code = 'maths-ranger' and not enabled`)).rows[0].n, 4);
});

const FN = (code, flows) => ({ code, name: code, description: code, ...(flows ? { flows } : {}) });
const send = (appCode, release, ...functions) => tx((db) => saveList(db, appCode, readList({ release, functions })));
const on = async (appCode) => Object.fromEntries((await pool.query(`select code, on_flows from app_function where app_code = $1 order by code`, [appCode])).rows.map((r) => [r.code, r.on_flows]));

test("Maths Ranger's functions are on for Guest and School, where it lists them, on the preview, whichever comes first; a later choice is kept, and other apps' stay off", async () => {
  const connect = () => byOwner((db) => connectUms(db, [app(), app({ client: "db-sim", name: "Database Practice", origin: "https://db-sim-preview.example.org" })]));
  const clean = async () => { await owner.query(`drop trigger if exists preview_guest_school_on_maths_ranger on app_function`); await pool.query(`delete from app_function`); };
  const list = [FN("practice"), FN("guest_only", ["guest"]), FN("set_tests", ["school", "teacher_no_school"]), FN("home_only", ["pupil"])];
  const both = { practice: ["guest", "school"], guest_only: ["guest"], set_tests: ["school"], home_only: [] };
  // The app sends its list first, then the preview's data is made.
  await connect(); await clean();
  await send("maths-ranger", "a1", ...list);
  assert.deepEqual(await on("maths-ranger"), { practice: [], guest_only: [], set_tests: [], home_only: [] }, "off without the preview's own data, as on live");
  await connect();
  assert.deepEqual(await on("maths-ranger"), both);
  // The other way round.
  await clean(); await connect();
  await send("maths-ranger", "a1", ...list);
  await send("db-sim", "b1", FN("practice"));
  assert.deepEqual(await on("maths-ranger"), both);
  assert.deepEqual(await on("db-sim"), { practice: [] });
  // Switched off at Site admin > Functions: neither the next start nor the app's next release puts it back.
  await tx((db) => saveSwitches(db, { apps: { "maths-ranger": { practice: [] } } }));
  await connect();
  await send("maths-ranger", "a2", FN("practice"), FN("guest_only", ["guest"]), FN("later"));
  assert.deepEqual(await on("maths-ranger"), { practice: [], guest_only: ["guest"], set_tests: ["school"], home_only: [], later: ["guest", "school"] });
  // A preview that had School only, from the version before: what nobody changed gets Guest too.
  await clean(); await send("maths-ranger", "a1", ...list, FN("unticked"));
  await owner.query(`create trigger preview_functions_on_maths_ranger before insert on app_function for each row when (new.app_code = 'maths-ranger') execute function preview_function_on()`);
  await pool.query(`update app_function set on_flows = '{school}' where app_code = 'maths-ranger' and 'school' = any(flows) and code <> 'unticked'`);
  await connect();
  assert.deepEqual(await on("maths-ranger"), { ...both, unticked: [] });
});

test("Reading Ranger's functions are on for Guest and School too, where it lists them, whichever comes first; a later choice is kept", async () => {
  const connect = () => byOwner((db) => connectUms(db, [app(), app({ client: "reading-ranger", name: "Reading Ranger", origin: "https://reading-ranger-preview.example.org" })]));
  const code = (await connect(), (await pool.query(`select code from app where keycloak_client_id = 'reading-ranger'`)).rows[0].code);
  assert.equal(code, "reading-ranger");
  // Its project's own list for version 1.1 (Dec 31 2026), and one for home accounts only.
  const taught = ["school", "teacher_no_school"];
  const list = [FN("reading_tests", ["guest", "pupil", "pupil_parent", ...taught]), FN("set_tests", taught), FN("class_results", taught), FN("ai_marking", ["pupil", "pupil_parent", ...taught]),
    FN("parent_view", ["school", "pupil_parent"]), FN("home_only", ["pupil"])];
  const wanted = { reading_tests: ["guest", "school"], set_tests: ["school"], class_results: ["school"], ai_marking: ["school"], parent_view: ["school"], home_only: [] };
  const clean = async () => { await owner.query(`drop trigger if exists preview_guest_school_on_reading_ranger on app_function`); await pool.query(`delete from app_function`); };
  await clean(); await send(code, "a1", ...list);
  assert.deepEqual(await on(code), Object.fromEntries(list.map((f) => [f.code, []])), "off without the preview's own data, as on live");
  await connect();
  assert.deepEqual(await on(code), wanted);
  await clean(); await connect(); await send(code, "a1", ...list);
  assert.deepEqual(await on(code), wanted);
  await tx((db) => saveSwitches(db, { apps: { [code]: { reading_tests: [] } } }));
  await connect();
  assert.deepEqual((await on(code)).reading_tests, []);
});

test("nothing of this runs on live: the script and the switch both refuse there, and no migration makes the trigger", async () => {
  const r = spawnSync(process.execPath, ["scripts/preview-apps.js"], { cwd: new URL("..", import.meta.url), env: { ...process.env, NODE_ENV: "production" }, input: "p\n", encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /will not run when NODE_ENV=production/);
  const was = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try { for (const a of ["maths-ranger", "reading-ranger"]) await assert.rejects(previewFunctionsOn(pool, a), /by hand on live/); } finally { if (was === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = was; }
  const holds = (dir) => readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((f) => /preview_function|previewapps\.js"/.test(readFileSync(new URL(`../${dir}/${f}`, import.meta.url), "utf8")));
  assert.deepEqual([holds("migrations"), holds("src"), holds("scripts")], [[], ["previewapps.js"], ["preview-apps.js"]]);
});

// Maths Ranger's own list, copied from its server/functions.mjs at 975c11b (Dec 30 2026).
const TAUGHT = ["school", "teacher_no_school"];
const MATHS = [FN("practice"), FN("timed_tests"), FN("printing"), FN("progress", ["pupil", "pupil_parent", ...TAUGHT]), FN("set_tests", TAUGHT), FN("class_results", TAUGHT),
  FN("interventions", TAUGHT), FN("presentation", TAUGHT), FN("school_averages", ["school"]), FN("parent_view", ["school", "pupil_parent"])];

test("GET /v1/installation?app=maths-ranger on the preview: all 10 on for School, three for Guest, the rest off; list first and reset first", async () => {
  // As scripts/preview.sh does on an empty preview: every way in is on.
  await pool.query(`insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, guest, teacher, school, teacher_no_school) values (true, 13, true, true, true, true, true, true) on conflict do nothing`);
  await pool.query(`update app set guest = true, self_signup = true, parent_home_accounts = true, teacher_flow = true, school_flow = true, no_school_classes = true where code = 'maths-ranger'`);
  const connect = () => byOwner((db) => connectUms(db, [app()]));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const ums = spawn(process.execPath, ["src/server.js"], { cwd: new URL("..", import.meta.url), env: { ...process.env, PORT: String(port) } });
  try {
    let log = "";
    await new Promise((ok, no) => {
      for (const o of [ums.stdout, ums.stderr]) o.on("data", (d) => { log += d; if (log.includes("UMS listening")) ok(); });
      ums.on("exit", () => no(new Error(`UMS stopped: ${log}`)));
    });
    for (const [order, steps] of Object.entries({ "list first": [() => send("maths-ranger", "975c11b", ...MATHS), connect], "reset first": [connect, () => send("maths-ranger", "975c11b", ...MATHS)] })) {
      await owner.query(`drop trigger if exists preview_guest_school_on_maths_ranger on app_function`);
      await pool.query(`delete from app_function`);
      for (const step of steps) await step();
      const r = await fetch(`http://127.0.0.1:${port}/v1/installation?app=maths-ranger`);
      const body = await r.json();
      assert.deepEqual([r.status, body.app, body.flows.guest, body.flows.school], [200, "maths-ranger", true, true], order);
      const codes = MATHS.map((f) => f.code);
      assert.deepEqual(Object.keys(body.functions), codes, order);
      const onFor = (flow) => codes.filter((c) => body.functions[c][flow] === true);
      assert.deepEqual(onFor("school"), codes, order);
      assert.deepEqual(onFor("guest"), ["practice", "timed_tests", "printing"], order);
      for (const flow of ["pupil", "pupil_parent", "teacher_no_school"]) assert.deepEqual(onFor(flow), [], `${order}: ${flow}`);
    }
  } finally { ums.removeAllListeners("exit"); ums.kill(); }
});
