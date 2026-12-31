// Parents' email addresses, typed by the school class by class (Leroy, Dec 30 2026;
// src/parentcontacts.js, src/parentcontactpages.js, migration 066).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, asViewer } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { createWebSession } = await import("../src/websession.js");
const { newKey, _setFieldKeys } = await import("../src/fieldcrypt.js");

const { resealContacts } = await import("../src/parentcontacts.js");
const { schoolExport } = await import("../src/exports.js");
const { capsFor } = await import("../src/caps.js");
const { currentVersions } = await import("../src/legal.js");
const { removeParentLink, tellSchoolsOfLinks } = await import("../src/parents.js");
const { _setSender } = await import("../src/mailer.js");
const pv = await import("../src/parentverify.js");
const { tx } = await import("../src/db.js");
const { planJobs } = await import("../src/retentionjobs.js");

const kcUsers = [];
const kc = { findUserByUsername: async () => null, createUser: async (u) => { kcUsers.push(u); return randomUUID(); }, deleteUser: async () => {} };
let base, server, n = 0;
const KEY = newKey("t1");
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];
before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  // The pages with a pretend Keycloak, before UMS's own.
  app.use(express.urlencoded({ extended: false }), pv.parentVerifyPages({ kc }));
  app.use(web);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setFieldKeys(null); server?.close(); await pool.end(); });
beforeEach(async () => { pv.asking.on = true; kcUsers.length = 0; _setFieldKeys(KEY); await pool.query(`delete from parent_contact`); await pool.query(`delete from parent_email_stop`); });

/** A school with a class DT (teacher Tom, pupils Sara and Omar) and a class MA (teacher Mia, pupil Sara). */
async function school({ groupId = null, parentAccess = true, agreement = true } = {}) {
  const g = groupId ?? (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'GB') returning id`, [`PC group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification, rollout, parent_access) values ($1,$2,$3,'GB','verified','school_wide',$4) returning *`,
    [g, `PC School ${++n}`, `pc-${n}-${Date.now()}`, parentAccess]);
  if (agreement) await pool.query(`insert into school_agreement (group_id, version, method, signer_name, signer_role) values ($1,'t','recorded','X','Head')`, [g]);
  const mk = async (role, given, family = "Example") => {
    const account = await one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'P') returning *`, [randomUUID(), `pc${++n}-${Date.now()}@example.test`]);
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4) returning id`, [account.id, g, given, family])).id;
    if (role) await pool.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,$3,'active',now())`, [id, s.id, role]);
    return { account, id };
  };
  const cls = async (code, teacher, pupils) => {
    const c = await one(`insert into class (school_id, group_id, name, code, join_code) values ($1,$2,$3,$4,$5) returning *`, [s.id, g, `Class ${code}`, code, randomUUID().slice(0, 8).toUpperCase()]);
    for (const [p, role] of [[teacher, "teacher"], ...pupils.map((x) => [x, "pupil"])]) await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [c.id, p.id, role]);
    return c;
  };
  const admin = await mk("school_admin", "Ada"), tom = await mk("teacher", "Tom"), mia = await mk("teacher", "Mia");
  const sara = await mk("pupil", "Sara", "Ahmed"), omar = await mk("pupil", "Omar", "Bell");
  return { g, school: s, mk, cls, admin, tom, mia, sara, omar, dt: await cls("DT", tom, [sara, omar]), ma: await cls("MA", mia, [sara]) };
}
async function session(who) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: who.account.id });
  return { cookie, csrf };
}
const HOME = "/account/parent-emails";
const get = (path, who) => fetch(base + path, { redirect: "manual", headers: { cookie: who.cookie } });
const html = async (c, who) => (await get(`${HOME}/${c.id}`, who)).text();
/** boxes: { "<pupil>:mother": [typed, was] } */
const save = (c, who, boxes) => fetch(`${base}${HOME}/${c.id}`, { method: "post", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([["csrf", who.csrf], ...Object.entries(boxes).flatMap(([k, [v, was = ""]]) => [[k, v], [`was:${k}`, was]])]) });
const stored = async (pupil) => Object.fromEntries((await pool.query(`select * from parent_contact where pupil_person_id = $1`, [pupil.id])).rows.map((r) => [r.box, r]));
const box = (page, id) => new RegExp(`<input[^>]*name="${id}"[^>]*>`).exec(page)?.[0] ?? "";
const M = (p) => `${p.id}:mother`, F = (p) => `${p.id}:father`;


