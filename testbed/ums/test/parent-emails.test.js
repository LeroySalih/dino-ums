// Emails to parents about a change (design rule 25; Leroy, Dec 28 2026;
// src/parentemails.js, src/siteadmin.js). Made-up people only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const pe = await import("../src/parentemails.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { currentVersions, recordAcceptance } = await import("../src/legal.js");
const { createWebSession } = await import("../src/websession.js");
const { _setSender } = await import("../src/mailer.js");

const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
const BODY = "We are changing who looks after our servers.\n\nNothing changes for your child.";
let base, server, n = 0, mails = [], refuse = () => false;

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(siteAdmin);
  app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  mails = []; refuse = () => false;
  _setSender(async (m) => { if (refuse(m)) throw Object.assign(new Error(`no such mailbox ${m.to}`), { responseCode: 550 }); mails.push(m); return true; });
  await pool.query(`delete from parent_change_email`);
  await pool.query(`update account set status = 'suspended'`); // only this test's people count
});
after(async () => { _setSender(null); server?.close(); await pool.end(); });

async function account({ parent = false, alone = false, agreed = true, admin = false, email = `p${++n}_${Date.now() % 1e6}@example.test` } = {}) {
  const a = await one(`insert into account (keycloak_sub, email, username, parent_signed_up_at, self_signed_up_at, is_platform_admin) values ($1,$2,$3,$4,$5,$6) returning *`,
    [randomUUID(), email, email ? null : `kid${++n}_${Date.now() % 1e6}`, parent ? new Date() : null, alone ? new Date() : null, admin]);
  if (agreed) await tx((db) => recordAcceptance(db, { accountId: a.id, versions: currentVersions(), context: "test" }));
  return a;
}
async function browser(accountId) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId });
  const go = async (path, init = {}) => {
    const r = await fetch(base + path, { redirect: "manual", ...init, headers: { cookie, ...init.headers } });
    return { status: r.status, to: r.headers.get("location"), html: (await r.text()).replaceAll("&#39;", "'") };
  };
  return { get: (p) => go(p), post: (p, form = {}) => go(p, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...form }) }) };
}
const form = (over = {}) => ({ id: randomUUID(), kind: "small", subject: "A change to our servers", body: BODY, starts_on: "", ...over });
const queue = (over) => tx((db) => pe.queueChangeEmail(db, pe.checkChangeEmail(form(over))));
const emailCount = async () => (await one(`select count(*)::int as n from parent_change_email`)).n;

