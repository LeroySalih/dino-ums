// Site admin pages (/admin, Leroy Dec 5 2026): platform admins only, the same
// admin actions as the Claude connector, confirm before changes that are hard
// to undo, every action audited, and people shown as id + "Ada Z." only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { adminOp, _setAdminKeycloak } = await import("../src/admin.js");
const { createWebSession } = await import("../src/websession.js");
const ag = await import("../src/agreements.js");
const { beat } = await import("../src/alerts.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  // No Keycloak here: the person pages fall back to what UMS keeps.
  _setAdminKeycloak({ loginDetails: async () => { throw new Error("no keycloak in this test"); }, deleteUser: async () => {} });
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { _setAdminKeycloak(null); server?.close(); await pool.end(); });

async function account({ admin = false } = {}) {
  return one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
    [randomUUID(), `sa${++n}-${Date.now()}@example.test`, admin]);
}
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf, account: acc };
}
/** An unverified school with one school admin, "Ada Secretname". */
async function school() {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`SA group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code) values ($1,$2,$3,'SA') returning *`,
    [g, `Site Admin School ${n}`, `sa-${n}-${Date.now()}`]);
  const acc = await account();
  const pe = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Ada','Secretname') returning id`, [acc.id, g])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'school_admin','active')`, [pe, s.id]);
  return { groupId: g, school: s, adminPerson: pe, adminEmail: acc.email };
}
const get = (path, who) => fetch(base + path, { headers: who ? { cookie: who.cookie } : {}, redirect: "manual" });
const post = (path, who, fields = {}) => fetch(base + path, { method: "POST", redirect: "manual",
  headers: { cookie: who.cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ csrf: who.csrf, ...fields }) });
const lastAudit = (action) => one(`select * from audit_log where action = $1 order by id desc limit 1`, [action]);

test("only signed-in site admins get in; others are refused and audited", async () => {
  const out = await get("/admin");
  assert.equal(out.status, 303);
  assert.match(out.headers.get("location"), /^\/account\/sign-in\?next=%2Fadmin/);

  const plain = await session(await account());
  const no = await get("/admin", plain);
  assert.equal(no.status, 403);
  assert.match(await no.text(), /Site admins only/);
  const refused = await one(`select * from audit_log where actor_account_id = $1 and action = 'admin.auth'`, [plain.account.id]);
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.via_app, "ums-admin-web");
  assert.doesNotMatch(await (await get("/account", plain)).text(), /href="\/admin"/);

  // The action layer checks again, so a bug in the pages can't skip it.
  await assert.rejects(adminOp("admin.read.overview", { accountId: plain.account.id }), (e) => e.status === 403);
});

test("schools list shows each school's pilot, verification and agreement state; reads are audited", async () => {
  const t = await school();
  await pool.query(`update school set rollout = 'pilot', pilot_until = '2027-06-30' where id = $1`, [t.school.id]);
  const me = await session(await account({ admin: true }));
  assert.match(await (await get("/account", me)).text(), /href="\/admin"/);
  const res = await get(`/admin?q=${encodeURIComponent(t.school.name)}`, me);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  assert.match(html, new RegExp(`href="/admin/schools/${t.school.id}"`));
  assert.match(html, /Pilot until 30 June 2027/);
  assert.match(html, /Not verified/);
  assert.match(html, /None \(pilot\)/);
  const row = await lastAudit("admin.read.schools");
  assert.equal(row.actor_account_id, me.account.id);
  assert.equal(row.via_app, "ums-admin-web");
  assert.equal(row.capacity, "platform_admin");
});

