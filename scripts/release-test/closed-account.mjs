// A child under 13 who made an account alone, which we closed (Leroy, Dec 29 2026), on a real
// Keycloak: only the right password shows why, and the address no longer signs in. Runs inside
// the ums container (scripts/release-test.sh):
//   node closed-account.mjs <sign-in URL, as /account/sign-in gives it> <Keycloak's address in here>
// The pupil is made up and deleted at the end. Prints one line per check; a failure exits 1.
import { randomBytes } from "node:crypto";

const [, , signIn, keycloakAt] = process.argv;
const kc = await import(`${process.env.UMS_SRC ?? "/app/src"}/keycloak.js`);
const username = "zzclosed-one", email = "zzclosed1@example.invalid", password = randomBytes(18).toString("hex");
const WHY = "This account is closed because we found out that you are under 13. If you want to keep your work, ask your parent or carer to email privacy@mr-salih.org by 28 January 2027. They can make an account for you, and we can move your work to it. If nobody asks by then, we delete your account and your work.";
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
  // As closeUnderThirteen (src/underthirteen.js) does it.
  await kc.setClosedUnderThirteen(id, "2027-01-28");
  await kc.setEnabled(id, false);
  await kc.endUserSessions(id);
  await kc.setEmail(id, null);
  const user = await kc.getUser(id);
  check("closed: Keycloak holds no address", !user.email && user.enabled === false);
  const right = await attempt(username, password);
  check("closed: the right password shows why, with the date", !right.in && right.html.includes(WHY));
  const wrong = await attempt(username, "000000");
  check("closed: a wrong password says nothing about it", !wrong.in && wrong.html.includes(WRONG) && !wrong.html.includes("under 13"));
  const byEmail = await attempt(email, password);
  check("closed: the deleted address gets the ordinary answer", !byEmail.in && byEmail.html.includes(WRONG) && !byEmail.html.includes("under 13"));
  await kc.setEnabled(id, true);
  await kc.setClosedUnderThirteen(id, null);
  check("opened again: the username signs in", (await attempt(username, password)).in);
  await kc.setEnabled(id, false);
  check("switched off for another reason: no word about age", !(await attempt(username, password)).html.includes("under 13"));
} finally {
  await kc.deleteUser(id);
}
process.exit(failed ? 1 : 0);
