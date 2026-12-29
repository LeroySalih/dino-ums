// The pupil privacy notice (GDPR rules 1 and 20, Dec 20 2026): a KS2 and a
// KS3 to KS5 version with a box per app, a one-page sheet, shown at a pupil's
// first sign-in and again when it changes or a parent link starts.
// Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const pn = await import("../src/pupilnotice.js");
const { legalRoutes } = await import("../src/legal.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const { readInstallation, _setInstallation } = await import("../src/installation.js");
const { selfExport } = await import("../src/exports.js");

let base, server, n = 0;
const one = async (sql, args) => (await pool.query(sql, args)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(legalRoutes);
  app.use(pn.pupilNoticeRoutes);
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

const get = (path, cookie) => fetch(base + path, { headers: cookie ? { cookie } : {}, redirect: "manual" });

/** A school with one class; a pupil (and optionally a staff member) in it. */
async function school({ classYear = null } = {}) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Pn ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `Pn School ${n}`, `pn-${n}-${Date.now()}`]);
  const cls = await one(`insert into class (school_id, group_id, name, code, year_group) values ($1,$2,'Class','C1',$3) returning *`, [s.id, g, classYear]);
  return { g, s, cls };
}
async function person({ g, s, cls }, { role = "pupil", year = null } = {}) {
  const acc = await one(`insert into account (keycloak_sub, username) values ($1,$2) returning *`, [randomUUID(), `pn${++n}-${Date.now()}`]);
  const p = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Ari') returning id`, [acc.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status, started_at, year_group) values ($1,$2,$3,'active',now(),$4)`, [p, s.id, role, year]);
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [cls.id, p, role === "pupil" ? "pupil" : "teacher"]);
  return { acc, p };
}
async function cookieFor(accountId) {
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  return cookie;
}