const post = (path, who, fields) => fetch(base + path, { method: "post", redirect: "manual", headers: { ...(who && { cookie: who.cookie }), "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams([...(who ? [["csrf", who.csrf]] : []), ...fields]) });
const pick = (p, b, email) => ["send", `${p.id}:${b}:${email}`];
let mails = [];
const deliver = async (sendMail = async (m) => { mails.push(m); return true; }) => { mails = []; return pv.sendVerifyEmails({ sendMail, publicUrl: "https://ums.example.test" }); };
const link = (m, what) => new RegExp(`https://ums\\.example\\.test(/parent-email/[\\w-]+/${what})`).exec(m.text)[1];
const open = async (path) => { const r = await fetch(base + path); return { status: r.status, text: await r.text(), headers: r.headers }; };
const press = async (path, fields = []) => { const r = await post(path, null, fields); return { status: r.status, text: await r.text() }; };
const right = (t) => [["typed", pv.codeFor(t.sara.id)]];
/** Sara's mum has been typed and asked. */
async function asked(email = "mum@home.test") {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: [email] });
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", email)])).status, 303);
  assert.deepEqual(await deliver(), { sent: 1, failed: 0, dropped: 0 });
  return { t, tom, mail: mails[0], page: () => html(t.dt, tom), again: () => post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", email)]) };
}

test("a teacher sends to the whole class: saved first, checked once more, then one email to each parent", async () => {
  const t = await school(), tom = await session(t.tom);
  const r = await post(`${HOME}/${t.dt.id}`, tom, [[M(t.sara), "mum@home.test"], [`was:${M(t.sara)}`, ""], [F(t.sara), "dad@home.test"], [`was:${F(t.sara)}`, ""], [M(t.omar), "omars@gmial.com"], [`was:${M(t.omar)}`, ""], ["then", "all"]]);
  assert.equal(r.headers.get("location"), `${HOME}/${t.dt.id}/send`);
  const check = await (await get(`${HOME}/${t.dt.id}/send`, tom)).text();
  assert.equal(check.match(/name="send"/g).length, 3);
  assert.equal(check.match(/ checked>/g).length, 2, "a likely typing mistake is not ticked");
  assert.match(check, /Did you mean gmail\.com\?/);
  await deliver();
  assert.equal(mails.length, 0, "looking at the list sends nothing");

  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", "mum@home.test"), pick(t.sara, "father", "dad@home.test")])).headers.get("location"), `${HOME}/${t.dt.id}?done=sent&n=0&left=2&unticked=1`);
  assert.match(await html(t.dt, tom), /Sending the email/);
  await deliver();
  assert.deepEqual(mails.map((m) => m.to).sort(), ["dad@home.test", "mum@home.test"], "two parents, two emails; not the one left unticked");
  const [a, b] = mails;
  assert.notEqual(link(a, "verified"), link(b, "verified"));
  assert.ok(!a.text.includes(b.to) && !b.text.includes(a.to));
  assert.match(await html(t.dt, tom), /Email sent \d\d-\d\d-\d{4}/);
  const log = await one(`select * from audit_log where action = 'parent_email.ask' and target_id = $1`, [t.dt.id]);
  assert.deepEqual(log.after.boxes, [{ pupil: t.sara.id, box: "mother" }, { pupil: t.sara.id, box: "father" }]);
  await deliver();
  assert.equal(mails.length, 0, "sent once");
});

test("the email names the child by first name and the school, in the text only, with three links", async () => {
  const { t, mail } = await asked();
  assert.deepEqual(Object.keys(mail).sort(), ["html", "subject", "text", "to"]);
  assert.doesNotMatch(mail.subject, /Sara/);
  assert.match(mail.subject, new RegExp(t.school.name));
  for (const part of [mail.text, mail.html]) {
    assert.match(part, /Sara/);
    assert.doesNotMatch(part, /Ahmed|Sara A|Class DT|\bDT\b/, "no family name, initial or class");
    for (const words of ["Verified", "Report an issue", "Unsubscribe from updates"]) assert.ok(part.includes(words));
  }
  assert.equal(new Set(["verified", "report", "unsubscribe"].map((w) => link(mail, w))).size, 3);
  const row = await one(`select * from parent_contact_mail order by queued_at desc limit 1`);
  assert.ok(!JSON.stringify(row).includes(link(mail, "report").split("/")[2]), "only a hash of the link is kept");
  const odd = pv.verifyEmail({ child: "<b>Al</b>", school: "A & B", token: "x" });
  assert.match(odd.html, /&lt;b&gt;Al/);
  assert.doesNotMatch(odd.html, /<b>/);
});

test("opening the links does nothing; the button verifies", async () => {
  const { t, mail, page } = await asked();
  for (const w of ["verified", "report", "unsubscribe"]) {
    const r = await open(link(mail, w));
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control"), /no-store/);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.doesNotMatch(r.text, /Ahmed|mum@home/);
  }
  assert.equal((await stored(t.sara)).mother.verified_at, null);
  assert.equal((await one(`select count(*)::int n from parent_email_stop`)).n, 0);
  assert.match(await page(), />Not verified</);

  const before = (await open(link(mail, "verified"))).text;
  assert.match(before, /<strong>Sara<\/strong>/);
  assert.doesNotMatch(before, /class DT/, "the class only after the right answer");
  const r = await press(link(mail, "verified"), right(t));
  assert.match(r.text, /that&#39;s confirmed[\s\S]*class DT/);
  assert.ok((await stored(t.sara)).mother.verified_at);
  assert.match(await page(), />Verified</);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 200, "pressing twice is fine");
  const log = (await pool.query(`select * from audit_log where action = 'parent_email.verify' and target_id = $1`, [t.sara.id])).rows;
  assert.equal(log.length, 1);
  assert.doesNotMatch(JSON.stringify(log), /home\.test|Sara/);
  assert.equal((await one(`select count(*)::int n from guardianship where pupil_person_id = $1`, [t.sara.id])).n, 0, "it gives no access to the child's progress by itself");
});

test("a report stops every email to that address, takes back the verified mark, and tells the school; typing it again doesn't undo it", async () => {
  const { t, tom, mail, page, again } = await asked();
  await press(link(mail, "verified"), right(t));
  assert.equal((await press(link(mail, "report"))).status, 400, "say what is wrong");
  assert.match((await press(link(mail, "report"), [["reason", "wrong_person"]])).text, /Thank you for telling us/);
  assert.equal((await stored(t.sara)).mother, undefined, "the address is deleted");
  assert.match(await page(), /Wrong address reported/);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 410);

  let told = [];
  const tell = () => pv.tellSchoolsOfReports({ sendMail: async (m) => { told.push(m); return true; }, publicUrl: "https://ums.example.test" });
  await tell();
  assert.deepEqual(told.map((m) => m.to).sort(), [t.admin.account.email, t.tom.account.email].sort(), "the admins and the teacher who sent it, one email each");
  assert.doesNotMatch(JSON.stringify(told.map((m) => m.subject + m.text)), /Sara|home\.test/);
  told = []; await tell();
  assert.equal(told.length, 0, "told once");

  await save(t.dt, tom, { [F(t.sara)]: ["mum@home.test"] });
  assert.match(await page(), />Reported</);
  assert.equal((await again()).status, 409);
  assert.match(await (await get(`${HOME}/${t.dt.id}/send`, tom)).text(), /Not sent to[\s\S]*reported a problem/);
  // Only about this child: the same person may be Omar's parent.
  await save(t.dt, tom, { [M(t.omar)]: ["mum@home.test"] });
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.omar, "mother", "mum@home.test")])).status, 303);
});

test("a report pressed by mistake can be taken back from the same link", async () => {
  const { t, mail, page } = await asked();
  await press(link(mail, "report"), [["reason", "other"]]);
  assert.match((await press(link(mail, "report"), [["undo", "1"]])).text, /What is wrong\?/);
  assert.doesNotMatch(await page(), />Reported</);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 200);
});

