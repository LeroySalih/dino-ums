// Other previews signing in through the UMS preview (src/previewapps.js), and the made-up school Maths
// Ranger's preview expects (src/previewlogins.js), against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { setPreviewLogins, setPreviewTestSchool, TEST_SCHOOL } = await import("../src/previewlogins.js");
const { readPreviewApp, connectKeycloak, connectUms, keycloakClient } = await import("../src/previewapps.js");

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
  assert.deepEqual(rows, TEST_SCHOOL.people.map((p) => ({ person_id: p.id, role: p.role, group_id: TEST_SCHOOL.group, is_test: true })));
});

test("UMS: approved, with the preview's address, and on at the made-up schools; a school's later choice is kept", async () => {
  const apps = [app(), app({ client: "db-sim", name: "Database Practice", origin: "https://db-sim-preview.example.org" }), app({ client: "dash-preview", name: "Dashboard", schools: false })];
  const run = () => tx((db) => connectUms(db, apps));
  await run();
  const row = async (code) => (await pool.query(`select approved, return_urls from app where code = $1`, [code])).rows[0];
  assert.deepEqual(await row("maths-ranger"), { approved: true, return_urls: ["https://maths-ranger-preview.example.org/"] });
  assert.deepEqual((await row("db-sim")).return_urls, ["https://db-sim-preview.example.org/"], "the live address from the migrations is replaced");
  const on = async (t, code) => (await pool.query(`select count(*)::int n from ${t} where app_code = $1`, [code])).rows[0].n;
  assert.deepEqual([await on("school_app", "maths-ranger"), await on("school_app_scope", "maths-ranger")], [2, 4]);
  assert.equal(await on("school_app", "dash-preview"), 0);
  const flows = async (code) => (await pool.query(`select guest, self_signup, parent_home_accounts, teacher_flow, school_flow, no_school_classes from app where code = $1`, [code])).rows.map(Object.values)[0];
  assert.deepEqual(await flows("maths-ranger"), Array(6).fill(true), "every sign-in flow, to try them");
  await pool.query(`update app set guest = false where code = 'maths-ranger'`);
  await pool.query(`update school_app set enabled = false where app_code = 'maths-ranger'`);
  await pool.query(`delete from school_app_scope where app_code = 'maths-ranger' and group_key = 'basic'`);
  await run();
  assert.equal((await flows("maths-ranger"))[0], false, "a later choice on the page is kept");
  assert.equal(await on("school_app_scope", "maths-ranger"), 2);
  assert.equal((await pool.query(`select count(*)::int n from school_app where app_code = 'maths-ranger' and not enabled`)).rows[0].n, 2);
});
