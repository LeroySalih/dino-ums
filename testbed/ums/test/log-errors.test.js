// UMS's log says enough to find a fault, and never holds a value from the database, an address or a username.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { migrate } from "../src/migrate.js";
import { asViewer, pool, tx } from "../src/db.js";
import { fromDatabase, publicMessage, why } from "../src/why.js";

const VALUE = "value-one@example.test";
const caught = (p) => p.then(() => assert.fail("it should have failed"), (e) => e);
before(() => migrate({ reset: true, log: () => {} }));
after(() => pool.end());

test("a database error is logged by its code, table, constraint and place, without its values", async () => {
  const add = (db) => db.query("insert into account (keycloak_sub, email) values (gen_random_uuid(), $1)", [VALUE]);
  await add(pool);
  const e = await caught(tx(add));
  assert.match(e.detail, /value-one/, "the test itself: Postgres did name the value");
  assert.ok(fromDatabase(e));
  assert.match(why(e), /^database error 23505 table=account constraint=\w+/);
  assert.doesNotMatch(why(e), /value-one/);

  const cast = await caught(pool.query("select $1::uuid", [VALUE]));
  assert.match(cast.message, /value-one/, "the test itself: a wrong value is in the message");
  assert.equal(why(cast), "database error 22P02");
});

test("the place is UMS's own code, nearest first", async () => {
  const e = await caught(asViewer(null, () => {}).catch((x) => { x.stack += `\n    at go (${new URL("../src/people.js", import.meta.url).pathname}:12:3)\n    at async file://${new URL("../src/signup.js", import.meta.url).pathname}:88:5`; throw x; }));
  assert.equal(why(e), "error: asViewer needs a person at people.js:12 < signup.js:88");
});

test("addresses, usernames and quoted text stay out of the other errors too", () => {
  for (const [e, want] of [
    [new Error(`keycloak GET http://kc/admin/realms/m/users?exact=true&email=value-one%40example.test: 500 {"value-one":1}`), "error: keycloak GET: 500"],
    [new Error("keycloak PUT http://kc/admin/realms/m/users/5eed0000-0000-4000-8000-000000000001/reset-password: 500 x"), "error: keycloak PUT: 500"],
    [new Error(`keycloak set names: 409 {"errorMessage":"value-one"}`), "error: keycloak set names: 409"],
    [Object.assign(new Error("Paddle PATCH /subscriptions/sub_01hv8x29kz0t586xy6zn1a62ny/cancel: 404 not_found Subscription sub_01hv8x29kz0t586xy6zn1a62ny of value-one"), { paddleStatus: 404 }),
      "error: Paddle PATCH /subscriptions/<id>/cancel: 404 not_found"],
    [new Error("keycloak create user value-one: 409"), "error: keycloak create user: 409"],
    [new Error(`keycloak service token: 401 {"error":"value-one"}`), "error: keycloak service token: 401"],
    [Object.assign(new Error(`550 <${VALUE}> refused`), { responseCode: 550, code: "EENVELOPE" }), "mail error 550 EENVELOPE"],
    [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }), "TypeError: fetch failed (ECONNREFUSED)"],
  ]) assert.equal(why(e), want);
  let bad; try { JSON.parse(`value-one`); } catch (e) { bad = e; }
  assert.equal(why(bad), "SyntaxError");
});

test("the person is told UMS's own refusals, and never the words of any other error", async () => {
  assert.equal(publicMessage(Object.assign(new Error("No such pupil"), { status: 404 })), "No such pupil");
  const cast = await caught(pool.query("select $1::uuid", [VALUE]));
  for (const e of [cast, new Error("keycloak GET http://kc/users?email=value-one%40example.test: 500")]) assert.equal(publicMessage(e), "Something went wrong");
});

test("an error nobody caught stops UMS without printing its values", () => {
  const run = (code) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { stopOnUncaught } from "${new URL("../src/why.js", import.meta.url)}"; stopOnUncaught();
     const e = Object.assign(new Error("Key value-one"), { severity: "ERROR", code: "23505", detail: "value-one", table: "account" }); ${code}`], { encoding: "utf8" });
  for (const code of ["throw e", "await Promise.reject(e)", "setTimeout(() => Promise.reject(e))"]) {
    const r = run(code);
    assert.equal(r.status, 1, code);
    assert.equal(r.stderr.trim(), "[ums] stopped: database error 23505 table=account", code);
  }
});

test("nothing in src/ logs an error any other way", async () => {
  const dir = new URL("../src/", import.meta.url), wrong = [];
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".js") || f === "why.js") continue;
    (await readFile(new URL(f, dir), "utf8")).split("\n").forEach((l, i) => {
      const said = /(?:console\.\w+|\blog(?:\.\w+)?)\((.*)/.exec(l)?.[1];
      // An error's own fields, or the whole error, handed to a log. e.refused: platformadmin.js's own words.
      if (said && !/e\.refused/.test(l) && (/\b(?:e|x|err|error)\.(?:message|detail|stack|hint|where)\b/.test(said) || /(?:^|, )(?:e|x|err|error)\)/.test(said))) wrong.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(wrong, []);
});
