// The UK's own legal pages (Dec 27 2026): the UK site shows the UK company and
// the UK's rules, the Saudi site keeps its text, and UMS doesn't start when a
// country's file is missing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";

const lg = await import("../src/legal.js");
const pn = await import("../src/pupilnotice.js");
const { readInstallation, _setInstallation } = await import("../src/installation.js");
const { pool } = await import("../src/db.js");
const { currentAgreementVersion, isPlaceholderVersion } = await import("../src/agreements.js");

const HOME_ON = { selfSignup: true, parentHomeAccounts: true, schoolPickList: true, school: true };
const uk = { ...readInstallation({ UMS_INSTALLATION: "uk" }), ...HOME_ON };
const sa = { ...readInstallation({ UMS_INSTALLATION: "sa" }), guest: true, teacher: true, school: true };
let base, server, was;

before(async () => {
  was = _setInstallation(uk);
  const app = express();
  app.use(lg.legalRoutes);
  app.use(pn.pupilNoticeRoutes);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setInstallation(was); server?.close(); await pool.end(); });

const page = async (path) => { const r = await fetch(base + path); assert.equal(r.status, 200, path); return r.text(); };
const PUPILS = ["/legal/pupils/ks2", "/legal/pupils/ks3-5", "/legal/pupils/ks2/sheet", "/legal/pupils/ks3-5/sheet"];

