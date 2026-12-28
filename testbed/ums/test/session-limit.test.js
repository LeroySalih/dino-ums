// People are signed out after 2 hours without use (Leroy, Dec 28 2026): UMS's own
// pages here, and the Keycloak sign-in session through both realm files and the extension.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { createWebSession, _test } = await import("../src/websession.js");

let base, server;
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function signedIn() {
  const acc = (await pool.query(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `sl-${randomUUID()}@example.test`])).rows[0].id;
  let cookie;
  const { token } = await createWebSession(pool, { cookie: (name, value) => { cookie = `${name}=${value}`; } }, { accountId: acc });
  return { cookie, id: _test.hash(token) };
}
const status = async (cookie) => (await fetch(`${base}/account`, { headers: { cookie }, redirect: "manual" })).status;
/** Moves the session into the past, as if this many minutes went by. */
const pass = (id, minutes) => pool.query(
  `update web_session set created_at = created_at - make_interval(mins => $2), expires_at = expires_at - make_interval(mins => $2) where id_hash = $1`, [id, minutes]);

test("a session nobody uses for 2 hours is over", async () => {
  const s = await signedIn();
  await pass(s.id, 119);
  assert.equal(await status(s.cookie), 200);
  await pass(s.id, 121);
  assert.equal(await status(s.cookie), 303);
});

test("using it keeps it going, but never past 8 hours from sign-in", async () => {
  const s = await signedIn();
  for (let i = 0; i < 4; i++) {
    await pass(s.id, 110);
    assert.equal(await status(s.cookie), 200, `after ${(i + 1) * 110} minutes`);
  }
  await pass(s.id, 41); // 481 minutes after sign-in, 41 after the last use
  assert.equal(await status(s.cookie), 303);
});

test("Keycloak has the same limit in both realm files and the extension, and no Remember me", () => {
  const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
  for (const p of ["deploy/keycloak/realm/mrsalih-realm.json", "testbed/keycloak/realm/mrsalih-realm.json"]) {
    const realm = JSON.parse(read(p));
    assert.equal(realm.ssoSessionIdleTimeout, 7200, p);
    assert.equal(realm.rememberMe, false, p);
  }
  assert.match(read("testbed/keycloak/extension/src/main/java/org/mrsalih/keycloak/SignInTimeLimit.java"), /IDLE_SECONDS = 7200;/);
});

test("Keycloak deletes its sign-in events, which hold IP addresses, after 30 days", () => {
  const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
  for (const p of ["deploy/keycloak/realm/mrsalih-realm.json", "testbed/keycloak/realm/mrsalih-realm.json"]) {
    const realm = JSON.parse(read(p));
    assert.equal(realm.eventsExpiration, 30 * 24 * 60 * 60, p);
    assert.equal(realm.attributes.adminEventsExpiration, "2592000", p);
    assert.equal(realm.adminEventsEnabled, true, p);
    assert.equal(realm.adminEventsDetailsEnabled, false, `${p}: the details hold names and emails`);
    assert.ok(realm.enabledEventTypes.includes("USER_DISABLED_BY_TEMPORARY_LOCKOUT"), p);
    assert.ok(realm.users.find((u) => u.serviceAccountClientId === "ums-backend").clientRoles["realm-management"].includes("view-events"), p);
  }
  assert.match(read("testbed/keycloak/extension/src/main/java/org/mrsalih/keycloak/SavedEvents.java"), /EXPIRY_SECONDS = 2592000;/);
});
