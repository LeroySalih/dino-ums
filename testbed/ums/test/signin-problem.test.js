// A sign-in that worked but couldn't be used (staff opening a class link,
// the wrong email for an invitation) offers "Sign out", and that sign-out
// ends the Keycloak sign-in too (Leroy, Dec 6 2026).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { signedInProblem } = await import("../src/signup.js");
const { web, _setEndKeycloakSession } = await import("../src/web.js");

let base, server;
const ended = [];
before(async () => {
  await migrate({ log: () => {} });
  _setEndKeycloakSession(async (sid) => { ended.push(sid); });
  const app = express();
  app.get("/problem/:sub/:sid", (req, res) => signedInProblem(req, res, { sub: req.params.sub, sid: req.params.sid },
    { status: 409, title: "Couldn't join the class", text: "Staff are added to classes by the school, not with a join code" }));
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

test("staff who open a class link get a Sign out button that ends their Keycloak sign-in", async () => {
  const sub = randomUUID(), sid = randomUUID();
  await pool.query(`insert into account (keycloak_sub, email) values ($1,$2)`, [sub, `staff-${Date.now()}@example.test`]);
  const res = await fetch(`${base}/problem/${sub}/${sid}`);
  assert.equal(res.status, 409);
  const html = await res.text();
  assert.match(html, /Couldn&#39;t join the class|Couldn't join the class/);
  assert.match(html, /href="\/account\/sign-out">Sign out</);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const out = await fetch(`${base}/account/sign-out`, { headers: { cookie } });
  assert.match(await out.text(), /You're signed out of your mr-salih.org account/);
  assert.ok(ended.includes(sid));
});

test("no UMS account behind the sign-in: no button, no session", async () => {
  const res = await fetch(`${base}/problem/${randomUUID()}/${randomUUID()}`);
  assert.doesNotMatch(await res.text(), /Sign out</);
  assert.equal(res.headers.get("set-cookie"), null);
});
