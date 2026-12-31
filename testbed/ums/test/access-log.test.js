// What Caddy logs (deploy/Caddyfile) holds nothing that opens or points to a person's page: every address
// of UMS is tried against its filter, so a new one with a code in its path fails here until it is added.
// scripts/release-test/access-log.sh tries the same file on a real Caddy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const [, words, rest] = /request>uri regexp "\(\?i:(.*?\.\*)\)\|(.*)" "\$1\$2"/.exec(read("../../../deploy/Caddyfile"));
// JavaScript can't ignore capitals in one part only, so the words are spelled both ways here: [eE][xX]...
const anyCase = words.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const logged = (uri) => uri.replace(new RegExp(`${anyCase}|${rest}`, "g"), (_, one, two) => `${one ?? ""}${two ?? ""}`);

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
  // Codes can be typed in small letters too, which look like any other word.
  for (const secret of ["SECRET", "abcdef"]) for (const r of routes) {
    const uri = r.replace(/:([a-zA-Z_]+)/g, (all, name) => HARMLESS.has(name) || (name === "code" && APP_CODE.test(r)) ? "word" : /token|code/.test(name) ? secret : ID);
    const line = logged(`${uri}?code=${secret}&email=${secret}`);
    assert.ok(!line.includes(secret) && !line.includes(ID), `${r} is logged as ${line}`);
  }
});

test("nor from the apps and the dashboard on the same server", () => {
  assert.equal(logged(`/api/tests/classes/${ID}/opened`), "/api/tests/classes//opened");
  assert.equal(logged("/api/tests/classes/class-7B/opened"), "/api/tests/classes//opened");
  assert.equal(logged("/api/tests/plan/assignments/1234"), "/api/tests/plan/assignments/");
  assert.equal(logged("/auth/callback?code=abc&state=def"), "/auth/callback");
  assert.equal(logged("/api/teacher/tests/57"), "/api/teacher/tests/");
  assert.equal(logged(`/teacher/classes/${ID}/games/kqxwzh`), "/teacher/classes//games/");
  assert.equal(logged("/api/sessions/kqxwzh/board"), "/api/sessions/");
  assert.equal(logged("/agent/install/qzkw"), "/agent/install/");
  assert.equal(logged("/parent-email/abcdefghijklmnopqrstuvwxyzabcdef/verified"), "/parent-email/");
  assert.equal(logged("/account/parent-emails"), "/account/parent-emails");
  assert.equal(logged("/someone@example.test/export%2Fabc%3Fcode=x"), "//");
});

test("the address itself stays readable for the security scan", () => {
  for (const same of ["/", "/wp-login.php", "/.env", "/v1/me", "/cgi-bin/../../etc/passwd", "/realms/mrsalih/protocol/openid-connect/token"]) assert.equal(logged(same), same);
  assert.equal(logged(`/school/${ID}/staff/${ID}/archive?done=1`), "/school//staff//archive");
  assert.equal(logged(`/v1/persons/${ID}/pin`), "/v1/persons//pin");
  assert.equal(logged("/v1/invitations/abcdef/accept"), "/v1/invitations/");
  assert.equal(logged("/Export/abc.DEF/x"), "/Export/");
  assert.equal(logged("/realms/mrsalih/login-actions/action-token?key=abc&client_id=x"), "/realms/mrsalih/login-actions/action-token");
});