test("unsubscribing works with or without verifying, shows in the table, and can be undone", async () => {
  const { t, mail, page, again } = await asked();
  assert.match((await press(link(mail, "unsubscribe"))).text, /You are unsubscribed/);
  assert.match(await page(), />Unsubscribed<[\s\S]*Not verified/);
  assert.equal((await again()).status, 409, "not asked again");
  assert.match((await press(link(mail, "verified"), right(t))).text, /you asked not to get updates/);
  assert.match(await page(), />Verified<[\s\S]*Doesn&#39;t want updates/);
  const [x] = (await schoolExport(pool, t.g)).parent_emails;
  assert.deepEqual([x.unsubscribed, x.reported], [true, false]);
  await press(link(mail, "unsubscribe"), [["undo", "1"]]);
  assert.doesNotMatch(await page(), /want updates/);
  assert.ok((await stored(t.sara)).mother.verified_at);
});

test("a link dies with its address, after its days, and when parent access goes off; report and unsubscribe outlive the days", async () => {
  let { t, tom, mail } = await asked();
  await pool.query(`update parent_contact_mail set tried_at = now() - interval '${pv.LINK_DAYS + 1} days'`);
  const old = await open(link(mail, "verified"));
  assert.equal(old.status, 410);
  assert.doesNotMatch(old.text, /Sara|PC School/, "a dead link names nobody");
  assert.equal((await press(link(mail, "verified"), right(t))).status, 410);
  assert.equal((await open(link(mail, "report"))).status, 200);
  assert.equal((await press(link(mail, "unsubscribe"))).status, 200);

  ({ t, tom, mail } = await asked());
  await pool.query(`update school set parent_access = false where id = $1`, [t.school.id]);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 410);
  await pool.query(`update school set parent_access = true where id = $1`, [t.school.id]);
  await save(t.dt, tom, { [M(t.sara)]: ["new@home.test", "mum@home.test"] });
  for (const w of ["verified", "report", "unsubscribe"]) assert.equal((await press(link(mail, w), [["reason", "other"]])).status, 410);
  assert.equal((await stored(t.sara)).mother.verified_at, null);
  assert.equal((await open("/parent-email/nonsense/verified")).status, 410);
  assert.equal((await open(link(mail, "verified").replace("verified", "else"))).status, 404);
});

test("moved to the other box, the same address keeps its link", async () => {
  const { t, tom, mail } = await asked();
  await save(t.dt, tom, { [M(t.sara)]: ["", "mum@home.test"], [F(t.sara)]: ["mum@home.test", ""] });
  assert.equal((await press(link(mail, "verified"), right(t))).status, 200);
  assert.ok((await stored(t.sara)).father.verified_at);
});

const earlier = (what) => pool.query(`update parent_contact_mail set sent_at = sent_at - $1::interval, queued_at = queued_at - $1::interval`, [what]);

test("sent again: a row's button at any time, the class button when the teacher includes them, and every link works", async () => {
  const { t, tom, mail, page, again } = await asked();
  const send = `${HOME}/${t.dt.id}/send`, look = async (q = "") => (await get(send + q, tom)).text();
  assert.equal((await again()).status, 409, "a double press is one email");
  assert.match(await look(`?pupil=${t.sara.id}`), /less than a minute ago/);

  await earlier("5 minutes");
  const row = await look(`?pupil=${t.sara.id}`);
  assert.match(row, /name="send" value="[^"]*mum@home\.test" checked/);
  assert.match(row, /Email sent \d\d-\d\d-\d{4} at \d\d:\d\d/);
  await save(t.dt, tom, { [M(t.omar)]: ["omars@home.test"] });
  const cls = await look();
  assert.equal(cls.match(/name="send"/g).length, 1, "the class button leaves out who got one today");
  assert.match(cls, /1 address got an email in the last 24 hours[\s\S]*href="[^"]*\/send\?again=1"/);
  const both = await look("?again=1");
  assert.equal(both.match(/name="send"/g).length, 2);
  assert.doesNotMatch(both, /isn't in this list/);
  assert.match(both, /action="[^"]*\/send\?again=1"/);
  assert.match((await post(send, tom, [pick(t.omar, "mother", "omars@home.test")])).headers.get("location"), /[?&]recent=1/);
  await deliver();

  // A wrong answer at the first link counts for the second too, and the first link still works.
  assert.equal((await press(link(mail, "verified"), [["typed", "wrong"]])).status, 400);
  assert.equal((await again()).status, 303);
  await deliver();
  const second = mails[0];
  assert.match(await page(), /2 emails sent, the last on /);
  for (let i = 2; i < pv.ADDRESS_TRIES; i++) assert.equal((await press(link(second, "verified"), [["typed", "wrong"]])).status, 400);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 200, "the older email");
  assert.match((await open(link(second, "verified"))).text, /that&#39;s confirmed|that's confirmed/);
  await earlier("5 minutes");
  assert.equal((await again()).status, 409, "verified: nothing more");
});

test("no email: a pupil with no first name, an address changed since the check, or too many in a day", async () => {
  const { t, tom, page, again } = await asked();
  for (let i = 2; i <= pv.DAY_LIMIT; i++) {
    await earlier("5 minutes");
    assert.equal((await again()).status, 303);
    await deliver();
    assert.equal(mails.length, 1);
  }
  await earlier("5 minutes");
  assert.equal((await again()).status, 409, "enough for one day");
  const why = async () => (await get(`${HOME}/${t.dt.id}/send?pupil=${t.sara.id}`, tom)).text();
  assert.match(await why(), /got 3 emails in the last 24 hours[^<]*send again tomorrow/);
  assert.match(await page(), />Not verified</);
  await earlier("1 day");
  assert.equal((await again()).status, 303, "and again the next day");
  await deliver();
  // Ten in all, however far apart. Then staff check it and type it again.
  for (let i = pv.DAY_LIMIT + 2; i <= pv.MAX_EMAILS; i++) { await earlier("1 day"); assert.equal((await again()).status, 303); await deliver(); }
  await earlier("2 days");
  assert.equal((await again()).status, 409, "ten in all");
  assert.match(await why(), /got 10 emails and nobody confirmed it[^<]*clear it, save, and type it again/);
  await save(t.dt, tom, { [M(t.sara)]: ["", "mum@home.test"] });
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"] });
  assert.equal((await again()).status, 303, "typed again");
  await deliver();

  await save(t.dt, tom, { [M(t.omar)]: ["omars@home.test"] });
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.omar, "mother", "older@home.test")])).status, 409);
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [])).status, 400);
  await pool.query(`update person set given_name = null where id = $1`, [t.omar.id]);
  assert.match(await (await get(`${HOME}/${t.dt.id}/send?pupil=${t.omar.id}`, tom)).text(), /no first name in UMS/);
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.omar, "mother", "omars@home.test")])).status, 409);
  await deliver();
  assert.equal(mails.length, 0);
});