test("UK pages name the UK company and nothing Saudi, unfinished or personal", async () => {
  _setInstallation(uk);
  for (const p of ["/legal/terms", "/legal/privacy"]) {
    const html = await page(p);
    assert.match(html, /MR-SALIH LTD/, p);
    assert.match(html, /17645595/, p);
  }
  for (const p of PUPILS) assert.match(await page(p), /MR-SALIH LTD/, p);
  for (const p of ["/", "/concern", "/legal/pupils", "/legal/terms", "/legal/privacy", "/legal/terms.md", "/legal/privacy.md", "/legal/pupils/ks2.md", "/legal/pupils/ks3-5.md", ...PUPILS]) {
    assert.doesNotMatch(await page(p), /Saudi|PDPL|SDAIA|leroy@|\[|Draft/i, p);
  }
  // The school data agreement, version 5 (Leroy, Dec 28 2026): the real text, so signing it is not interim.
  const dpa = await page("/legal/school-agreement");
  assert.match(dpa, /Version 2026-12-28-uk-5/);
  for (const w of ["1.1 This agreement applies when we handle personal data", "17.3 The law of England and Wales applies", "Schedule 3: Security",
    "The answer, the question, the reading passage, the marking points and the test&#39;s reading age. No name or ID"]) assert.ok(dpa.includes(w), w);
  assert.equal((dpa.match(/<table>/g) ?? []).length, 3, "the data, the apps and the companies");
  assert.doesNotMatch(dpa, /Saudi|leroy@|placeholder|All data stays in the United Kingdom/);
  assert.equal(isPlaceholderVersion(currentAgreementVersion()), false);
  assert.match(lg.currentVersions().terms, /uk/);
});

test("the UK privacy statement covers teachers without a school (version 2, Dec 28 2026)", async () => {
  _setInstallation(uk);
  const html = await page("/legal/privacy");
  assert.match(html, /Version 2026-12-29-uk-4/);
  for (const t of [/<strong>Accounts of teachers without a school: we are\.<\/strong>/, /<td>Run the account of a teacher without a school<\/td>/, /only if they ticked the box<\/td>/, /unsubscribe@mr-salih\.org/, /you can change your mind at any time/]) assert.match(html, t);
});

test("no UK page says a pupil can pick their school; the pupils' notices say how long IP addresses are kept, signed in or not", async () => {
  _setInstallation(uk);
  for (const p of ["/legal/privacy", "/legal/terms", ...PUPILS]) assert.doesNotMatch(await page(p), /pick your school|school you pick|Picking a school|pick one/, p);
  const n = pn.notice("ks3-5", uk);
  assert.match(n.version, /^2026-12-29-uk-7\b/);
  assert.match(n.sections.find((x) => x.heading === "What we hold about you").html.replace(/&#39;/g, "'"), /without signing in\.[\s\S]*If you haven't signed in, we keep your IP address for 30 days to keep our apps safe\.<\/p>\s*$/);
  // Approved by Leroy, Dec 29 2026: 30 days is only for people not signed in; sign-in records are kept 6 years.
  const text = (ks) => pn.notice(ks, uk).sections.map((x) => x.html).join("\n").replace(/&#39;/g, "'");
  assert.match(text("ks3-5"), /Security records, such as when you signed in and your IP address, with ID numbers but no names or work: 6 years\./);
  assert.match(pn.notice("ks2", uk).version, /^2026-12-29-uk-5\b/);
  assert.match(text("ks2"), /If you haven't signed in, we keep a note of the computer address for 30 days, to keep our apps safe\./);
  assert.match(text("ks2"), /We keep a note of when you signed in, and which computer address you used, for six years\. This helps us keep our apps safe\./);
});

test("the UK home page names each way to sign up only while it is on", async () => {
  _setInstallation(uk);
  const on = await page("/");
  assert.match(on, /We keep the data in the United Kingdom/);
  assert.match(on, /href="\/signup"/);
  assert.match(on, /Pupils 13 years old or over/);
  assert.match(on, /Parents and carers/);
  assert.match(on, /mailto:privacy@mr-salih\.org/);
  assert.doesNotMatch(on, /no public sign-up/);
  _setInstallation({ ...uk, selfSignup: false, parentHomeAccounts: false });
  const off = await page("/");
  assert.doesNotMatch(off, /href="\/signup"|Pupils 13|Parents and carers/);
  assert.match(off, /Schools:/);
  _setInstallation({ ...uk, school: false });
  assert.doesNotMatch(await page("/"), /Schools:/);
});

test("UK app boxes: Maths Ranger and Reading Ranger only", () => {
  assert.deepEqual(pn.appBoxes(uk).map((a) => a.code), ["maths-ranger", "reading-ranger"]);
  for (const ks of Object.keys(pn.KEY_STAGES)) {
    const n = pn.notice(ks, uk);
    for (const s of n.sections) assert.ok(s.icon, `${ks}: "${s.heading}" has a picture`);
    assert.doesNotMatch(pn.noticeHtml(n), /\{\{|\{icon=|<!--/);
  }
});

test("the Saudi site keeps its own text", async () => {
  _setInstallation(sa);
  // Changing these on purpose? Update the sums; a change for the UK must not touch them.
  const sums = { terms: "23d0032f49fa15a8", privacy: "e8c9ba19fb468198", "pupils-ks2": "c4af5acf4d22361e", "pupils-ks3-5": "b037ac5038c8cc34", "pupils-apps": "e5efacd53ed1d645", "school-agreement": "0b8cfb6654e13702" };
  for (const [f, sum] of Object.entries(sums)) assert.equal(createHash("sha256").update(lg.legalText(f, sa).raw).digest("hex").slice(0, 16), sum, f);
  assert.match(await page("/"), /We keep the data in Saudi Arabia[\s\S]*no public sign-up[\s\S]*leroy@mr-salih\.org/);
  assert.doesNotMatch(await page("/legal/terms"), /MR-SALIH LTD/);
});

test("a missing UK file stops UMS starting, even with the Saudi one there", () => {
  lg.checkLegalFiles(uk);
  lg.checkLegalFiles(sa);
  const tmp = mkdtempSync(join(tmpdir(), "ums-legal-"));
  try {
    for (const f of lg.LEGAL_FILES) {
      const dir = join(tmp, f);
      cpSync(new URL("../legal/", import.meta.url), dir, { recursive: true });
      rmSync(join(dir, "uk", `${f}.md`));
      const root = pathToFileURL(`${dir}/`);
      assert.throws(() => lg.checkLegalFiles(uk, root), new RegExp(`no legal/uk/${f}\\.md`));
      lg.checkLegalFiles(sa, root);
    }
  } finally {
    rmSync(tmp, { recursive: true });
  }
  // And server.js asks before it does anything else.
  const src = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  assert.ok(src.indexOf("\ncheckLegalFiles();") > 0 && src.indexOf("\ncheckLegalFiles();") < src.indexOf("express()"));
});

test("the UK pages say everything that goes to the AI for marking", () => {
  const read = (f) => readFileSync(new URL(`../legal/uk/${f}`, import.meta.url), "utf8");
  assert.ok(read("privacy.md").includes("We then send the answer, the question and what is needed to mark it, such as the reading passage, without a name or ID, through a company called OpenRouter."));
  assert.ok(read("pupils-ks3-5.md").includes("We send your answer, the question and what is needed to mark it, such as the reading passage. We don't send your name or ID."));
});

test("no UK page says it started before the UK server went live, 29 December 2026", async () => {
  // Leroy, Dec 29 2026. The version names stay: they name the words approved, not the day they start.
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../legal/uk/", import.meta.url);
  const dates = readdirSync(dir).map((f) => [f, readFileSync(new URL(f, dir), "utf8").match(/^effective: (.+)$/m)?.[1]]).filter(([, d]) => d);
  assert.equal(dates.length, 6);
  for (const [f, d] of dates) assert.ok(new Date(`${d} UTC`) >= new Date("2026-12-29"), `${f}: ${d}`);
  _setInstallation(uk);
  assert.match(await page("/legal/privacy"), /29 December 2026/);
});

test("an account a child under 13 made alone is suspended and can be opened again, with no offer to move the work", async () => {
  // Leroy, Dec 29 2026: signing up alone under 13 breaks the terms, so the account is suspended, and opened again if that was a mistake.
  _setInstallation(uk);
  const plain = async (p) => (await page(p)).replace(/&#39;/g, "'");
  const adult = "If we think that a child under 13 years old made an account on their own, we suspend it. If this is a mistake, they can ask us to open it again. If nobody asks within 90 days, we delete the account and their work.";
  assert.ok((await plain("/legal/terms")).includes(adult));
  assert.ok((await plain("/legal/privacy")).includes(adult));
  assert.ok((await plain("/legal/pupils/ks3-5")).includes("If we think you're under 13 years old and signed up on your own, we suspend your account. If this is a mistake, you can ask us to open it again. If nobody asks within 90 days, we delete the account and your work."));
  for (const p of ["/legal/terms", "/legal/privacy", ...PUPILS]) assert.doesNotMatch(await plain(p), /move (your|their) work/, p);
});

test("the UK pages give ages with \"years old\", not school years, and the Saudi labels stay", async () => {
  // Leroy, Dec 29 2026: "Years 3 to 6" can be read as an age.
  const plain = async (p) => (await page(p)).replace(/&#39;/g, "'").replace(/<[^>]+>/g, " ");
  _setInstallation(uk);
  for (const p of ["/", "/legal/pupils", "/legal/terms", "/legal/privacy", ...PUPILS]) {
    const text = await plain(p);
    assert.doesNotMatch(text, /Years? \d|Key Stage|aged \d/, p);
    assert.doesNotMatch(text.replaceAll("gives an age under 13", ""), /under 13(?! years old)|13 or over/, p);
  }
  assert.match(await plain("/legal/pupils"), /Pupils from 7 to 11 years old, and any child under 13 years old whose parent made their account\./);
  // True today: no app lets a teacher change a mark.
  assert.ok((await plain("/legal/pupils/ks3-5")).includes("Your teacher can see your answer and check the mark, but can't change it in the app yet."));
  _setInstallation(sa);
  assert.match(await plain("/legal/pupils"), /Key Stage 2[\s\S]*Years 3 to 6/);
});

test("the UK drafts show on a preview only, say they are drafts, and nobody can accept one", async () => {
  const names = ["school-agreement", "privacy", "pupils-ks3-5", "pupils-ks2"], env = process.env.NODE_ENV;
  _setInstallation(uk);
  const inForce = [lg.currentVersions(), currentAgreementVersion(), pn.pupilNoticeVersions()];
  try {
    for (const other of ["production", "test", undefined]) {
      if (other) process.env.NODE_ENV = other; else delete process.env.NODE_ENV;
      for (const p of ["", ...names.map((n) => `/${n}`)]) assert.equal((await fetch(`${base}/legal/drafts${p}`)).status, 404, `${other} ${p}`);
    }
    process.env.NODE_ENV = "preview";
    const list = await page("/legal/drafts");
    for (const n of names) {
      assert.ok(list.includes(`href="/legal/drafts/${n}"`), n);
      const html = await page(`/legal/drafts/${n}`);
      assert.match(html, /Preview draft, not in force/, n);
      assert.match(html, /Version preview-draft-2026-12-30/, n);
      assert.match(html, /email/, n);
      assert.doesNotMatch(html, /\{icon=|&lt;!--|name="agree"|uk-\d/, n);
    }
    assert.match(await page("/legal/drafts/school-agreement"), /<p>14\.7 A parent can confirm an address without making an account\./);
    assert.equal((await fetch(`${base}/legal/drafts/terms`)).status, 404);
    // The texts in force are the same on a preview, so a draft's version is never recorded.
    assert.deepEqual([lg.currentVersions(), currentAgreementVersion(), pn.pupilNoticeVersions()], inForce);
    assert.doesNotMatch(JSON.stringify(inForce), /draft/);
  } finally { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; }
});
