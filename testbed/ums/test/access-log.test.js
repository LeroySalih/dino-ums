// What Caddy logs (deploy/Caddyfile) holds nothing that opens or points to a person's page: every address
// of UMS is tried against its filter, so a new one with a code in its path fails here until it is added.
// scripts/release-test/access-log.sh tries the same file on a real Caddy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const [, pattern] = /request>uri regexp "(.*)" "\$1"/.exec(read("../../../deploy/Caddyfile"));
assert.ok(pattern.startsWith("(?i)"));
const logged = (uri) => uri.replace(new RegExp(pattern.slice(4), "gi"), (_, one) => one ?? "");

// Where each router is mounted (src/server.js, src/web.js).
const MOUNT = { "signup.js": "/signup", "wizard.js": "/signup", "noschoolpages.js": "/account/classes", "schoolpeoplepages.js": "/school/:id", "admin.js": "/v1/admin" };
const routes = [];
for (const f of readdirSync(new URL("../src/", import.meta.url)).filter((x) => x.endsWith(".js"))) {
  for (const m of read(`../src/${f}`).matchAll(/^\s*[a-zA-Z]+\.(?:get|post|put|patch|delete)\(\s*(\[[^\]]*\]|["'`][^"'`]*["'`])/gm)) {
    for (const [, path] of m[1].matchAll(/["'`](\/[^"'`]*)["'`]/g)) routes.push((MOUNT[f] ?? "") + path);
  }
}
const ID = "3f2b8c1e-0d4a-4c55-9a7e-1b2c3d4e5f60";
// Words that name no person and open nothing: an app, a role, a kind of detail, a step.
const HARMLESS = new Set(["app", "role", "key", "field", "verb", "what", "rest", "ks", "doc", "name"]);
const APP_CODE = /\/(?:apps|licensed-classes)\/:code/;

test("no code, token or id in any address of UMS reaches the log", () => {
  assert.ok(routes.length > 200 && routes.some((r) => r.includes(":token")), `found only ${routes.length} addresses`);
  for (const r of routes) {
    const uri = r.replace(/:([a-zA-Z_]+)/g, (all, name) => HARMLESS.has(name) || (name === "code" && APP_CODE.test(r)) ? "word" : /token|code/.test(name) ? "SECRET" : ID);
    const line = logged(`${uri}?code=SECRET&email=SECRET`);
    assert.ok(!line.includes("SECRET") && !line.includes(ID), `${r} is logged as ${line}`);
  }
});

test("the address itself stays readable for the security scan", () => {
  assert.equal(logged("/wp-login.php"), "/wp-login.php");
  assert.equal(logged("/.env"), "/.env");
  assert.equal(logged(`/school/${ID}/staff/${ID}/archive?done=1`), "/school//staff//archive");
  assert.equal(logged("/Export/abc.DEF/x"), "/Export/");
  assert.equal(logged("/realms/mrsalih/login-actions/action-token?key=abc&client_id=x"), "/realms/mrsalih/login-actions/action-token");
});