test("what changed between the button and the sending counts, and a refused email is tried again", async () => {
  const t = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"], [M(t.omar)]: ["omars@home.test"] });
  await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", "mum@home.test"), pick(t.omar, "mother", "omars@home.test")]);
  await pool.query(`update membership set status = 'left' where person_id = $1`, [t.omar.id]);
  assert.deepEqual(await deliver(async () => { throw new Error("down"); }), { sent: 0, failed: 1, dropped: 1 });
  assert.match(await html(t.dt, tom), /Sending the email/);
  assert.deepEqual(await deliver(), { sent: 0, failed: 0, dropped: 0 }, "not again at once");
  await pool.query(`update parent_contact_mail set tried_at = now() - interval '1 hour'`);
  assert.equal((await deliver()).sent, 1);
});

test("who may send: the class's teachers and the school's admins, while parent access is on", async () => {
  const t = await school(), other = await school(), tom = await session(t.tom);
  await save(t.dt, tom, { [M(t.omar)]: ["omars@home.test"] });
  const go = async (who) => (await post(`${HOME}/${t.dt.id}/send`, await session(who), [pick(t.omar, "mother", "omars@home.test")])).status;
  for (const who of [t.mia, other.admin, t.omar]) assert.equal(await go(who), 404);
  const mia = await session(t.mia);
  assert.equal((await post(`${HOME}/${t.ma.id}/send`, mia, [pick(t.omar, "mother", "omars@home.test")])).status, 409, "a pupil who isn't in her class");
  await pool.query(`update school set parent_access = false where id = $1`, [t.school.id]);
  assert.equal(await go(t.tom), 403);
  assert.doesNotMatch(await html(t.dt, tom), /Send verify to the whole class/);
  await pool.query(`update school set parent_access = true where id = $1`, [t.school.id]);
  assert.equal(await go(t.admin), 303);
  // Underneath: staff see what a parent asked and can't change it.
  await deliver();
  await press(link(mails[0], "report"), [["reason", "other"]]);
  const as = (p, sql) => asViewer(p.id, (db) => db.query(sql));
  assert.equal((await as(t.tom, `select 1 from parent_email_stop`)).rowCount, 1);
  assert.equal((await as(t.mia, `select 1 from parent_email_stop`)).rowCount, 0);
  assert.equal((await as(t.mia, `select 1 from parent_contact_mail`)).rowCount, 0);
  assert.equal((await as(t.tom, `delete from parent_email_stop`)).rowCount, 0);
});

test("a new key: a parent's answer stays with the address", async () => {
  const { mail, page } = await asked();
  await press(link(mail, "unsubscribe"));
  const k2 = newKey("t3");
  _setFieldKeys(`${k2},${KEY}`);
  await resealContacts({ tx });
  _setFieldKeys(k2);
  assert.match(await page(), />Unsubscribed</);
});

