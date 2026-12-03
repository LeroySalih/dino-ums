// End-to-end smoke test of sign-in through Keycloak + UMS, driving DINO-lite
// in a headless browser. Needs the stack running and the import + extra seed done.
//   node e2e/smoke.cjs [path to a pupil-pin-cards CSV from the import]
// Env: DINO_LITE_URL (default http://localhost:3000)
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

const BASE = process.env.DINO_LITE_URL ?? "http://localhost:3000";
const DINO_PW = "Dino-test-1";
const results = [];

function latestCards() {
  const arg = process.argv[2];
  if (arg) return arg;
  const dir = path.join(__dirname, "..", "ums", "out");
  const files = fs.readdirSync(dir).filter((f) => f.startsWith("pupil-pin-cards-")).sort();
  return path.join(dir, files.at(-1));
}

async function check(name, fn) {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await fn(page);
    results.push([true, name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`FAIL ${name}\n     ${e.message.split("\n")[0]}`);
    await page.screenshot({ path: path.join(__dirname, `fail-${name.replace(/\W+/g, "-")}.png`) }).catch(() => {});
  } finally {
    await browser.close();
  }
}

async function emailLogin(page, user, pw) {
  await page.goto(BASE);
  await page.click("text=Sign in with email");
  await page.fill("#username", user);
  await page.fill("#password", pw);
  await page.click("#kc-login");
}
async function pinLogin(page, school, id, pin) {
  await page.goto(BASE);
  await page.click("text=Pupil card sign-in");
  await page.fill("#school_code", school);
  await page.fill("#pupil_id", id);
  await page.fill("#pin", pin);
  await page.click("input[type=submit]");
}
const expectText = async (page, text) => {
  await page.getByText(text, { exact: false }).first().waitFor({ timeout: 10000 });
};

(async () => {
  const cards = fs.readFileSync(latestCards(), "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
  const [, , school, pupilId, pin] = cards[0];

  await check("teacher+admin signs in with DINO password (bcrypt import)", async (p) => {
    await emailLogin(p, "leroy@westfield.test", DINO_PW);
    await expectText(p, "is DINO user_id for");
    await expectText(p, "25-10-DT");
    await expectText(p, "school_admin");
  });
  await check("same user again: password was re-hashed and still works", async (p) => {
    await emailLogin(p, "leroy@westfield.test", DINO_PW);
    await expectText(p, "is DINO user_id for");
  });
  await check("wrong password is refused", async (p) => {
    await emailLogin(p, "maya.rahman@pupils.westfield.test", "nope-nope-1");
    await expectText(p, "Invalid username or password");
  });
  await check("must_change_password asks for a new password", async (p) => {
    await emailLogin(p, "omar.khalid@westfield.test", DINO_PW);
    await p.locator("#password-new").waitFor({ timeout: 10000 });
  });
  await check("pupil with email signs in and sees their classes", async (p) => {
    await emailLogin(p, "ali.haddad@pupils.westfield.test", DINO_PW);
    await expectText(p, "Your classes");
    await expectText(p, "25-10-MA");
  });
  await check("PIN pupil signs in with pupil card", async (p) => {
    await pinLogin(p, school, pupilId, pin);
    await expectText(p, "Your classes");
    await expectText(p, "is DINO user_id for");
  });
  await check("wrong PIN is refused", async (p) => {
    await pinLogin(p, school, pupilId, pin === "000000" ? "111111" : "000000");
    await expectText(p, "not right");
  });
  await check("leaver (inactive in DINO) cannot sign in", async (p) => {
    await emailLogin(p, "rania.jaber@pupils.westfield.test", DINO_PW);
    await expectText(p, "disabled");
  });
  await check("parent from DINO's father_email sees both children", async (p) => {
    await emailLogin(p, "khalid.haddad@parents.test", "Parent-test-1");
    await expectText(p, "Your children");
    await expectText(p, "Sara");
    await expectText(p, "Ali");
  });
  await check("teacher in two groups picks one; guardian and teacher caps kept apart", async (p) => {
    await emailLogin(p, "noor.haddad@westfield.test", DINO_PW);
    await expectText(p, "Which group?");
    await p.locator("tr", { hasText: "Westfield" }).locator("button").click();
    await expectText(p, "Your children");
    await expectText(p, "Classes you teach");
    await p.click("text=switch group");
    await p.locator("tr", { hasText: "Al Noor" }).locator("button").click();
    await expectText(p, "25-7R-DT");
    await expectText(p, "is not in DINO's profiles");
  });
  await check("teacher creates a PIN pupil, who then signs in", async (p) => {
    await emailLogin(p, "noor.haddad@westfield.test", DINO_PW);
    await p.locator("tr", { hasText: "Westfield" }).locator("button").click();
    await p.locator("tr", { hasText: "25-7A-DT" }).locator("text=roster").click();
    const id = "e2e" + Math.floor(Math.random() * 1e5);
    await p.fill("input[name=given_name]", "Test");
    await p.fill("input[name=family_name]", "Pupil");
    await p.fill("input[name=pupil_id]", id);
    await p.click("text=Create");
    const msg = await p.locator(".ok").first().innerText();
    const newPin = /PIN (\d{6})/.exec(msg)[1];
    const b = await p.context().browser().newContext();
    const p2 = await b.newPage();
    await pinLogin(p2, "westfield", id, newPin);
    await expectText(p2, "25-7A-DT");
    await expectText(p2, "is not in DINO's profiles");
  });

  const failed = results.filter(([ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
