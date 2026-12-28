// 5 wrong tries lock a sign-in (design rule 25), on a real Keycloak: pupil cards (pin), class
// codes (class), and a username or an email address with a password. Runs inside the ums
// container (scripts/release-test.sh):
//   node pin-lock.mjs <sign-in URL, as /account/sign-in gives it> <Keycloak's address in here> <ways...>
// The pupils are made up and deleted at the end. Prints one line per check; a failure exits 1.
import { randomBytes } from "node:crypto";

const [, , signIn, keycloakAt, ...ways] = process.argv;
const kc = await import(`${process.env.UMS_SRC ?? "/app/src"}/keycloak.js`);
const FORMS = {
  username: { name: "username", users: ["zzlock-one", "zzlock-two"], typed: [null, "zzlock-one", "zzlock-two"] },
  email: { name: "username", users: ["zzlock1@example.invalid", "zzlock2@example.invalid"], typed: [null, "zzlock1@example.invalid", "zzlock2@example.invalid"] },
  class: { code: "class_code", name: "made_up_name", users: ["zz9zz9.red-goose", "zz9zz9.blue-fox"], typed: ["ZZ9ZZ9", "red goose", "blue fox"] },
  pin: { code: "school_code", name: "pupil_id", users: ["zzlock.p1", "zzlock.p2"], typed: ["zzlock", "p1", "p2"] },
};
// Random passwords, because Keycloak refuses one that was ever in a data breach.
const RIGHT = { pin: "271828", password: randomBytes(18).toString("hex") }, NEW = { pin: "314159", password: randomBytes(18).toString("hex") };
const WRONG = { pin: "000000", password: "000000" };
if (!ways.length || ways.some((w) => !FORMS[w])) throw new Error(`say which ways to try: ${Object.keys(FORMS).join(", ")}`);
const secret = (f, s) => (f.code ? s.pin : s.password);
const setSecret = (f, id, s) => (f.code ? kc.setPin(id, secret(f, s)) : kc.setPassword(id, secret(f, s)));

const inside = (url) => { const u = new URL(url); return keycloakAt + u.pathname + u.search; };
const cookiesOf = (jar, res) => { for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(";")[0].split(/=(.*)/s); jar[k] = v; } };
const header = (jar) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");

/** One try from a fresh browser: true when signed in, else false. */
async function attempt(kind, name, typed) {
  const f = FORMS[kind], jar = {};
  const page = await fetch(inside(signIn) + (f.code ? `&pupil_login=${kind}` : ""), { redirect: "manual" });
  cookiesOf(jar, page);
  const html = await page.text();
  if (!html.includes(`name="${f.code ?? "password"}"`)) throw new Error(`no ${kind} form (${page.status})`);
  const action = html.match(/<form[^>]*action="([^"]+)"/)[1].replaceAll("&amp;", "&");
  const res = await fetch(inside(action), { method: "POST", redirect: "manual", headers: { cookie: header(jar) },
    body: new URLSearchParams({ ...(f.code ? { [f.code]: f.typed[0], pin: secret(f, typed) } : { password: secret(f, typed) }), [f.name]: name }) });
  await res.text();
  // Keycloak counts the try just after it has answered.
  await new Promise((r) => setTimeout(r, 1200));
  if (res.status !== 302 && res.status !== 200) throw new Error(`${kind}: Keycloak answered ${res.status}`);
  return res.status === 302;
}

let failed = false;
const check = (what, got, want) => { if (got !== want) failed = true; console.log(`${got === want ? "ok  " : "FAIL"}  ${what}`); };
for (const kind of ways) {
  const f = FORMS[kind], ids = [];
  try {
    for (const username of f.users) {
      const id = await kc.createUser({ username, firstName: "Made up", ...(kind === "email" ? { email: username, lastName: "Person" } : {}) });
      ids.push(id);
      await setSecret(f, id, RIGHT);
    }
    const [, one, two] = f.typed;
    for (let i = 0; i < 4; i++) await attempt(kind, one, WRONG);
    check(`${kind}: the right one still works after 4 wrong ones`, await attempt(kind, one, RIGHT), true);
    for (let i = 0; i < 4; i++) await attempt(kind, one, WRONG);
    check(`${kind}: signing in started the count again`, await attempt(kind, one, RIGHT), true);
    for (let i = 0; i < 5; i++) await attempt(kind, one, WRONG);
    check(`${kind}: 5 wrong tries lock the sign-in, even with the right one`, await attempt(kind, one, RIGHT), false);
    check(`${kind}: somebody else still signs in`, await attempt(kind, two, RIGHT), true);
    await setSecret(f, ids[0], NEW);
    if (f.code) check(`${kind}: a new PIN unlocks it`, await attempt(kind, one, NEW), true);
    else console.log(`note  ${kind}: a new password ${await attempt(kind, one, NEW) ? "unlocks it" : "does not unlock it"}`);
  } finally {
    for (const id of ids) await kc.deleteUser(id);
  }
}
process.exit(failed ? 1 : 0);
