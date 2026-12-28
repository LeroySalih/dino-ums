// 5 wrong PINs lock a pupil's sign-in, for the class form and the pupil card form, on a real
// Keycloak. Runs inside the ums container (scripts/release-test.sh):
//   node pin-lock.mjs <sign-in URL, as /account/sign-in gives it> <Keycloak's address in here>
// The pupils are made up and deleted at the end. Prints one line per check; a failure exits 1.
const [, , signIn, keycloakAt] = process.argv;
const kc = await import(`${process.env.UMS_SRC ?? "/app/src"}/keycloak.js`);
const FORMS = {
  class: { code: "class_code", name: "made_up_name", users: ["zz9zz9.red-goose", "zz9zz9.blue-fox"], typed: ["ZZ9ZZ9", "red goose", "blue fox"] },
  pin: { code: "school_code", name: "pupil_id", users: ["zzlock.p1", "zzlock.p2"], typed: ["zzlock", "p1", "p2"] },
};
const RIGHT = "271828", WRONG = "000000", NEW = "314159";

const inside = (url) => { const u = new URL(url); return keycloakAt + u.pathname + u.search; };
const cookiesOf = (jar, res) => { for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(";")[0].split(/=(.*)/s); jar[k] = v; } };
const header = (jar) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");

/** One try from a fresh browser: true when signed in, else false. */
async function attempt(kind, name, pin) {
  const f = FORMS[kind], jar = {};
  const page = await fetch(`${inside(signIn)}&pupil_login=${kind}`, { redirect: "manual" });
  cookiesOf(jar, page);
  const html = await page.text();
  if (!html.includes(`name="${f.code}"`)) throw new Error(`no ${kind} form (${page.status})`);
  const action = html.match(/<form[^>]*action="([^"]+)"/)[1].replaceAll("&amp;", "&");
  const res = await fetch(inside(action), { method: "POST", redirect: "manual", headers: { cookie: header(jar) },
    body: new URLSearchParams({ [f.code]: f.typed[0], [f.name]: name, pin }) });
  await res.text();
  // Keycloak counts the try just after it has answered.
  await new Promise((r) => setTimeout(r, 1200));
  if (res.status !== 302 && res.status !== 200) throw new Error(`${kind}: Keycloak answered ${res.status}`);
  return res.status === 302;
}

let failed = false;
const check = (what, got, want) => { if (got !== want) failed = true; console.log(`${got === want ? "ok  " : "FAIL"}  ${what}`); };
for (const kind of Object.keys(FORMS)) {
  const f = FORMS[kind], ids = [];
  try {
    for (const username of f.users) {
      const id = await kc.createUser({ username, firstName: "Made up" });
      ids.push(id);
      await kc.setPin(id, RIGHT);
    }
    const [, one, two] = f.typed;
    for (let i = 0; i < 4; i++) await attempt(kind, one, WRONG);
    check(`${kind}: the right PIN still works after 4 wrong ones`, await attempt(kind, one, RIGHT), true);
    for (let i = 0; i < 4; i++) await attempt(kind, one, WRONG);
    check(`${kind}: signing in started the count again`, await attempt(kind, one, RIGHT), true);
    for (let i = 0; i < 5; i++) await attempt(kind, one, WRONG);
    check(`${kind}: 5 wrong PINs lock the sign-in, even with the right PIN`, await attempt(kind, one, RIGHT), false);
    check(`${kind}: a classmate still signs in`, await attempt(kind, two, RIGHT), true);
    await kc.setPin(ids[0], NEW);
    check(`${kind}: a new PIN unlocks it`, await attempt(kind, one, NEW), true);
  } finally {
    for (const id of ids) await kc.deleteUser(id);
  }
}
process.exit(failed ? 1 : 0);
