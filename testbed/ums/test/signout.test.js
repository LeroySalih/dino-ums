// Signing out of UMS's pages also ends the Keycloak session, so going back to
// /account asks for the password again (Leroy, Dec 5 2026).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web, _setEndKeycloakSession } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");

let base, server;
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function signedIn(kcSid) {
  const acc = (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `so${Date.now()}${Math.random()}@example.test`])).rows[0].id;
  let cookie;
  const res = { cookie: (name, value) => { cookie = `${name}=${value}`; } };
  await createWebSession(pool, res, { accountId: acc, kcSid });
  return cookie;
}
const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });

test("sign out ends the UMS session and the Keycloak session; /account then asks to sign in", async () => {
  const ended = [];
  _setEndKeycloakSession(async (sid) => { ended.push(sid); });
  const sid = randomUUID();
  const cookie = await signedIn(sid);
  assert.equal((await get("/account", cookie)).status, 200);

  const out = await get("/account/sign-out", cookie);
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie") ?? "", /ums_web=;/);
  assert.match(await out.text(), /need your password/);
  assert.deepEqual(ended, [sid]);

  const back = await get("/account", cookie);
  assert.equal(back.status, 303);
  assert.match(back.headers.get("location"), /^\/account\/sign-in/);
});

test("if Keycloak can't end the session, the page says so", async () => {
  _setEndKeycloakSession(async () => { throw new Error("keycloak down"); });
  const cookie = await signedIn(randomUUID());
  const out = await get("/account/sign-out", cookie);
  assert.match(await out.text(), /couldn't end your sign-in everywhere/);
  assert.equal((await get("/account", cookie)).status, 303);
});

test("nothing signed-in is cached, and UMS's own sign-in always asks for the password", async () => {
  _setEndKeycloakSession(async () => {});
  const cookie = await signedIn(randomUUID());
  assert.equal((await get("/account", cookie)).headers.get("cache-control"), "no-store");
  assert.equal((await get("/account/sign-out", cookie)).headers.get("cache-control"), "no-store");
  const go = await get("/account/sign-in?next=/account");
  assert.equal(go.status, 303);
  assert.equal(new URL(go.headers.get("location"), base).searchParams.get("prompt"), "login");
});