test("school page shows people as first name + initial only, never emails or family names", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const html = await (await get(`/admin/schools/${t.school.id}?tab=staff`, me)).text();
  assert.match(html, /Ada S\./);
  assert.doesNotMatch(html, /Secretname/);
  assert.ok(!html.includes(t.adminEmail));
  const ppl = await (await get(`/admin/people?first_name=Ad&school_id=${t.school.id}`, me)).text();
  assert.match(ppl, new RegExp(t.adminPerson));
  assert.doesNotMatch(ppl, /Secretname/);
  assert.ok(!ppl.includes(t.adminEmail));
  const person = await (await get(`/admin/people/${t.adminPerson}`, me)).text();
  assert.match(person, /Ada S\./);
  assert.doesNotMatch(person, /Secretname/);
  // Sign-in details show, but this page never shows the login itself (Leroy, Dec 11 2026).
  assert.match(person, /<h2>Sign-in<\/h2>/);
  assert.ok(!person.includes(t.adminEmail));
  assert.match(person, /Couldn&#39;t read the sign-in details from Keycloak|Couldn't read the sign-in details from Keycloak/);
  // A person id typed in the search box opens that person.
  assert.equal((await get(`/admin/people?id=${t.adminPerson}`, me)).headers.get("location"), `/admin/people/${t.adminPerson}`);
});

test("verify a school: details, email check, then a confirmed decision", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;

  // Not ready: confirm page first, then refused with what's missing.
  const ask = await post(`${page}/verification`, me, { decision: "verified" });
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /Change verification\?[\s\S]*name="confirm" value="yes"/);
  assert.equal((await one(`select verification from school where id = $1`, [t.school.id])).verification, "unverified");
  const refused = await post(`${page}/verification`, me, { decision: "verified", confirm: "yes" });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Missing: website/);
  assert.equal((await lastAudit("admin.school.verify")).outcome, "refused");

  assert.equal((await post(`${page}/details`, me, { website: "https://sa-school.example.sa", email_domain: "sa-school.example.sa" })).status, 303);
  const offDomain = await post(`${page}/email-check`, me, { email: "someone@gmail.com", confirm: "yes" });
  assert.equal(offDomain.status, 400);
  const sent = await post(`${page}/email-check`, me, { email: "office@sa-school.example.sa", confirm: "yes" });
  assert.equal(sent.status, 200, "no SMTP in tests: the page shows the link to send by hand");
  const link = (await sent.text()).match(/\/school-check\/([\w-]+)/);
  assert.ok(link);
  await ag.confirmEmailCheck(pool, link[1]);

  const ok = await post(`${page}/verification`, me, { decision: "verified", note: "website checked", confirm: "yes" });
  assert.equal(ok.status, 303);
  const s = await one(`select verification, verified_by from school where id = $1`, [t.school.id]);
  assert.equal(s.verification, "verified");
  assert.equal(s.verified_by, me.account.id);
  const a = await lastAudit("admin.school.verify");
  assert.equal(a.outcome, "ok");
  assert.equal(a.via_app, "ums-admin-web");
});

test("pilot setting asks to confirm, then saves the end date", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const url = `/admin/schools/${t.school.id}/rollout`;
  assert.match(await (await post(url, me, { rollout: "pilot", pilot_until: "2027-06-30" })).text(), /until the end of 2027-06-30/);
  assert.equal((await one(`select rollout from school where id = $1`, [t.school.id])).rollout, "school_wide");
  assert.equal((await post(url, me, { rollout: "pilot", pilot_until: "2027-06-30", confirm: "yes" })).status, 303);
  const s = await one(`select rollout, to_char(pilot_until, 'YYYY-MM-DD') as until from school where id = $1`, [t.school.id]);
  assert.deepEqual({ ...s }, { rollout: "pilot", until: "2027-06-30" });
  assert.equal((await lastAudit("admin.school.rollout")).via_app, "ums-admin-web");
  assert.equal((await lastAudit("school.rollout")).via_app, "ums-admin-web");
});

