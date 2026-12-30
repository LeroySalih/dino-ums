// A pupil's email address that the school recorded is for contact only (Leroy, Dec 30 2026), on a real
// Keycloak: it doesn't sign in, the username does, and a login that is an email address still works.
// Runs inside the ums container (scripts/release-test.sh):
//   node contact-email.mjs <sign-in URL, as /account/sign-in gives it> <Keycloak's address in here>
// The pupils are made up and deleted at the end. Prints one line per check; a failure exits 1.
import { randomBytes } from "node:crypto";

const [, , signIn, keycloakAt] = process.argv;
const kc = await import(`${process.env.UMS_SRC ?? "/app/src"}/keycloak.js`);
const username = "zzcontact-one", email = "zzcontact1@example.invalid", second = "zzcontact2@example.invalid", login = "zzcontact3@example.invalid";
const password = randomBytes(18).toString("hex");
const WRONG = "That email, username or password is not right.";

const inside = (url) => { const u = new URL(url); return keycloakAt + u.pathname + u.search; };

/** One try from a fresh browser: { in: signed in, html }. */
async function attempt(name, pw = password) {
  const page = await fetch(inside(signIn), { redirect: "manual" });
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const action = (await page.text()).match(/<form[^>]*action="([^"]+)"/)[1].replaceAll("&amp;", "&");
  const res = await fetch(inside(action), { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams({ username: name, password: pw }) });
  return { in: res.status === 302, html: (await res.text()).replace(/\s+/g, " ") };
}

let failed = false;
const check = (what, ok) => { if (!ok) failed = true; console.log(`${ok ? "ok  " : "FAIL"}  ${what}`); };
const refused = async (name) => { const r = await attempt(name); return !r.in && r.html.includes(WRONG); };
const ids = [];
try {
  const id = await kc.createUser({ username, password: { value: password } });
  ids.push(id);
  // As setPupilEmail (src/pupilemail.js) does it.
  await kc.setEmail(id, email);
  await kc.setContactEmailOnly(id, true);
  check("a recorded address with the right password: answered as an unknown one", await refused(email));
  check("in capitals and with spaces too", await refused(` ${email.toUpperCase()} `));
  check("the username signs in", (await attempt(username)).in);
  check("Keycloak keeps the address, for a password link", (await kc.getUser(id)).email === email);
  await kc.setEnabled(id, false);
  await kc.setEnabled(id, true);
  await kc.setNames(id, { firstName: "Zz", lastName: "Contact" });
  check("still refused after other changes to the login", await refused(email));
  await kc.setEmail(id, second);
  await kc.setContactEmailOnly(id, true);
  check("a changed address is refused, and the username still signs in", (await refused(second)) && (await attempt(username)).in);
  ids.push(await kc.createUser({ username: login, email: login, password: { value: password } }));
  check("a pupil whose login is an email address signs in with it as before", (await attempt(login)).in);
} finally {
  for (const id of ids) await kc.deleteUser(id);
}
process.exit(failed ? 1 : 0);
