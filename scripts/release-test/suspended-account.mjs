// A child under 13 who made an account alone, which we suspended (Leroy, Dec 29 2026), on a real
// Keycloak: only the right password shows why. Runs inside
// the ums container (scripts/release-test.sh):
//   node suspended-account.mjs <sign-in URL, as /account/sign-in gives it> <Keycloak's address in here>
// The pupil is made up and deleted at the end. Prints one line per check; a failure exits 1.
import { randomBytes } from "node:crypto";

const [, , signIn, keycloakAt] = process.argv;
const kc = await import(`${process.env.UMS_SRC ?? "/app/src"}/keycloak.js`);
const username = "zzsuspended-one", email = "zzsuspended1@example.invalid", password = randomBytes(18).toString("hex");
const WHY = "This account is suspended because we think you are under 13. Our terms say you must be 13 or over to make your own account. If this is a mistake, email privacy@mr-salih.org and we can open it again.";
const WRONG = "That email, username or password is not right.";

const inside = (url) => { const u = new URL(url); return keycloakAt + u.pathname + u.search; };

/** One try from a fresh browser: { in: signed in, html }. */
async function attempt(name, pw) {
  const page = await fetch(inside(signIn), { redirect: "manual" });
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const action = (await page.text()).match(/<form[^>]*action="([^"]+)"/)[1].replaceAll("&amp;", "&");
  const res = await fetch(inside(action), { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams({ username: name, password: pw }) });
  const html = (await res.text()).replace(/\s+/g, " ");
  await new Promise((r) => setTimeout(r, 1200)); // Keycloak counts a wrong try just after it has answered
  return { in: res.status === 302, html };
}

let failed = false;
const check = (what, ok) => { if (!ok) failed = true; console.log(`${ok ? "ok  " : "FAIL"}  ${what}`); };
const id = await kc.createUser({ username, email, password: { value: password } });
try {
  check("before: the username and the address both sign in", (await attempt(username, password)).in && (await attempt(email, password)).in);
  // As suspendUnderThirteen (src/underthirteen.js) does it.
  await kc.setSuspendedUnderThirteen(id, true);
  await kc.setEnabled(id, false);
  await kc.endUserSessions(id);
  const user = await kc.getUser(id);
  check("suspended: Keycloak keeps the address", user.email === email && user.enabled === false);
  const right = await attempt(username, password);
  check("suspended: the right password shows why", !right.in && right.html.includes(WHY));
  const wrong = await attempt(username, "000000");
  check("suspended: a wrong password says nothing about it", !wrong.in && wrong.html.includes(WRONG) && !wrong.html.includes("under 13"));
  const byEmail = await attempt(email, password);
  check("suspended: the address with the right password shows why too", !byEmail.in && byEmail.html.includes(WHY));
  await kc.setEnabled(id, true);
  await kc.setSuspendedUnderThirteen(id, false);
  check("unsuspended: the username and the address both sign in", (await attempt(username, password)).in && (await attempt(email, password)).in);
  await kc.setEnabled(id, false);
  check("switched off for another reason: no word about age", !(await attempt(username, password)).html.includes("under 13"));
} finally {
  await kc.deleteUser(id);
}
process.exit(failed ? 1 : 0);