test("record and end a data agreement, with confirm steps", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const fields = { signer_person_id: t.adminPerson, signer_role: "Principal", version: ag.currentAgreementVersion(), signed_at: "2026-12-01", interim: "yes" };
  assert.match(await (await post(`${page}/agreement`, me, fields)).text(), /Record this agreement\?/);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "none");
  assert.equal((await post(`${page}/agreement`, me, { ...fields, confirm: "yes" })).status, 303);
  const st = await ag.agreementState(pool, t.groupId);
  assert.equal(st.state, "active");
  assert.equal(st.agreement.is_interim, true);
  assert.equal((await lastAudit("agreement.sign")).via_app, "ums-admin-web");
  const html = await (await get(`${page}?tab=agreement`, me)).text();
  assert.match(html, /In force/);
  assert.match(html, /Ada S\., Principal/);

  assert.match(await (await post(`${page}/agreement/end`, me, { reason: "test" })).text(), /End the data agreement\?/);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "active");
  assert.equal((await post(`${page}/agreement/end`, me, { reason: "test", confirm: "yes" })).status, 303);
  assert.equal((await ag.agreementState(pool, t.groupId)).state, "read_only");
  assert.equal((await lastAudit("admin.agreement.end")).outcome, "ok");
});

test("approved apps: approve with purpose, switch on for a school, confirm before switching off or unapproving", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const code = `sa-app-${++n}-${Date.now()}`;
  await pool.query(`insert into app (code, name, keycloak_client_id, approved) values ($1,'SA Test App',$1,false)`, [code]);

  const noText = await post(`/admin/apps/${code}`, me, { approved: "yes", purpose: "", data_used: "" });
  assert.equal(noText.status, 400);
  assert.equal((await post(`/admin/apps/${code}`, me, { approved: "yes", purpose: "Lessons", data_used: "Names and marks" })).status, 303);
  assert.equal((await one(`select approved from app where code = $1`, [code])).approved, true);
  assert.match(await (await get("/admin/apps", me)).text(), /SA Test App/);

  const page = `/admin/schools/${t.school.id}`;
  assert.equal((await post(`${page}/apps/${code}`, me, { enabled: "yes" })).status, 303, "switching on needs no confirm");
  assert.equal((await one(`select enabled from school_app where school_id = $1 and app_code = $2`, [t.school.id, code])).enabled, true);
  assert.match(await (await post(`${page}/apps/${code}`, me, { enabled: "no" })).text(), /Switch the app off\?/);
  assert.equal((await one(`select enabled from school_app where school_id = $1 and app_code = $2`, [t.school.id, code])).enabled, true);
  assert.equal((await post(`${page}/apps/${code}`, me, { enabled: "no", confirm: "yes" })).status, 303);
  assert.equal((await one(`select enabled from school_app where school_id = $1 and app_code = $2`, [t.school.id, code])).enabled, false);

  assert.match(await (await post(`/admin/apps/${code}`, me, { purpose: "Lessons", data_used: "Names and marks" })).text(), /Take the app off the approved list\?/);
  assert.equal((await one(`select approved from app where code = $1`, [code])).approved, true);
});

test("invite a school admin (confirm first), shown masked, then withdraw", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const page = `/admin/schools/${t.school.id}`;
  const email = `head${++n}@sa-invite.example.sa`;
  assert.match(await (await get(`${page}?tab=staff`, me)).text(), /Verify the school, or start its pilot, before inviting staff/);
  await pool.query(`update school set rollout = 'pilot' where id = $1`, [t.school.id]);
  assert.match(await (await post(`${page}/invitations`, me, { email, role: "school_admin" })).text(), /Send the invitation\?/);
  assert.equal((await one(`select count(*)::int as c from invitation where school_id = $1`, [t.school.id])).c, 0);
  const made = await post(`${page}/invitations`, me, { email, role: "school_admin", confirm: "yes" });
  assert.equal(made.status, 200);
  assert.match(await made.text(), /\/signup\/invite\//);
  const inv = await one(`select id, role from invitation where school_id = $1`, [t.school.id]);
  assert.equal(inv.role, "school_admin");
  const html = await (await get(`${page}?tab=staff`, me)).text();
  assert.ok(!html.includes(email), "the school page shows the address masked");
  assert.match(html, /h\*\*\*@sa-invite\.example\.sa/);

  assert.equal((await post(`${page}/invitations/${inv.id}/revoke`, me, { confirm: "yes" })).status, 303);
  assert.ok((await one(`select revoked_at from invitation where id = $1`, [inv.id])).revoked_at);
  assert.equal((await lastAudit("admin.invitation.revoke")).via_app, "ums-admin-web");
});

