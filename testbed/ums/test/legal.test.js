// Terms and Privacy Statement: the documents render, and acceptance is recorded
// with the versions the person ticked. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { schoolFlowsOn } from "./flows.mjs";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const lg = await import("../src/legal.js");
const su = await import("../src/signup.js");
const inv = await import("../src/invitations.js");

let n = 0;
const user = () => ({ sub: randomUUID(), email: `lg${++n}-${Date.now()}@example.test`, email_verified: true, given_name: "Sam", family_name: "Lee" });

before(async () => { await migrate({ log: () => {} }); await schoolFlowsOn(pool); });

/** A new teacher's sign-up from a verified school's invitation (the only way in since Dec 5). */
async function invitedSignup(extra = {}) {
  const g = (await pool.query(`insert into "group" (kind, name, country_code) values ('school', $1, 'SA') returning id`, [`Lg school ${++n}`])).rows[0].id;
  const school = (await pool.query(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning id`,
    [g, `Lg School ${n}`, `lg-${n}-${Date.now()}`])).rows[0].id;
  await pool.query(`insert into subscription (group_id, plan_code, status, source) values ($1,'free','active','default')`, [g]);
  const u = user();
  const made = await tx((db) => inv.createInvitation(db, { schoolId: school, email: u.email }));
  return tx((db) => su.completeSignup(db, { session: { kind: "teacher", app_code: "material-shop", country_code: "SA", invitation_id: made.invitation.id, ...extra }, user: u }));
}
after(async () => { await pool.end(); });

test("both documents load with a title and a version, and render to HTML", () => {
  for (const d of lg.DOCS) {
    const doc = lg.legalDoc(d);
    assert.ok(doc.title);
    assert.match(doc.version, /^[\w.-]+$/);
    assert.match(doc.html, /<h2 id="/);
    assert.doesNotMatch(doc.html, /<script/i);
  }
  assert.match(lg.legalDoc("privacy").html, /<table>/);
});

test("markdown renderer escapes HTML and handles lists, bullets and bold", () => {
  const html = lg.renderMarkdown("## A <b>\n\n1. one **two**\n   - sub\n2. three\n\nPlain <i>text</i>.");
  assert.equal(html, '<h2 id="a-b">A &lt;b&gt;</h2>\n<ol><li>one <strong>two</strong><ul><li>sub</li></ul></li><li>three</li></ol>\n<p>Plain &lt;i&gt;text&lt;/i&gt;.</p>');
});

test("the agree box carries the current versions and parses back", () => {
  const v = lg.currentVersions();
  const m = /value="([^"]+)"/.exec(lg.agreeBox());
  assert.deepEqual(lg.parseAgree(m[1].replace(/&quot;/g, '"')), v);
  assert.equal(lg.parseAgree(undefined), null);
  assert.equal(lg.parseAgree("on"), null);
  assert.equal(lg.parseAgree("terms:x;privacy:<script>"), null);
});

test("invited teacher sign-up records the ticked versions; a new version needs a new yes", async () => {
  const versions = lg.currentVersions();
  const r = await invitedSignup({ legal_versions: versions, client_ip: "10.0.0.1" });
  const rows = (await pool.query(`select document, version, context, via from legal_acceptance where account_id = $1 order by document`, [r.account_id])).rows;
  assert.deepEqual(rows, [
    { document: "privacy", version: versions.privacy, context: "school_invitation", via: "material-shop" },
    { document: "terms", version: versions.terms, context: "school_invitation", via: "material-shop" },
  ]);
  let st = await lg.acceptanceStatus(pool, r.account_id);
  assert.equal(st.applies, true);
  assert.equal(st.needs_acceptance, false);
  assert.equal(st.terms.accepted_version, versions.terms);

  // Records can't be edited or deleted (rule 25, migration 032).
  await assert.rejects(pool.query(`delete from legal_acceptance where account_id = $1 and document = 'terms'`, [r.account_id]), /kept until 6 years/);
  await assert.rejects(pool.query(`update legal_acceptance set version = 'x' where account_id = $1`, [r.account_id]), /cannot be edited/);

  // An old version on record: the teacher must accept again.
  const old = await invitedSignup({ legal_versions: { terms: "old-1", privacy: versions.privacy } });
  st = await lg.acceptanceStatus(pool, old.account_id);
  assert.equal(st.needs_acceptance, true);

  // Accepting the same version twice keeps one row.
  await tx((db) => lg.recordAcceptance(db, { accountId: old.account_id, versions, context: "app_prompt" }));
  await tx((db) => lg.recordAcceptance(db, { accountId: old.account_id, versions, context: "app_prompt" }));
  const count = (await pool.query(`select count(*)::int n from legal_acceptance where account_id = $1 and version = $2 and document = 'terms'`, [old.account_id, versions.terms])).rows[0].n;
  assert.equal(count, 1);
  assert.equal((await lg.acceptanceStatus(pool, old.account_id)).needs_acceptance, false);
  const audits = (await pool.query(`select count(*)::int n from audit_log where target_id = $1 and action = 'legal.accept'`, [old.account_id])).rows[0].n;
  assert.equal(audits, 2);
});

test("a sign-up with no ticked box records nothing", async () => {
  const r = await invitedSignup();
  const c = (await pool.query(`select count(*)::int n from legal_acceptance where account_id = $1`, [r.account_id])).rows[0].n;
  assert.equal(c, 0);
  assert.equal((await lg.acceptanceStatus(pool, r.account_id)).needs_acceptance, true);
});

test("Report a concern: a public page in plain words, linked from every page's footer", async () => {
  const { default: express } = await import("express");
  const { legalRoutes } = await import("../src/legal.js");
  const app = express();
  app.use(legalRoutes);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/concern`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Report a concern/);
    assert.match(html, /mailto:privacy@mr-salih\.org/);
    assert.match(html, /Tell your teacher/);
    assert.match(html, /delete its copy/);
    assert.match(await (await fetch(`${base}/`)).text(), /href="\/concern"/);
  } finally {
    server.close();
  }
});

test("the page footer: UMS_FOOTER_TEXT when set, else this installation's own country", async () => {
  const { _setInstallation } = await import("../src/installation.js");
  const uk = { UMS_INSTALLATION: "uk" };
  const was = _setInstallation({});
  try {
    assert.match(lg.footer(), /<span>mr-salih\.org · data kept in Saudi Arabia<\/span>/);
    // Docker Compose passes an unset setting as "".
    _setInstallation({ ...uk, UMS_FOOTER_TEXT: "" });
    assert.match(lg.footer(), /<span>mr-salih\.org · data kept in the United Kingdom<\/span>/);
    assert.doesNotMatch(lg.footer(), /Saudi/);
    _setInstallation({ ...uk, UMS_FOOTER_TEXT: " Kept safe & <b>sound</b> " });
    assert.match(lg.footer(), /<span>Kept safe &amp; &lt;b&gt;sound&lt;\/b&gt;<\/span>/);
    assert.doesNotMatch(lg.footer(), /data kept in/);
    assert.match(lg.footer(), /href="\/legal\/privacy"/);
  } finally {
    _setInstallation(was);
  }
});