test("until it is switched on: no buttons, no email, and links answer as dead ones", async () => {
  const { t, tom, mail, page, again } = await asked();
  pv.asking.on = false;
  assert.doesNotMatch(await page(), /Send verify/);
  assert.match(await page(), /can't send the emails/);
  assert.equal((await get(`${HOME}/${t.dt.id}/send`, tom)).status, 303);
  assert.equal((await again()).status, 404);
  for (const w of ["verified", "report", "unsubscribe"]) assert.equal((await press(link(mail, w), [["reason", "other"]])).status, 410);
  assert.equal((await stored(t.sara)).mother.verified_at, null);
});

test("the parent types the child's username, or a code where that is easy to guess; wrong tries run out", async () => {
  for (const [username, given_name, family_name, want] of [["bluefox9", "Sara", "Ahmed", "username"], ["sara22", "Sara", "Ahmed", "code"], ["SARbear", "Sara", "Li", "code"], ["fox_ahmed", "Sara", "Ahmed", "code"],
    ["zoe-m", "Zoé", "M", "code"],
    ["myriad", "Maryam", "Li", "username"], ["amaryl", "Maryam", "Li", "code"], ["li7", "Bo", "Li", "code"], ["lion7", "Bo", "Li", "code"], ["blue7", "Bo", "Li", "username"], ["x.y", "X", "Y", "username"],
    ["westfield.ae12", "Ali", "Example", "username"], ["westfield.00417", "Sara", "Ahmed", "username"], ["westfield.sara1", "Sara", "Ahmed", "code"], ["westfield.b3", "Wes", "Field", "username"], [null, "Sara", "Ahmed", "code"]]) assert.equal(pv.checkWith({ username, given_name, family_name, school_code: "westfield" }), want, String(username));

  const { t, tom, mail, page } = await asked();
  assert.match(pv.codeFor(t.sara.id), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.notEqual(pv.codeFor(t.sara.id), pv.codeFor(t.omar.id));
  assert.ok((await page()).includes(pv.codeFor(t.sara.id)), "the teacher sees the code");
  assert.ok(!(mail.text + mail.html).includes(pv.codeFor(t.sara.id)), "the email doesn't have it");
  // A username that is no good is refused, even though it is hers.
  await pool.query(`update account set username = 'sara' || substr(id::text, 1, 6) where id = $1`, [t.sara.account.id]);
  const { username } = await one(`select username::text from account where id = $1`, [t.sara.account.id]);
  const no = await press(link(mail, "verified"), [["typed", username]]);
  assert.equal(no.status, 400);
  assert.match(no.text, /You have 4 tries left/);
  assert.doesNotMatch(no.text, /class DT/);
  assert.ok(!no.text.includes(username));

  // A good one: capitals don't matter, and the code is not wanted any more.
  await pool.query(`update account set username = 'fox' || substr(id::text, 1, 6) where id = $1`, [t.sara.account.id]);
  const good = (await one(`select username::text from account where id = $1`, [t.sara.account.id])).username;
  assert.ok(!(await page()).includes(pv.codeFor(t.sara.id)));
  assert.match((await open(link(mail, "verified"))).text, /Sara&#39;s username/);
  assert.equal((await press(link(mail, "verified"), right(t))).status, 400);
  assert.equal((await stored(t.sara)).mother.verified_at, null);
  // Two wrong so far. The next email has a new link, and doesn't start the count again.
  await pool.query(`update parent_contact_mail set sent_at = sent_at - interval '2 days', queued_at = queued_at - interval '2 days'`);
  await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", "mum@home.test")]);
  await deliver();
  const second = link(mails[0], "verified");
  const told = [], tell = () => pv.tellSchoolsOfWrongTries({ sendMail: async (m) => { told.push(m); return true; }, publicUrl: "https://ums.example.test" });
  for (let i = 0; i < 2; i++) assert.equal((await press(second, [["typed", "guess"]])).status, 400);
  await tell(); assert.equal(told.length, 0);
  assert.equal((await press(second, [["typed", "guess"]])).status, 410, "the fifth wrong answer is the last");
  for (const at of [second, link(mail, "verified")]) assert.equal((await press(at, [["typed", good]])).status, 410, "also with the right answer, by either link");
  assert.equal((await open(link(mail, "report"))).status, 200);
  await tell(); await tell();
  assert.deepEqual(told.map((m) => m.to).sort(), [t.admin.account.email, t.tom.account.email].sort(), "each told once, one email each");
  assert.doesNotMatch(JSON.stringify(told.map((m) => m.subject + m.text)), /Sara|home\.test/);
  assert.match(await page(), /Too many wrong answers/);
  await pool.query(`update parent_contact_mail set sent_at = sent_at - interval '2 days', queued_at = queued_at - interval '2 days'`);
  assert.match(await (await get(`${HOME}/${t.dt.id}/send`, tom)).text(), /Too many wrong tries/);
  const log = JSON.stringify((await pool.query(`select * from audit_log where action = 'parent_email.verify' and target_id = $1`, [t.sara.id])).rows);
  assert.ok(!log.includes(good) && !log.includes("guess") && log.includes("refused"));
});

const agree = () => ["agree", `terms:${currentVersions().terms};privacy:${currentVersions().privacy}`];
const access = (l, more = []) => press(l, [["password", "long-enough-1"], ["password2", "long-enough-1"], ["responsibility", "yes"], agree(), ...more]);

test("after confirming, the parent chooses a password and is linked; changing the address ends it", async () => {
  const { t, tom, mail } = await asked("New.Mum@home.test".toLowerCase());
  const at = link(mail, "verified").replace("verified", "account");
  assert.equal((await access(at)).status, 410, "not before the right answer");
  assert.match((await press(link(mail, "verified"), right(t))).text, /Choose a password/);
  assert.equal((await press(at, [["password", "short"], ["password2", "short"], ["responsibility", "yes"], agree()])).status, 400);
  assert.equal((await press(at, [["password", "long-enough-1"], ["password2", "long-enough-1"], agree()])).status, 400, "parental responsibility");
  assert.equal((await press(at, [["password", "long-enough-1"], ["password2", "long-enough-1"], ["responsibility", "yes"]])).status, 400, "the terms");
  assert.equal(kcUsers.length, 0);

  assert.match((await access(at)).text, /You&#39;re all set/);
  assert.deepEqual(kcUsers.map((u) => [u.username, u.email, u.emailVerified, u.password.value]), [["new.mum@home.test", "new.mum@home.test", true, "long-enough-1"]]);
  const acc = await one(`select * from account where email = 'new.mum@home.test'`);
  assert.ok(acc.email_verified_at && acc.parent_signed_up_at);
  const g = await one(`select g.* from guardianship g join person p on p.id = g.guardian_person_id where p.account_id = $1`, [acc.id]);
  assert.deepEqual([g.pupil_person_id, g.relationship, g.status, g.confirmed_via], [t.sara.id, "mother", "active", "parent_email"]);
  const rec = await one(`select * from parent_acceptance where guardianship_id = $1`, [g.id]);
  assert.deepEqual([rec.confirmed_via, rec.responsibility, rec.ended_at], ["parent_email", true, null]);
  assert.deepEqual((await capsFor(pool, g.guardian_person_id)).find((c) => c.r === "guardian").pupils, [t.sara.id]);
  await access(at);
  assert.equal(kcUsers.length, 1, "pressing twice makes one account");

  // The admins hear of it as of any new link.
  const told = [];
  await tellSchoolsOfLinks({ sendMail: async (m) => { told.push(m); return true; } });
  assert.deepEqual(told.filter((m) => m.text.includes(t.school.id)).map((m) => m.to), [t.admin.account.email]);

  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["other@home.test", "new.mum@home.test"] })).status, 409, "warned");
  assert.equal((await post(`${HOME}/${t.dt.id}`, tom, [[M(t.sara), "other@home.test"], [`was:${M(t.sara)}`, "new.mum@home.test"], ["end", M(t.sara)]])).status, 303);
  assert.equal((await capsFor(pool, g.guardian_person_id)).find((c) => c.r === "guardian")?.pupils?.length ?? 0, 0);
  assert.ok((await one(`select ended_at from parent_acceptance where guardianship_id = $1`, [g.id])).ended_at);
});

