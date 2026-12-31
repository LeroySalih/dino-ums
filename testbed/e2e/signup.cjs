// End-to-end test of sign-up (docs/design/08-sign-up.md) in a headless browser.
// Schools only (Leroy, Dec 5, 2026): there is no public teacher sign-up, so
// the teacher comes from a verified school's invitation: invite link ->
// Keycloak registration -> email check (read from Mailpit) -> teacher at the
// school and has the class from the invitation, a pupil makes an
// account from the class link and waits for the teacher.
// Needs the testbed running (docker compose up) with Mailpit, and an invitation
// to teach a class at a verified school (made at UMS, /school/<id>):
//   INVITE_URL=... INVITE_EMAIL=... node e2e/signup.cjs [screenshot dir]
// Env: DINO_LITE_URL (default http://localhost:3000), UMS_URL (http://localhost:4000),
//      MAILPIT_URL (http://localhost:8025). Without INVITE_URL only the first checks run.
const { chromium } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const DINO = process.env.DINO_LITE_URL ?? "http://localhost:3000";
const UMS = process.env.UMS_URL ?? "http://localhost:4000";
const MAIL = process.env.MAILPIT_URL ?? "http://localhost:8025";
const SHOTS = process.argv[2] ?? null;
const PW = "Signup-test-1";
const stamp = Date.now();
const results = [];
let browser;

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function check(name, fn) {
  const ctx = await browser.newContext({ deviceScaleFactor: SHOTS ? 2 : 1, viewport: { width: 1200, height: 860 } });
  const page = await ctx.newPage();
  try {
    await fn(page);
    results.push(true);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push(false);
    console.log(`FAIL ${name}\n     ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: path.join(__dirname, `fail-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

const expectText = (page, text) => page.getByText(text, { exact: false }).first().waitFor({ timeout: 15000 });

/** The newest link Keycloak emailed to this address. */
async function emailedLink(to, re) {
  for (let i = 0; i < 30; i++) {
    const list = await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
    const m = list.messages?.[0];
    if (m) {
      const full = await (await fetch(`${MAIL}/api/v1/message/${m.ID}`)).json();
      const link = (full.Text ?? "").match(re)?.[0];
      if (link) return link;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`no email with a link for ${to}`);
}
const VERIFY = /http\S+login-actions\/action-token\S+/;

/** Keycloak's registration form, then the emailed check. Ends wherever Keycloak sends the browser. */
async function register(page, { email, first, last }) {
  await page.waitForSelector("#kc-register-form, form#kc-register-form, input[name=firstName]", { timeout: 15000 });
  await shot(page, `${first.toLowerCase()}-2-keycloak-form`);
  await page.fill("input[name=email]", email);
  await page.fill("input[name=firstName]", first);
  await page.fill("input[name=lastName]", last);
  await page.click("input[type=submit], button[type=submit]");
  await expectText(page, "email");
  await shot(page, `${first.toLowerCase()}-3-check-email`);
  // Keycloak 26.8 asks for the password after the email check, so nobody sets
  // a password on an address they can't read.
  await page.goto(await emailedLink(email, VERIFY));
  await page.waitForSelector("input[name=password-new]", { timeout: 15000 });
  await shot(page, `${first.toLowerCase()}-4-choose-password`);
  await page.fill("input[name=password-new]", PW);
  await page.fill("input[name=password-confirm]", PW);
  await page.click("input[type=submit], button[type=submit]");
}

let joinCode = null;
let joinLink = null;
const teacherEmail = process.env.INVITE_EMAIL ?? `t${stamp}@signup.test`;

(async () => {
  browser = await chromium.launch();

  await check("sign-in page links to UMS sign-up", async (p) => {
    await p.goto(`${DINO}/login`);
    const href = await p.getAttribute("#kc-registration a", "href");
    if (!href?.startsWith(`${UMS}/signup?app=dino-lite`)) throw new Error(`link is ${href}`);
  });

  await check("the sign-up page has no teacher sign-up: accounts come from schools", async (p) => {
    await p.goto(DINO);
    await p.click("text=How accounts work");
    await expectText(p, "Accounts come from your school");
    await shot(p, "start-schools-only");
    if (await p.locator("button:has-text('Create teacher account')").count()) throw new Error("a teacher sign-up button is still there");
    const r = await p.request.post(`${UMS}/signup`, { form: { kind: "teacher", country: "SA" }, maxRedirects: 0 });
    if (r.status() !== 200 || !(await r.text()).includes("Accounts come from your school")) throw new Error(`POST /signup gave ${r.status()}`);
  });

  if (!process.env.INVITE_URL) {
    console.log("skip the rest: set INVITE_URL and INVITE_EMAIL (a teacher's invitation to a verified school, with a class)");
  } else {
  await check("invited teacher signs up from the email link and joins the school", async (p) => {
    await p.goto(process.env.INVITE_URL);
    await expectText(p, "You're invited to join");
    await shot(p, "invite-1-page");
    await p.click("button:has-text('Create my account')");
    await register(p, { email: teacherEmail, first: "Ivy", last: "Invited" });
    await expectText(p, "You're now a teacher at");
    await shot(p, "invite-2-joined");
  });

  let className;
  await check("teacher signs in and has the class from the invitation, with its join code", async (p) => {
    await p.goto(`${DINO}/login`);
    await p.fill("#username", teacherEmail);
    await p.fill("#password", PW);
    await p.click("#kc-login");
    await expectText(p, "Hello Ivy");
    if (await p.locator("button:has-text('Make class')").count()) throw new Error("a teacher is offered Make class");
    const row = p.locator("tr:has(a:has-text('roster'))").first();
    className = (await row.locator("td:nth-child(2)").innerText()).trim();
    joinCode = (await row.locator("td:nth-child(4) code").innerText()).trim();
    if (!/^[A-Z2-9]{6}$/.test(joinCode)) throw new Error(`join code ${joinCode}`);
    joinLink = await row.locator("td:nth-child(5) a").getAttribute("href");
    await shot(p, "teacher-4-class-with-join-code");
  });

  const pupilLogin = `pat${stamp % 100000}`;
  await check("pupil opens the class link, makes a username account, waits, teacher lets them in", async (p) => {
    await p.goto(joinLink);
    await expectText(p, `You're joining ${className}`);
    await p.fill("#given", "Pat");
    await p.fill("#family", "Pupil");
    await p.fill("#login", pupilLogin);
    await p.fill("#pw", PW);
    await p.fill("#pw2", PW);
    await shot(p, "pupil-1-join-page");
    await p.click("button:has-text('Create account and join')");
    await expectText(p, "Your teacher needs to let you in");
    await shot(p, "pupil-2-waiting");
    // The same username again is refused.
    await p.goto(joinLink);
    await p.fill("#given", "Other"); await p.fill("#family", "Kid"); await p.fill("#login", pupilLogin);
    await p.fill("#pw", PW); await p.fill("#pw2", PW);
    await p.click("button:has-text('Create account and join')");
    await expectText(p, "already used");
    // The teacher says yes.
    const t = await p.context().browser().newContext();
    const tp = await t.newPage();
    await tp.goto(`${DINO}/login`);
    await tp.fill("#username", teacherEmail);
    await tp.fill("#password", PW);
    await tp.click("#kc-login");
    await tp.click(`tr:has-text('${className}') >> text=roster`);
    await expectText(tp, "Waiting to join");
    await shot(tp, "teacher-5-waiting-to-join");
    await tp.click("button:has-text('Let in')");
    await expectText(tp, "Pat");
    await t.close();
    // The pupil signs in with the username: no email check, straight in, in the class.
    await p.goto(`${DINO}/login`);
    await p.fill("#username", pupilLogin);
    await p.fill("#password", PW);
    await p.click("#kc-login");
    await expectText(p, "Hello Pat Pupil");
    await expectText(p, "Your classes");
    await shot(p, "pupil-3-signed-in");
  });

  await check("there is no pupil sign-up without a class link", async (p) => {
    const r = await p.goto(`${UMS}/signup/pupil?app=dino-lite`);
    if (r.status() !== 404) throw new Error(`status ${r.status()}`);
  });

  await check("someone with an account uses 'Sign in' and goes straight back", async (p) => {
    await p.goto(`${UMS}/signup?app=dino-lite&return_to=${encodeURIComponent(`${DINO}/login`)}`);
    await p.click("a:has-text('Sign in')");
    await p.fill("#username", teacherEmail);
    await p.fill("#password", PW);
    await p.click("#kc-login");
    await p.waitForURL(`${DINO}/**`, { timeout: 15000 });
    await expectText(p, "Hello Ivy");
  });

  }

  await browser.close();
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