test("a site admin checks the email, then sends it once to every parent", async () => {
  const [a, b] = [await account({ parent: true }), await account({ parent: true })];
  const admin = await account({ admin: true, agreed: false });
  const w = await browser(admin.id);
  const page = await w.get("/admin/parent-emails");
  assert.equal(page.status, 200);
  assert.match(page.html, /agreed to our terms: 2 parents now/);
  assert.match(page.html, /aria-current="page"[^>]*>(?:(?!<\/a>).)*Emails to parents/s);

  const f = form({ kind: "important", starts_on: inDays(31) });
  const check = await w.post("/admin/parent-emails", f);
  assert.match(check.html, /Send this to 2 parents\?/);
  assert.match(check.html, /Nothing changes for your child\./);
  assert.match(check.html, /This change starts on \d+ \w+ \d{4}\./);
  assert.equal(await emailCount(), 0, "nothing yet");

  assert.equal((await w.post("/admin/parent-emails", { ...f, confirm: "yes" })).to, "/admin/parent-emails?done=sent");
  await pe.sendSoon();
  assert.deepEqual(mails.map((m) => m.to).sort(), [a.email, b.email].sort());
  assert.equal(mails[0].subject, "A change to our servers");
  assert.equal(mails[0].text, pe.changeEmailText({ ...f, important: true }), "what was checked is what was sent");
  assert.match(mails[0].text, /If you don't agree, you can end your permission/);
  assert.match(mails[0].text, /It is a service email about your account\./);

  const again = await w.post("/admin/parent-emails", { ...f, confirm: "yes" });
  assert.equal(again.status, 409);
  assert.match(again.html, /already sent/);
  await pe.sendSoon();
  assert.equal(mails.length, 2, "pressing Send twice sends once");

  assert.match((await w.get("/admin/parent-emails")).html, /<td>Important<\/td><td>\d{4}-\d{2}-\d{2}<\/td><td>2<\/td><td>0<\/td><td>0<\/td>/);
  const log = await one(`select actor_account_id, target_id, after, outcome from audit_log where action = 'admin.parent_email.send' and outcome = 'ok' order by id desc limit 1`);
  assert.deepEqual(log, { actor_account_id: admin.id, target_id: f.id, outcome: "ok", after: { important: true, starts_on: f.starts_on, parents: 2 } });
});

test("an important change starts at least 30 days after the email", async () => {
  await account({ parent: true });
  const w = await browser((await account({ admin: true })).id);
  for (const starts_on of ["", inDays(29), inDays(-1), "2027-02-31"]) {
    const r = await w.post("/admin/parent-emails", form({ kind: "important", starts_on, confirm: "yes" }));
    assert.equal(r.status, 400, starts_on);
    assert.match(r.html, /role="alert"/);
    assert.match(r.html, /Nothing changes for your child\./, "what was typed is kept");
  }
  assert.equal(await emailCount(), 0);
  assert.equal(pe.checkChangeEmail(form({ kind: "important", starts_on: inDays(30) })).starts_on, inDays(30), "day 30 is allowed");
  assert.equal(pe.checkChangeEmail(form({ starts_on: inDays(1) })).important, false, "a small change can start sooner");
  await assert.rejects(pool.query(`insert into parent_change_email (id, important, subject, body, starts_on) values ($1, true, 's', 'b', $2)`, [randomUUID(), inDays(29)]), /check constraint/);
});

test("the form refuses what is missing", () => {
  for (const bad of [{ kind: "" }, { subject: " " }, { subject: "x".repeat(121) }, { body: "short" }, { body: "x".repeat(5001) }, { id: "1" }]) {
    assert.throws(() => pe.checkChangeEmail(form(bad)), { status: 400 }, JSON.stringify(bad));
  }
  assert.equal(pe.checkChangeEmail(form({ subject: "One\r\nBcc: x" })).subject, "One Bcc: x", "no line breaks in a subject");
});

test("only parents with an open account who agreed are emailed, never a pupil or staff", async () => {
  const home = await account({ parent: true });
  const ofSchool = await account();
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school','Made-up group','GB') returning id`)).id;
  const adult = (await one(`insert into person (group_id, account_id, given_name, family_name) values ($1,$2,'Pat','Lee') returning id`, [g, ofSchool.id])).id;
  const pupil = (await one(`insert into person (group_id, account_id, given_name, family_name) values ($1,$2,'Kid','Lee') returning id`, [g, (await account({ email: null })).id])).id;
  await pool.query(`insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at) values ($1,$2,'mother','active',now())`, [adult, pupil]);
  await account({ alone: true });
  await account();                                   // staff
  await account({ parent: true, agreed: false });
  await account({ parent: true, email: null });
  const closed = await account({ parent: true });
  await pool.query(`update account set status = 'suspended' where id = $1`, [closed.id]);

  assert.equal((await queue()).parents, 2);
  await pe.sendWaiting();
  assert.deepEqual(mails.map((m) => m.to).sort(), [home.email, ofSchool.email].sort());
});

test("a refused email is tried again later, then counts as failed; the rest still go", async () => {
  const [bad, good] = [await account({ parent: true }), await account({ parent: true })];
  refuse = (m) => m.to === bad.email;
  await queue();
  const said = [], err = console.error;
  console.error = (...a) => said.push(a.join(" "));
  try {
    assert.deepEqual(await pe.sendWaiting(), { sent: 1, failed: 1 });
    assert.deepEqual(await pe.sendWaiting(), { sent: 0, failed: 0 }, "not again straight away");
    assert.deepEqual(mails.map((m) => m.to), [good.email]);
    assert.equal((await pe.changeEmails(pool))[0].waiting, 1);
    for (let i = 1; i < pe.MAX_TRIES; i++) await pe.sendWaiting({ now: new Date(Date.now() + i * (pe.RETRY_MINUTES + 1) * 60_000) });
    assert.deepEqual(await pe.sendWaiting({ now: new Date(Date.now() + DAY) }), { sent: 0, failed: 0 }, "given up");
  } finally { console.error = err; }
  const [e] = await pe.changeEmails(pool);
  assert.deepEqual([e.sent, e.waiting, e.failed], [1, 0, 1]);
  assert.ok(said.length === pe.MAX_TRIES && !said.join().includes("@"), "no address in the logs");
});

test("two senders at once never send the same email twice, and a closed account gets none", async () => {
  for (let i = 0; i < 6; i++) await account({ parent: true });
  const gone = await account({ parent: true });
  await queue();
  await pool.query(`update account set status = 'suspended' where id = $1`, [gone.id]);
  await Promise.all([pe.sendWaiting(), pe.sendWaiting(), pe.sendWaiting()]);
  assert.equal(mails.length, 6);
  assert.equal(new Set(mails.map((m) => m.to)).size, 6);
});

test("nothing is recorded without a mail server or without parents, and only site admins see the page", async () => {
  await assert.rejects(queue(), { code: "no_parents" });
  const p = await account({ parent: true });
  _setSender(null);
  await assert.rejects(queue(), { code: "no_mail" });
  assert.equal(await emailCount(), 0);
  assert.ok((await (await browser(p.id)).get("/admin/parent-emails")).status >= 400);
});

test("deleting an account deletes its rows", async () => {
  await account({ parent: true });
  await queue();
  const p = await account({ parent: true, agreed: false }); // proof of agreeing is kept, so this one has none
  await pool.query(`insert into parent_change_email_to (email_id, account_id) select id, $1 from parent_change_email`, [p.id]);
  await pool.query(`delete from account where id = $1`, [p.id]);
  assert.equal((await one(`select count(*)::int as n from parent_change_email_to`)).n, 1);
});