test("both versions load, with a picture per section and a box per app, in simple words", () => {
  for (const ks of ["ks2", "ks3-5"]) {   // the third one's words are approved as they are: test/no-school.test.js
    const n = pn.notice(ks);
    assert.ok(n.title && n.version);
    assert.ok(n.sections.length >= 6);
    for (const s of n.sections) assert.ok(s.icon, `${ks}: "${s.heading}" has a picture`);
    assert.deepEqual(n.apps.map((a) => a.code), ["dino", "material-shop", "kerf-sabre", "db-sim", "maths-ranger", "reading-ranger"]);
    const html = pn.noticeHtml(n);
    assert.doesNotMatch(html, /\{\{|\{icon=|<!--|<script/);
    // Rule 20: activity logs, parents seeing progress, how to ask and complain.
    for (const must of [/sign in/i, /parent or carer/i, /Report a concern/, /delete/]) assert.match(html, must, `${ks} mentions ${must}`);
    // Rule 1: short sentences; no legal words.
    const words = html.replace(/<[^>]+>/g, " ").split(/(?<=[.!?])\s+/).map((x) => x.trim().split(/\s+/).length);
    assert.ok(Math.max(...words) <= (ks === "ks2" ? 22 : 35), `${ks}: longest sentence ${Math.max(...words)} words`);
    assert.doesNotMatch(html, /controller|processor|lawful basis|hereby|pursuant/i);
  }
  // KS2 sentences are shorter on average than KS3 to KS5.
  const avg = (ks) => { const t = pn.noticeHtml(pn.notice(ks)).replace(/<[^>]+>/g, " ").split(/[.!?]\s+/).map((x) => x.trim().split(/\s+/).length); return t.reduce((a, b) => a + b) / t.length; };
  assert.ok(avg("ks2") < avg("ks3-5"));
});

test("the installation fills in where the data is and who to complain to, and the pick-list part follows its switch", () => {
  const sa = readInstallation({ UMS_INSTALLATION: "sa" });
  const uk = { ...readInstallation({ UMS_INSTALLATION: "uk" }), selfSignup: true, schoolPickList: true };
  const k3sa = pn.notice("ks3-5", sa).source, k3uk = pn.notice("ks3-5", uk).source;
  assert.match(k3sa, /servers in Saudi Arabia/);
  assert.match(k3sa, /SDAIA/);
  assert.doesNotMatch(k3sa, /pick from a list/);
  assert.match(k3uk, /runs our server in the UK/);
  assert.match(k3uk, /Information Commissioner's Office/);
  assert.match(k3uk, /pick your school from a list/);
  assert.equal(pn.applyInstallation("a<!-- if selfSignup -->\nB\n<!-- end -->\nc", sa), "ac");
});

test("year 6 and below (or no year) get KS2; year 7 and above get KS3 to KS5", () => {
  assert.equal(pn.keyStageFor(null), "ks2");
  assert.equal(pn.keyStageFor(3), "ks2");
  assert.equal(pn.keyStageFor(6), "ks2");
  assert.equal(pn.keyStageFor(7), "ks3-5");
  assert.equal(pn.keyStageFor(13), "ks3-5");
});

test("the pages: chooser, both versions, the sheet and the Markdown; GET /v1/legal lists them", async () => {
  const choose = await get("/legal/pupils");
  assert.equal(choose.status, 200);
  const c = await choose.text();
  assert.match(c, /href="\/legal\/pupils\/ks2"/);
  assert.match(c, /href="\/legal\/pupils\/ks3-5"/);
  for (const ks of ["ks2", "ks3-5"]) {
    const page = await (await get(`/legal/pupils/${ks}`)).text();
    assert.match(page, /How we look after your data/);
    assert.match(page, /class="pn-icon"/);
    assert.match(page, /id="app-kerf-sabre"/);
    const sheet = await get(`/legal/pupils/${ks}/sheet`);
    assert.equal(sheet.status, 200);
    const s = await sheet.text();
    assert.match(s, /class="pn-sheet/);
    assert.match(s, /Read it online: .*\/legal\/pupils\//);
    const md = await (await get(`/legal/pupils/${ks}.md`)).text();
    assert.doesNotMatch(md, /\{\{region\}\}/);
  }
  const v = await (await get("/v1/legal")).json();
  assert.ok(v.terms && v.privacy);
  assert.equal(v.pupil_notice.ks2.version, pn.notice("ks2").version);
  assert.match(v.pupil_notice["ks3-5"].sheet_url, /\/legal\/pupils\/ks3-5\/sheet$/);
  // The home page and the footer link to it.
  assert.match(await (await get("/")).text(), /href="\/legal\/pupils"/);
});

test("a pupil sees the notice once; it shows again when a parent can start seeing their progress", async () => {
  const sc = await school({ classYear: 8 });
  const { acc, p } = await person(sc);
  let st = await pn.pupilNoticeStatus(pool, acc.id);
  assert.equal(st.applies, true);
  assert.equal(st.key_stage, "ks3-5"); // from the class's year group
  assert.equal(st.parent_can_see, false);
  assert.equal(st.needs_showing, true);
  assert.match(st.parent_text, /No parent or carer/);

  // Wrong version: refused.
  await assert.rejects(tx((db) => pn.markPupilNoticeSeen(db, acc.id, { ...st, version: "old" })), { code: "not_current_version" });
  st = await tx((db) => pn.markPupilNoticeSeen(db, acc.id, st, { via: "dino" }));
  assert.equal(st.needs_showing, false);
  // Seeing it twice keeps one row.
  await tx((db) => pn.markPupilNoticeSeen(db, acc.id, st));
  assert.equal((await one(`select count(*)::int c from pupil_notice_seen where account_id = $1`, [acc.id])).c, 1);
  assert.ok(await one(`select 1 from audit_log where action = 'pupil_notice.seen' and target_id = $1`, [acc.id]));

  // The school links a parent: the pupil is told at their next sign-in.
  const pacc = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `pn-parent${++n}-${Date.now()}@example.test`]);
  const parent = (await one(`insert into person (account_id, group_id, given_name) values ($1,$2,'Pat') returning id`, [pacc.id, sc.g])).id;
  const gs = await one(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status) values ($1,$2,'guardian','pending') returning id`, [parent, p]);
  assert.equal((await pn.pupilNoticeStatus(pool, acc.id)).needs_showing, false); // not confirmed yet
  await pool.query(`update guardianship set status = 'active' where id = $1`, [gs.id]);
  st = await pn.pupilNoticeStatus(pool, acc.id);
  assert.equal(st.parent_can_see, true);
  assert.equal(st.needs_showing, true);
  assert.match(st.parent_text, /can see your progress/);

  // The school switches parent access off (day 6 setting): parents can't see, and the pupil is told.
  await pool.query(`update school set parent_access = false where id = $1`, [sc.s.id]);
  assert.equal((await pn.pupilNoticeStatus(pool, acc.id)).parent_can_see, false);
  await pool.query(`update school set parent_access = true where id = $1`, [sc.s.id]);

  // The pupil's own data export lists what they were shown.
  const mine = await selfExport(pool, acc.id);
  assert.equal(mine.pupil_notices_seen.length, 1);
});

test("a pupil's own year group wins over the class's; staff get no notice", async () => {
  const sc = await school({ classYear: 9 });
  const { acc } = await person(sc, { year: 5 });
  assert.equal((await pn.pupilNoticeStatus(pool, acc.id)).key_stage, "ks2");
  const t = await person(sc, { role: "teacher" });
  assert.deepEqual(await pn.pupilNoticeStatus(pool, t.acc.id), { applies: false });
  await assert.rejects(tx((db) => pn.markPupilNoticeSeen(db, t.acc.id, {})), { code: "not_a_pupil" });
});

test("pupils outside a school: 13+ who signed up alone get KS3 to KS5; a parent's home child gets KS2", async () => {
  const self = await one(`insert into account (keycloak_sub, username, self_signed_up_at) values ($1,$2,now()) returning id`, [randomUUID(), `pn-self${++n}-${Date.now()}`]);
  let st = await pn.pupilNoticeStatus(pool, self.id);
  assert.equal(st.applies, true);
  assert.equal(st.key_stage, "ks3-5");
  assert.equal(st.parent_can_see, false);
  const parent = await one(`insert into account (keycloak_sub, email) values ($1,$2) returning id`, [randomUUID(), `pn-hp${++n}-${Date.now()}@example.test`]);
  const child = await one(`insert into account (keycloak_sub, username, home_parent_account_id) values ($1,$2,$3) returning id`, [randomUUID(), `pn-hc${++n}-${Date.now()}`, parent.id]);
  st = await pn.pupilNoticeStatus(pool, child.id);
  assert.equal(st.key_stage, "ks2");
  assert.equal(st.parent_can_see, true);
  assert.equal((await pn.pupilNoticeStatus(pool, parent.id)).applies, false);
  // Home accounts and self sign-up are explained only where they are switched on.
  const uk = { ...readInstallation({ UMS_INSTALLATION: "uk" }), selfSignup: true, parentHomeAccounts: true }, sa = readInstallation({ UMS_INSTALLATION: "sa" });
  assert.match(pn.notice("ks2", uk).source, /Did a grown-up at home make your account/);
  assert.doesNotMatch(pn.notice("ks2", sa).source, /made your account at home, they decide/);
  assert.match(pn.notice("ks3-5", uk).source, /## Making your own account at home/);
  assert.doesNotMatch(pn.notice("ks3-5", sa).source, /signed up on your own/);
});

test("UMS's own first sign-in screen: /account shows the notice first, then goes back to the app", async () => {
  const sc = await school({ classYear: 4 });
  const { acc } = await person(sc);
  const cookie = await cookieFor(acc.id);
  const first = await get("/account", cookie);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get("location"), "/account/pupil-notice");

  const appUrl = "https://kerf.mr-salih.org/after";
  const page = await get(`/account/pupil-notice?app=kerf-sabre&return_to=${encodeURIComponent(appUrl)}`, cookie);
  const html = await page.text();
  assert.match(html, /Before you start/);
  assert.match(html, /No parent or carer can see your work yet/); // KS2 wording
  const field = (name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)[1].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  const form = new URLSearchParams({ csrf: field("csrf"), key_stage: field("key_stage"), version: field("version"), parent_can_see: field("parent_can_see"),
    app: "kerf-sabre", return_to: appUrl });
  const done = await fetch(`${base}/account/pupil-notice`, { method: "post", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), appUrl);
  assert.equal((await pn.pupilNoticeStatus(pool, acc.id)).needs_showing, false);
  assert.equal((await one(`select via from pupil_notice_seen where account_id = $1`, [acc.id])).via, "kerf-sabre");

  // Then /account opens normally, with a link back to the notice.
  const acct = await get("/account", cookie);
  assert.equal(acct.status, 200);
  assert.match(await acct.text(), /href="\/account\/pupil-notice"/);

  // A return_to the app doesn't own goes to /account instead.
  const evil = new URLSearchParams({ ...Object.fromEntries(form), return_to: "https://evil.example/" });
  const r = await fetch(`${base}/account/pupil-notice`, { method: "post", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: evil, redirect: "manual" });
  assert.equal(r.headers.get("location"), "/account");
});

test("the UK installation shows UK hosting on the pupil's screen", async () => {
  const was = _setInstallation({ UMS_INSTALLATION: "uk" });
  try {
    const html = await (await get("/legal/pupils/ks2")).text();
    assert.match(html, /data kept in the United Kingdom/);
    assert.match(html, /Information Commissioner&#39;s Office/);
  } finally {
    _setInstallation(was);
  }
});

test("straight after signing in to an app: show_url needs no sign-in, works for that pupil only, and goes back to the app", async () => {
  const S = await school({ classYear: 5 });
  const pupil = await person(S), teacher = await person(S, { role: "teacher" });
  const code = `pn-app-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, return_urls) values ($1,'Pn App',$1,true,'{https://pn.test/}')`, [code]);
  const visit = (url, form) => fetch(base + new URL(url).pathname + new URL(url).search, form
    ? { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) } : { redirect: "manual" });

  assert.equal((await pn.noticeForApp(pool, teacher.acc.id, code)).show_url, undefined, "not a pupil");
  const st = await pn.noticeForApp(pool, pupil.acc.id, code);
  assert.equal(st.needs_showing, true);
  const url = `${st.show_url}?return_to=${encodeURIComponent("https://pn.test/tests/4")}`;
  const r = await visit(url);
  assert.equal(r.status, 200, "no sign-in asked for");
  assert.match(r.headers.get("cache-control"), /no-store/);
  const html = await r.text();
  assert.ok(html.includes(st.parent_text), "says whether a parent can see their progress");
  assert.ok(!html.includes("Ari"), "no name");

  const read = { key_stage: st.key_stage, version: st.version, parent_can_see: "no", return_to: "https://pn.test/tests/4" };
  assert.match((await visit(st.show_url, { ...read, version: "old" })).headers.get("location"), /\/pupil-notice\//, "an old version is shown again");
  assert.equal((await visit(st.show_url, { ...read, return_to: "https://evil.test/" })).headers.get("location"), "https://pn.test/", "only the app's own addresses");
  const seen = await one(`select via from pupil_notice_seen where account_id = $1`, [pupil.acc.id]);
  assert.equal(seen.via, code);
  const after = await pn.noticeForApp(pool, pupil.acc.id, code);
  assert.equal(after.needs_showing, false);
  assert.equal(after.show_url, undefined, "nothing to send the pupil to any more");
  assert.equal((await visit(url)).headers.get("location"), "https://pn.test/tests/4", "already read: straight back");

  // A parent who can now see their progress: shown again, and says so.
  const parent = await person(S, { role: "teacher" });
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, can_view_progress) values ($1,$2,'mother','active',true)`, [parent.p, pupil.p]);
  const again = await pn.noticeForApp(pool, pupil.acc.id, code);
  assert.match(await (await visit(again.show_url)).text(), /Your parent or carer can see how you are getting on/);

  assert.equal((await visit(`${st.show_url}x`)).status, 410, "a changed token");
  assert.equal((await visit(`${base}/pupil-notice/nonsense`)).status, 410);
});