test("a parent who has an account keeps it; a pupil's or an unfinished account is refused", async () => {
  const { t, mail } = await asked("mum@home.test");
  const at = link(mail, "verified").replace("verified", "account");
  await press(link(mail, "verified"), right(t));
  const old = await t.mk("teacher", "Tia");
  await pool.query(`update account set email = 'mum@home.test' where id = $1`, [old.account.id]);
  assert.match((await access(at)).text, /never finished/, "nobody has confirmed the address there");
  await pool.query(`update account set email_verified_at = now() where id = $1`, [old.account.id]);
  assert.doesNotMatch((await open(link(mail, "verified"))).text, /Choose a password/);
  assert.match((await access(at)).text, /You&#39;re all set/);
  assert.equal(kcUsers.length, 0);
  assert.equal((await one(`select guardian_person_id from guardianship where pupil_person_id = $1`, [t.sara.id])).guardian_person_id, old.id);

  // The school removes the link: the address has to be confirmed again and the old email is dead.
  const g = await one(`select id from guardianship where pupil_person_id = $1`, [t.sara.id]);
  await tx((db) => removeParentLink(db, { schoolId: t.school.id, guardianshipId: g.id, actor: { accountId: t.admin.account.id, personId: t.admin.id, capacity: "school_admin", via: "ums" } }));
  assert.equal((await stored(t.sara)).mother.verified_at, null);
  assert.equal((await access(at)).status, 410);
  await pool.query(`update account set email = id || '@example.test' where id = $1`, [old.account.id]);

  const b = await asked("pupils@home.test");
  await press(link(b.mail, "verified"), right(b.t));
  await pool.query(`update account set email = 'pupils@home.test', email_verified_at = now() where id = $1`, [b.t.omar.account.id]);
  assert.match((await access(link(b.mail, "verified").replace("verified", "account"))).text, /pupil&#39;s account/);
  await pool.query(`update account set email = id || '@example.test' where id = $1`, [b.t.omar.account.id]);
});

test("a report ends access already given through that address", async () => {
  const { t, mail } = await asked("oops@home.test");
  await press(link(mail, "verified"), right(t));
  await access(link(mail, "verified").replace("verified", "account"));
  await press(link(mail, "report"), [["reason", "other"]]);
  assert.equal((await one(`select status from guardianship where pupil_person_id = $1`, [t.sara.id])).status, "revoked");
  assert.equal((await stored(t.sara)).mother.verified_at, null);
});

test("no updates for all my children: other children too, still so when typed again, and gone with the last pupil", async () => {
  const { t, tom, mail, page } = await asked("all@home.test");
  await save(t.dt, tom, { [M(t.omar)]: ["all@home.test"] });
  await press(link(mail, "unsubscribe"), [["all", "1"]]);
  assert.equal((await page()).match(/>Unsubscribed</g).length, 2);
  // The child in the email keeps a mark of their own; another school with the same address is not touched.
  assert.deepEqual((await pool.query(`select pupil_person_id, what from parent_email_stop where school_id = $1`, [t.school.id])).rows, [{ pupil_person_id: t.sara.id, what: "unsubscribe" }]);
  const elsewhere = await asked("all@home.test");
  assert.doesNotMatch(await elsewhere.page(), />Unsubscribed</);
  await save(t.dt, tom, { [M(t.omar)]: ["", "all@home.test"] });
  await save(t.dt, tom, { [M(t.omar)]: ["all@home.test"] });
  assert.equal((await page()).match(/>Unsubscribed</g).length, 2);
  await press(link(mail, "unsubscribe"), [["undo", "1"]]);
  assert.doesNotMatch(await page(), />Unsubscribed</);
  await press(link(mail, "unsubscribe"), [["all", "1"]]);
  await save(t.dt, tom, { [M(t.omar)]: ["", "all@home.test"], [M(t.sara)]: ["", "all@home.test"] });
  assert.equal((await pv.deleteUnconfirmed()).stops, 0, "kept while the pupil is here");
  await pool.query(`delete from parent_email_stop where pupil_person_id = $1`, [t.sara.id]);
  assert.equal((await pv.deleteUnconfirmed()).stops, 1);
});

test("an address nobody confirms is deleted after 30 days, counted from the last email", async () => {
  const { t, tom } = await asked("slow@home.test");
  await save(t.dt, tom, { [M(t.omar)]: ["never@home.test"], [F(t.omar)]: ["yes@home.test"] });
  await pool.query(`update parent_contact set entered_at = now() - interval '31 days'`);
  await pool.query(`update parent_contact set verified_at = now() where pupil_person_id = $1 and box = 'father'`, [t.omar.id]);
  assert.equal((await pv.deleteUnconfirmed()).addresses, 1);
  assert.deepEqual([Object.keys(await stored(t.sara)), Object.keys(await stored(t.omar))], [["mother"], ["father"]]);
  await pool.query(`update parent_contact_mail set sent_at = now() - interval '31 days'`);
  assert.equal((await pv.deleteUnconfirmed()).addresses, 1);
});

test("a school admin blocks all parents of a pupil, or locks one box", async () => {
  const { t, tom, mail, page } = await asked("bar@home.test");
  await press(link(mail, "verified"), right(t));
  await access(link(mail, "verified").replace("verified", "account"));
  const g = await one(`select * from guardianship where pupil_person_id = $1`, [t.sara.id]);
  const sees = async () => ((await capsFor(pool, g.guardian_person_id)).find((c) => c.r === "guardian")?.pupils ?? []).length;
  const admin = await session(t.admin);
  const block = (what, on, who = admin) => post(`/school/${t.school.id}/parent-block`, who, [["pupil", t.sara.id], ["what", what], ["blocked", on ? "yes" : "no"]]);
  assert.equal((await block("all", true, tom)).status, 403, "not a teacher");
  assert.equal(await sees(), 1);
  assert.equal((await block("all", true)).status, 303);
  assert.equal(await sees(), 0);
  assert.equal((await open(link(mail, "verified"))).status, 410);
  assert.match(await page(), /Parents blocked/);
  const list = await (await get(`/school/${t.school.id}?section=parents&q=Sara`, admin)).text();
  assert.match(list, /All parents, since/);
  await block("all", false);
  assert.equal(await sees(), 1, "the link was kept");

  assert.equal((await block("mother", true)).status, 303);
  assert.equal(await sees(), 0);
  assert.equal((await stored(t.sara)).mother, undefined);
  assert.match(await page(), /Locked by a school admin/);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["bar@home.test"] })).status, 400);
  assert.equal((await save(t.dt, tom, { [F(t.sara)]: ["dad@home.test"] })).status, 303, "the other box is open");
  await block("mother", false);
  assert.equal((await save(t.dt, tom, { [M(t.sara)]: ["bar@home.test"] })).status, 303);
  assert.equal((await pool.query(`select action from audit_log where target_id = $1 and action like 'parent%lock%'`, [t.sara.id])).rowCount, 4);
});

test("a box can be called Guardian or Other, without asking the parent again", async () => {
  const { t, tom, mail, page } = await asked("gran@home.test");
  await press(link(mail, "verified"), right(t));
  assert.equal((await post(`${HOME}/${t.dt.id}`, tom, [[M(t.sara), "gran@home.test"], [`was:${M(t.sara)}`, "gran@home.test"], [`rel:${M(t.sara)}`, "guardian"]])).status, 303);
  const row = (await stored(t.sara)).mother;
  assert.equal(row.relation, "guardian");
  assert.ok(row.verified_at);
  assert.match(await page(), /value="guardian" selected/);
});

