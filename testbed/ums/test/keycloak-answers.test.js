// Keycloak logs nothing for some refusals (a 409 or a 400 when its database refused), so UMS writes one line for every
// answer it didn't expect: the action and the status code, never an address, a username, an id or Keycloak's words.
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

const VALUE = "value-one", ID = "5eed0000-0000-4000-8000-000000000001", EMAIL = "value-one@example.test";
let server, keycloak, answer, asked, logged;
const realError = console.error;
before(async () => {
  server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const [status, body] = req.url.endsWith("/token") && answer.token === undefined ? [200, { access_token: "t", expires_in: 1 }] : (answer.token ?? answer.other);
    req.resume().on("end", () => res.writeHead(status, { "content-type": "application/json" }).end(status === 204 ? undefined : JSON.stringify(body)));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.KC_INTERNAL_URL = `http://127.0.0.1:${server.address().port}`;
  const { config } = await import("../src/config.js");
  assert.equal(config.keycloak.internalUrl, process.env.KC_INTERNAL_URL, "the test itself: UMS must ask this stand-in");
  keycloak = await import("../src/keycloak.js");
});
beforeEach(() => { asked = []; logged = []; console.error = (...a) => logged.push(a.join(" ")); });
after(() => { console.error = realError; server.close(); server.closeAllConnections(); });

const said = { errorMessage: `User exists with same username or email ${EMAIL}` };
const refused = async (status, work, body = said) => { answer = { other: [status, body] }; await assert.rejects(work); return logged; };

test("an answer UMS didn't expect is one line with the action and the status code only", async () => {
  for (const [status, action, work] of [
    [409, "create user", () => keycloak.createUser({ username: VALUE, email: EMAIL })],
    [400, "find user by email", () => keycloak.findUserByEmail(EMAIL)],
    [400, "find user by username", () => keycloak.findUserByUsername(VALUE)],
    [500, "delete user", () => keycloak.deleteUser(VALUE)],
    [404, "set pin", () => keycloak.setPin(VALUE, "1234")],
    [403, "read admin events", () => keycloak.savedEvents("admin")],
    [200, "create user", () => keycloak.createUser({ username: VALUE })],
  ]) {
    logged = [];
    assert.deepEqual(await refused(status, work), [`[keycloak] error ${status}: ${action}`]);
  }
});

test("what the page or job that failed logs next holds no id either", async () => {
  const { why } = await import("../src/why.js");
  for (const [action, work] of [
    ["set names", () => keycloak.setNames(ID, { firstName: VALUE, lastName: VALUE })],
    ["set password", () => keycloak.setPassword(ID, VALUE)],
    ["switch login on or off", () => keycloak.setEnabled(ID, false)],
    ["delete session", () => keycloak.deleteSession(ID)],
    ["find user by username", () => keycloak.findUserByUsername(VALUE)],
  ]) {
    answer = { other: [409, said] };
    const e = await work().then(() => assert.fail("it should have failed"), (x) => x);
    assert.match(why(e), new RegExp(`^error: keycloak ${action}: 409( at |$)`));
    assert.doesNotMatch([why(e), ...logged].join(), new RegExp(`${ID}|${VALUE}|http`));
  }
});

test("a refused sign-in of UMS itself is logged too", async () => {
  answer = { token: [401, { error: VALUE }] };
  await assert.rejects(keycloak.getUser(VALUE), (e) => !e.message.includes(VALUE));
  assert.deepEqual(logged, ["[keycloak] error 401: service token"]);
});

test("answers UMS expects aren't logged: no such user, and a password the rules refuse", async () => {
  answer = { other: [404, { error: "User not found" }] };
  assert.equal(await keycloak.getUser(VALUE), null);
  await keycloak.deleteUser(VALUE);
  await refused(400, () => keycloak.setPassword(VALUE, "x"), { errorMessage: "invalidPasswordMinLengthMessage" });
  assert.ok(asked.some((a) => a.startsWith("PUT ")), "the test itself: the password was sent");
  assert.deepEqual(logged, []);
});