test("forms without the session's csrf value are refused", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  const res = await post(`/admin/schools/${t.school.id}/rollout`, { ...me, csrf: "wrong" }, { rollout: "pilot", confirm: "yes" });
  assert.equal(res.status, 403);
  assert.equal((await one(`select rollout from school where id = $1`, [t.school.id])).rollout, "school_wide");
});

test("audit log page lists changes made here", async () => {
  const me = await session(await account({ admin: true }));
  const html = await (await get("/admin/audit?action=admin.", me)).text();
  assert.match(html, /admin\.[a-z_.]+/);
  assert.doesNotMatch(html.replace(/<tr>(?:(?!<\/tr>).)*Warning(?:(?!<\/tr>).)*<\/tr>/gs, ""), /admin\.read\./, "page views are not listed unless flagged");
});

test("audit log page: warning signs filter, flags shown, heartbeat status (GDPR day 4)", async () => {
  const me = await session(await account({ admin: true }));
  await pool.query(`insert into audit_log (action, outcome, flag, flag_reason) values ('export.download','ok','high','bulk export downloaded: test')`);
  await pool.query(`insert into audit_log (action, outcome) values ('class.create','ok')`);
  await beat(pool);
  const html = await (await get("/admin/audit?flag=high", me)).text();
  assert.match(html, /High: not sent yet<\/strong>: bulk export downloaded: test/);
  await pool.query(`update audit_log set alerted_at = now() where flag_reason = 'bulk export downloaded: test' and alerted_at is null`);
  assert.match(await (await get("/admin/audit?flag=high", me)).text(), /High: alerted<\/strong>: bulk export downloaded: test/);
  assert.doesNotMatch(html, /<td>class\.create<\/td>/, "only flagged rows");
  assert.match(html, /UMS adds a heartbeat entry every 15 minutes/);
  await pool.query(`insert into app (code, name, keycloak_client_id, approved, changes_read_at) values ('late-app','Late app','late-app',true, now() - interval '2 days') on conflict do nothing`);
  await pool.query(`insert into app_access (account_id, app_code, source) select id, 'late-app','admin' from account limit 1 on conflict do nothing`);
  assert.match(await (await get("/admin/audit", me)).text(), /not read the archived accounts for 24 hours: <strong>[^<]*Late app/);
  await pool.query(`update app set status = 'off' where code = 'late-app'`);
  assert.doesNotMatch(await (await get("/admin/audit", me)).text(), /<td>system\.heartbeat<\/td>/, "heartbeats are not listed");
});

test("licences: a column on the schools list and a table on the school page, per app, with status and end date", async () => {
  const t = await school();
  const me = await session(await account({ admin: true }));
  // No licence yet: free.
  const page0 = await (await get(`/admin/schools/${t.school.id}?tab=licences`, me)).text();
  assert.match(page0, /No licence: the school is on the free plan/);

  // A running Materials Shop trial, and a base plan that lapsed.
  await pool.query(`insert into subscription (group_id, plan_code, status, source, is_trial, scope, starts_at, ends_at)
                    values ($1,'materials-shop-school','active','trial',true,'material-shop', now(), '2099-01-08')`, [t.groupId]);
  await pool.query(`insert into subscription (group_id, plan_code, status, source, scope, starts_at, ends_at, ended_reason)
                    values ($1,'school','expired','admin','*', now() - interval '60 days', '2026-11-01', 'paid_period_lapsed')`, [t.groupId]);

  const list = await (await get(`/admin?q=${encodeURIComponent(t.school.name)}`, me)).text();
  assert.match(list, /<th scope="col">Licence<\/th>/);
  assert.match(list, /School Licence \(The Materials Shop\): trial to 2099-01-08/);
  assert.match(list, /\(all apps\): lapsed, ended 2026-11-01/);

  const res = await get(`/admin/schools/${t.school.id}?tab=licences`, me);
  const html = await res.text();
  assert.match(html, /<h2>Licences<\/h2>/);
  assert.match(html, /materials-shop-school/);
  assert.match(html, /<strong>Trial<\/strong>/);
  assert.match(html, /Lapsed<br><span class="lg-small">paid period ran out/);
  assert.match(html, /2099-01-08/);
  assert.doesNotMatch(html, /Secretname/);

  // The same data reaches the Claude connector.
  const r = await adminOp("admin.read.school", { accountId: me.account.id, params: { id: t.school.id } });
  assert.deepEqual(r.licences.map((l) => [l.app, l.plan_code, l.state]), [["material-shop", "materials-shop-school", "trial"], [null, "school", "lapsed"]]);
});