test("likely typing mistakes in an address are pointed out, and good ones are left alone", () => {
  for (const [email, meant] of [["a@gmial.com", "gmail.com"], ["a@gmail.co", "gmail.com"], ["a@hotmal.com", "hotmail.com"], ["a@yahoo.co.ukk", "yahoo.co.uk"]]) assert.equal(pv.likelyMeant(email), meant, email);
  for (const ok of ["a@gmail.com", "a@hotmail.co.uk", "a@school.example", "a@mail.com"]) assert.equal(pv.likelyMeant(ok), null, ok);
});

test("asking parents is off until it is switched on: no button, no code, no email, and links are dead", async () => {
  const { t, tom, mail, page } = await asked("off@home.test");
  pv.asking.on = false;
  assert.doesNotMatch(await page(), /Send verify|Code for parents/);
  for (const w of ["verified", "report", "unsubscribe", "account"]) assert.equal((await open(link(mail, "report").replace(/report$/, w))).status, 410);
  assert.equal((await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", "off@home.test")])).status, 404);
  assert.equal(await pv.sendVerifyEmails({ sendMail: async () => assert.fail("sent") }).then((r) => r.sent), 0);
  // Nobody could confirm it, so it isn't deleted for that, and the Retention page says so.
  await pool.query(`update parent_contact set entered_at = now() - interval '40 days'`);
  await pool.query(`update parent_contact_mail set sent_at = now() - interval '40 days' where sent_at is not null`);
  const row = async () => { const p = await planJobs(pool); return (Array.isArray(p) ? p : Object.values(p).find(Array.isArray)).find((j) => j.key === "parent_emails"); };
  assert.equal((await pv.deleteUnconfirmed()).addresses, 0);
  assert.match((await row()).note, /^Off/);
  assert.equal((await row()).due, 0);
  pv.asking.on = true;
  assert.match((await row()).note, /^Always on/);
  assert.equal((await row()).due, 1);
});

test("one button for the class and one on each row; after a press the page says how many went, how many were skipped and why", async () => {
  const t = await school(), tom = await session(t.tom), zed = await t.mk("pupil", "Zed", "Cole"), sent = [];
  await pool.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil','active')`, [t.dt.id, zed.id]);
  await save(t.dt, tom, { [M(t.sara)]: ["mum@home.test"], [F(t.sara)]: ["dad@home.test"], [M(t.omar)]: ["omars@home.test"], [M(zed)]: ["zeds@home.test"], [F(zed)]: ["zeds.dad@home.test"] });
  await pool.query(`update parent_contact set verified_at = now() where pupil_person_id = $1 and box = 'father'`, [t.sara.id]);
  await pool.query(`update membership set parents_blocked_at = now() where person_id = $1`, [zed.id]);
  await pool.query(`update membership set parent_boxes_locked = '{father}' where person_id = $1`, [t.omar.id]);
  const page = await html(t.dt, tom);
  assert.match(page, /name="then" value="all">Send verify to the whole class</);
  for (const p of [t.sara, t.omar, zed]) assert.ok(page.includes(`name="then" value="${p.id}" aria-label="Save, then send the verify email for`), "a button on each row");

  _setSender(async (m) => { sent.push(m); return true; });
  try {
    const r = await post(`${HOME}/${t.dt.id}/send`, tom, [pick(t.sara, "mother", "mum@home.test"), pick(t.omar, "mother", "omars@home.test")]);
    assert.deepEqual(sent.map((m) => m.to).sort(), ["mum@home.test", "omars@home.test"], "a separate email to each, none to the verified or blocked");
    const after = await (await get(r.headers.get("location"), tom)).text();
    assert.match(after, /2 emails sent, a separate one to each address\. 4 skipped: 1 already verified, 2 parents blocked for the pupil, 1 box locked by a school admin\./);
    assert.match(after, /Email sent \d\d-/);
    // A row counts only that pupil's addresses.
    await pool.query(`delete from parent_contact_mail`);
    const row = await post(`${HOME}/${t.dt.id}/send?pupil=${t.sara.id}`, tom, [pick(t.sara, "mother", "mum@home.test")]);
    assert.match(await (await get(row.headers.get("location"), tom)).text(), /1 email sent\. 1 skipped: 1 already verified\./);
  } finally { _setSender(null); }
  assert.doesNotMatch(await (await get(`${HOME}/${t.dt.id}?done=sent&n=%3Cb%3E&verified=x`, tom)).text(), /<b>/);
});

test("asking parents can be on only on a preview; everywhere else it is off whatever is set", () => {
  assert.equal(pv.mayAsk({ NODE_ENV: "preview", UMS_PARENT_EMAILS: "on" }), true);
  for (const env of [{ NODE_ENV: "production", UMS_PARENT_EMAILS: "on" }, { UMS_PARENT_EMAILS: "on" }, { NODE_ENV: "preview" }, {}]) assert.equal(pv.mayAsk(env), false, JSON.stringify(env));
});

test("switching it on deletes nothing typed in the last 30 days", async () => {
  const { t } = await asked("kept@home.test");
  pv.asking.on = false;
  await pool.query(`update parent_contact set entered_at = now() - interval '29 days'`);
  await pool.query(`delete from parent_contact_mail`);
  pv.asking.on = true;
  assert.equal((await pv.deleteUnconfirmed()).addresses, 0);
  assert.ok((await stored(t.sara)).mother);
});

test("the email and the page say what the parent types and who to ask, never the answer; the teacher gets the codes to pass on", async () => {
  const { t, tom, mail, again } = await asked(), code = pv.codeFor(t.sara.id);
  for (const part of [mail.text, mail.html.replace(/&#39;/g, "'")]) {
    assert.match(part, /You will need Sara's parent code\. It has 8 letters and numbers, with a dash in the middle\./);
    assert.ok(!part.includes(code));
  }
  for (const part of [mail.text, mail.html]) assert.match(part, /If nobody confirms this address, we delete it 30 days after our last email about it\./);
  const page = (await open(link(mail, "verified"))).text;
  assert.match(page, /type Sara's parent code\./);
  assert.match(page, /Parent code from the school/);
  assert.match(page, /phone the school or ask in person/);
  assert.ok(!page.includes(code));
  assert.match((await press(link(mail, "verified"), [["typed", "wrong"]])).text.replace(/&#39;/g, "'"), /That isn't Sara's parent code\. Check it with the school\. You have 4 tries left\./);

  const done = async () => (await get(`${HOME}/${t.dt.id}?done=sent&n=1`, tom)).text();
  assert.match(await done(), /1 pupil's parents need a code before they can confirm[\s\S]*never by email/);
  assert.ok((await done()).split('class="pe-codes"')[1].split("</ul>")[0].includes(code));
  assert.doesNotMatch(await html(t.dt, tom), /class="pe-codes"/, "only right after sending");

  await pool.query(`update account set username = 'fox' || substr(id::text, 1, 6) where id = $1`, [t.sara.account.id]);
  const { username } = await one(`select username::text from account where id = $1`, [t.sara.account.id]);
  await earlier("5 minutes");
  await again();
  await deliver();
  assert.match(mails[0].text, /You will need the username Sara signs in with at school/);
  const asks = await open(link(mails[0], "verified"));
  assert.match(asks.text, /type the username Sara signs in with\./);
  assert.ok(!mails[0].text.includes(username) && !asks.text.includes(username));
  assert.doesNotMatch(await done(), /class="pe-codes"/);
  for (const left of ["3 tries", "2 tries", "1 try"]) assert.match((await press(link(mails[0], "verified"), [["typed", "wrong"]])).text.replace(/&#39;/g, "'"), new RegExp(`That isn't Sara's username\\. Check it with Sara or the school\\. You have ${left} left\\.`));
  assert.equal((await press(link(mails[0], "verified"), [["typed", "wrong"]])).status, 410);
});

test("a repeat email starts the 30 days again, as the email says", async () => {
  const { t, again } = await asked(), old = (d) => pool.query(`update parent_contact set entered_at = entered_at - $1::interval`, [d]).then(() => earlier(d));
  await old("29 days");
  await again();
  await deliver();
  await old("29 days");
  assert.equal((await pv.deleteUnconfirmed()).addresses, 0, "29 days after the last email");
  await old("2 days");
  assert.equal((await pv.deleteUnconfirmed()).addresses, 1);
  assert.equal((await stored(t.sara)).mother, undefined);
});

test("the old parent codes stop where the emails can go, and only there; parents linked with one stay linked", async () => {
  const { createParentCode, redeemParentCode, redeemWithLimit, schoolParentLinks } = await import("../src/parents.js");
  const { codesStopped } = await import("../src/parentway.js");
  const t = await school(), ctx = { sub: t.admin.id, acct: t.admin.account.id, grp: t.g, aud: "ums", caps: await capsFor(pool, t.admin.id) };
  const make = (pupil) => tx((db) => createParentCode(db, { ctx, pupilPersonId: pupil.id }));
  const mum = await one(`insert into account (keycloak_sub, email, display_name) values ($1,$2,'Mum') returning *`, [randomUUID(), `mum${++n}-${Date.now()}@home.test`]);
  const use = (code) => ({ account: mum, code, relationship: "mother", responsibility: true, versions: currentVersions() });
  const gone = { status: 410, code: "parent_codes_stopped" };

  // No mail server or no key: the codes are the only way, so they work.
  assert.equal(codesStopped(), false);
  const first = await make(t.sara);
  await tx((db) => redeemParentCode(db, use(first.code)));
  _setSender(async () => true);
  try {
    _setFieldKeys("");
    assert.equal(codesStopped(), false, "no key");
    const open = await make(t.omar);
    _setFieldKeys(KEY);
    pv.asking.on = false;
    assert.equal(codesStopped(), false, "emails off");
    pv.asking.on = true;
    assert.equal(codesStopped(), true);

    await assert.rejects(make(t.omar), (e) => e.status === 410 && e.code === gone.code && /\/account\/parent-emails$/.test(e.details.url));
    await assert.rejects(redeemWithLimit(use(open.code)), gone);
    await assert.rejects(tx((db) => redeemParentCode(db, use(open.code))), gone);
    const parent = await session({ account: mum }), admin = await session(t.admin);
    for (const r of [await get("/account/link-child", parent), await post("/account/link-child", parent, [["code", open.code]])]) {
      assert.equal(r.status, 410);
      assert.match(await r.text(), /Ask the school to send you an email/);
    }
    assert.doesNotMatch(await (await get("/account", parent)).text(), /link-child/);
    assert.equal((await post(`/school/${t.school.id}/parent-codes`, admin, [["pupil", t.omar.id]])).status, 410);
    const section = await (await get(`/school/${t.school.id}?section=parents&q=Omar`, admin)).text();
    assert.doesNotMatch(section, /Make a parent code|Codes not used yet|parent-codes/);
    assert.match(section, /Block all parents/);
    assert.match(section, /Parents who linked with one stay linked/);
    assert.match(section, /parent-links\/[0-9a-f-]{36}\/remove/, "a link made with a code can still be removed");

    const { links, codes } = await schoolParentLinks(pool, t.school.id);
    assert.equal(codes.length, 0);
    assert.equal(links.length, 1);
    const me = await one(`select id from person where account_id = $1`, [mum.id]);
    assert.deepEqual((await capsFor(pool, me.id)).find((c) => c.r === "guardian").pupils, [t.sara.id], "still linked");
  } finally { _setSender(null); }
});

test("no updates are promised, and unsubscribe says it leaves account emails alone", async () => {
  const { t, mail } = await asked();
  for (const part of [mail.text, mail.html.replace(/&#39;/g, "'")]) assert.match(part, /Don't send me updates about Sara later on\. You still get emails about your own account/);
  const words = async (r) => (await r).text.replace(/&#39;/g, "'");
  assert.match(await words(open(link(mail, "unsubscribe"))), /We don't send updates yet[\s\S]*you still get emails about it/);
  const done = await words(press(link(mail, "verified"), right(t)));
  assert.match(done, /We don't send updates yet/);
  assert.doesNotMatch(done, /can now send you updates/);
  assert.match(await words(press(link(mail, "unsubscribe"))), /You are unsubscribed[\s\S]*you still get emails about it/);
});
