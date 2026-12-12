// More apps (Dec 5 2026): db-sim and Kerf on the approved list, UMS finds an
// app by its Keycloak client id, and the site admin adds new apps at
// /admin/apps with no code change. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { config } = await import("../src/config.js");
const { appForClient, cleanReturnUrl } = await import("../src/apps.js");
const { findApp } = await import("../src/signup.js");
const { adminOp } = await import("../src/admin.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { createWebSession } = await import("../src/websession.js");
const { schoolApps } = await import("../src/agreements.js");

const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const uniq = () => `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
let base, server;

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

test("db-sim and Kerf are approved apps with purpose, data used and their sign-up address", async () => {
  for (const [code, client, url] of [["db-sim", "db-sim", "https://db-sim.mr-salih.org/"], ["kerf-sabre", "kerf-sabre", "https://kerf.mr-salih.org/"]]) {
    const a = await one(`select * from app where code = $1`, [code]);
    assert.ok(a, code);
    assert.equal(a.keycloak_client_id, client);
    assert.equal(a.approved, true);
    assert.equal(a.data_mode, "school_agreement");
    assert.ok(a.purpose && a.data_used);
    assert.deepEqual(a.return_urls, [url]);
    assert.equal((await findApp(pool, client)).code, code, "sign-up finds it");
  }
});

test("a school lists them (off until its admin switches them on)", async () => {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [uniq()])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning id`, [g, uniq(), uniq()]);
  const apps = await schoolApps(pool, s.id);
  for (const code of ["dino", "material-shop", "db-sim", "kerf-sabre"]) {
    const a = apps.find((x) => x.app === code);
    assert.ok(a, code);
    assert.equal(a.enabled, false);
  }
});

test("Keycloak client -> app: the app table first, then UMS_APPS; unknown clients get null", async () => {
  assert.equal(await appForClient(pool, "db-sim"), "db-sim");
  assert.equal(await appForClient(pool, "kerf-sabre"), "kerf-sabre");
  assert.equal(await appForClient(pool, "no-such-client"), null);
  assert.equal(await appForClient(pool, "ums-backend"), null, "UMS's own client is not an app");
  const saved = { ...config.apps };
  config.apps["db-sim"] = "dino";
  config.apps["env-only"] = "dino";
  try {
    assert.equal(await appForClient(pool, "db-sim"), "db-sim", "the table wins over UMS_APPS (Dec 9 2026)");
    assert.equal(await appForClient(pool, "env-only"), "dino");
  } finally { for (const k of Object.keys(config.apps)) delete config.apps[k]; Object.assign(config.apps, saved); }
});

test("return URLs: https only (http for localhost), always end with /", () => {
  assert.equal(cleanReturnUrl("https://x.mr-salih.org"), "https://x.mr-salih.org/");
  assert.equal(cleanReturnUrl("http://localhost:5173/app"), "http://localhost:5173/app/");
  assert.equal(cleanReturnUrl(""), null);
  assert.throws(() => cleanReturnUrl("http://x.mr-salih.org/"), /https/);
  assert.throws(() => cleanReturnUrl("https://x.mr-salih.org/?a=1"), /\?/);
});

test("site admin adds an app (op): checks, then UMS knows its client; audited", async () => {
  const me = await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`, [randomUUID(), `${uniq()}@example.test`]);
  const code = uniq();
  await assert.rejects(adminOp("admin.app.create", { accountId: me.id, body: { code: "Bad Code", name: "X" } }), (e) => e.status === 400);
  await assert.rejects(adminOp("admin.app.create", { accountId: me.id, body: { code: "ums", name: "X" } }), (e) => e.status === 400);
  await assert.rejects(adminOp("admin.app.create", { accountId: me.id, body: { code, name: "X", approved: true } }), (e) => e.status === 400, "approved needs purpose");
  await assert.rejects(adminOp("admin.app.create", { accountId: me.id, body: { code, name: "X", keycloak_client_id: "db-sim" } }), (e) => e.code === "client_in_use");
  const r = await adminOp("admin.app.create", { accountId: me.id, body: { code, name: "New App", return_url: "https://new.mr-salih.org",
    purpose: "Practice", data_used: "Ids and scores", approved: true } });
  assert.equal(r.app.keycloak_client_id, code);
  assert.deepEqual(r.app.return_urls, ["https://new.mr-salih.org/"]);
  assert.equal(await appForClient(pool, code), code);
  await assert.rejects(adminOp("admin.app.create", { accountId: me.id, body: { code, name: "Again" } }), (e) => e.code === "app_exists");
  const log = await one(`select count(*)::int n from audit_log where action = 'admin.app.create' and outcome = 'ok' and after->>'app' = $1`, [code]);
  assert.equal(log.n, 1);

  const u = await adminOp("admin.app.update", { accountId: me.id, params: { code }, body: { keycloak_client_id: `${code}-web`, return_urls: ["https://new.mr-salih.org/", "https://new2.mr-salih.org"] } });
  assert.equal(u.app.keycloak_client_id, `${code}-web`);
  assert.deepEqual(u.app.return_urls, ["https://new.mr-salih.org/", "https://new2.mr-salih.org/"]);
  assert.equal(await appForClient(pool, `${code}-web`), code);
  await assert.rejects(adminOp("admin.app.update", { accountId: me.id, params: { code }, body: { keycloak_client_id: "kerf-sabre" } }), (e) => e.code === "client_in_use");
});

test("site admin adds an app from the /admin/apps page", async () => {
  const me = await one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,true) returning *`, [randomUUID(), `${uniq()}@example.test`]);
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: me.id });
  const html = await (await fetch(`${base}/admin/apps`, { headers: { cookie } })).text();
  assert.match(html, /Add an app/);
  assert.match(html, /Database Practice/);
  assert.match(html, /Kerf/);
  const code = uniq();
  const post = (path, f) => fetch(base + path, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, ...f }) });
  const r = await post("/admin/apps", { code, name: "Page App", return_url: "https://page.mr-salih.org/" });
  assert.equal(r.status, 303);
  const a = await one(`select * from app where code = $1`, [code]);
  assert.equal(a.approved, false);
  const bad = await post("/admin/apps", { code, name: "Page App" });
  assert.equal(bad.status, 409);
  const save = await post(`/admin/apps/${code}`, { approved: "yes", purpose: "P", data_used: "D", keycloak_client_id: `${code}-c`, return_urls: "https://page.mr-salih.org/\nhttps://p2.mr-salih.org/" });
  assert.equal(save.status, 303);
  const b = await one(`select * from app where code = $1`, [code]);
  assert.equal(b.approved, true);
  assert.equal(b.keycloak_client_id, `${code}-c`);
  assert.equal(b.return_urls.length, 2);
});