test("licence states: past due, paused and an active row past its end date", async () => {
  const { licenceState } = await import("../src/admin.js");
  const future = new Date(Date.now() + 86_400_000), past = new Date(Date.now() - 86_400_000);
  assert.equal(licenceState({ status: "active", source: "paddle", paddle_status: "active", ends_at: future }), "active");
  assert.equal(licenceState({ status: "active", source: "paddle", paddle_status: "past_due", ends_at: future }), "past_due");
  assert.equal(licenceState({ status: "active", source: "admin", ends_at: null }), "active");
  assert.equal(licenceState({ status: "active", is_trial: true, ends_at: past }), "lapsed");
  assert.equal(licenceState({ status: "cancelled", ended_reason: "paddle_paused", ends_at: past }), "paused");
  assert.equal(licenceState({ status: "cancelled", ended_reason: "paddle_canceled", ends_at: past }), "lapsed");
});

test("rights request on a person's page: counts and apps, then delete everywhere asks, and the apps' feed says removed", async () => {
  const me = await session(await account({ admin: true }));
  const t = await school();
  await pool.query(`insert into school_app (school_id, app_code) values ($1,'dino')`, [t.school.id]);
  const acc = await account();
  const pid = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Ida','Hiddenname') returning id`, [acc.id, t.groupId])).id;
  await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,'pupil','active')`, [pid, t.school.id]);

  const page = await (await get(`/admin/people/${pid}`, me)).text();
  assert.match(page, /Rights request/);
  assert.match(page, /Apps that may hold a copy: dino/);
  assert.match(page, /Email a link to their data/);
  assert.ok(!page.includes("Hiddenname") && !page.includes(acc.email), "no full name or login");

  const check = await (await get(`/admin/people/${pid}/erase`, me)).text();
  assert.match(check, /Delete Ida H\. everywhere\?/);
  assert.match(check, /Apps told to delete their copy: dino/);
  // Without the tick nothing happens.
  assert.equal((await post(`/admin/people/${pid}/erase`, me)).status, 303);
  assert.ok(await one(`select 1 from person where id = $1`, [pid]));
  const done = await post(`/admin/people/${pid}/erase`, me, { sure: "yes" });
  assert.equal(done.status, 200);
  assert.ok(!(await one(`select 1 from person where id = $1`, [pid])));
  const feed = await one(`select change, reason, apps from account_change where person_id = $1 order by id desc limit 1`, [pid]);
  assert.deepEqual(feed, { change: "removed", reason: "rights_request", apps: ["dino"] });
});

test("the Retention page lists every job and says it is only a preview", async () => {
  const me = await session(await account({ admin: true }));
  const res = await get("/admin/retention", me);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /preview/);
  for (const j of ["Activity events", "Audit log", "Pupils and staff who left their school", "Logins with no sign-in", "Billing records", "School agreements and accepted terms"]) {
    assert.match(html, new RegExp(j));
  }
  assert.match(html, /href="\/admin\/retention"/, "in the left menu");
});
