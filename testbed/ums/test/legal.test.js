// Terms and Privacy Statement: the documents render, and acceptance is recorded
// with the versions the person ticked. Against a throwaway *_test database.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool, tx } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const lg = await import("../src/legal.js");
const su = await import("../src/signup.js");

let n = 0;
const user = () => ({ sub: randomUUID(), email: `lg${++n}-${Date.now()}@example.test`, email_verified: true, given_name: "Sam", family_name: "Lee" });

before(async () => { await migrate({ log: () => {} }); });
after(async () => { await pool.end(); });

test("both documents load with a title and a version, and render to HTML", () => {
  for (const d of lg.DOCS) {
    assert.ok(lg.legal[d].title);
    assert.match(lg.legal[d].version, /^[\w.-]+$/);
    assert.match(lg.legal[d].html, /<h2 id="/);
    assert.doesNotMatch(lg.legal[d].html, /<script/i);
  }
  assert.match(lg.legal.privacy.html, /<table>/);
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

test("teacher sign-up records the ticked versions; a new version needs a new yes", async () => {
  const versions = lg.currentVersions();
  const r = await tx((db) => su.completeSignup(db, {
    session: { kind: "teacher", app_code: "material-shop", country_code: "SA", legal_versions: versions, client_ip: "10.0.0.1" }, user: user() }));
  const rows = (await pool.query(`select document, version, context, via from legal_acceptance where account_id = $1 order by document`, [r.account_id])).rows;
  assert.deepEqual(rows, [
    { document: "privacy", version: versions.privacy, context: "teacher_signup", via: "material-shop" },
    { document: "terms", version: versions.terms, context: "teacher_signup", via: "material-shop" },
  ]);
  let st = await lg.acceptanceStatus(pool, r.account_id);
  assert.equal(st.applies, true);
  assert.equal(st.needs_acceptance, false);
  assert.equal(st.terms.accepted_version, versions.terms);

  // An old version on record: the teacher must accept again.
  await pool.query(`delete from legal_acceptance where account_id = $1 and document = 'terms'`, [r.account_id]);
  await tx((db) => lg.recordAcceptance(db, { accountId: r.account_id, versions: { terms: "old-1" }, context: "teacher_signup" }));
  st = await lg.acceptanceStatus(pool, r.account_id);
  assert.equal(st.needs_acceptance, true);

  // Accepting the same version twice keeps one row.
  await tx((db) => lg.recordAcceptance(db, { accountId: r.account_id, versions, context: "app_prompt" }));
  await tx((db) => lg.recordAcceptance(db, { accountId: r.account_id, versions, context: "app_prompt" }));
  const count = (await pool.query(`select count(*)::int n from legal_acceptance where account_id = $1 and version = $2 and document = 'terms'`, [r.account_id, versions.terms])).rows[0].n;
  assert.equal(count, 1);
  assert.equal((await lg.acceptanceStatus(pool, r.account_id)).needs_acceptance, false);
  const audits = (await pool.query(`select count(*)::int n from audit_log where target_id = $1 and action = 'legal.accept'`, [r.account_id])).rows[0].n;
  assert.equal(audits, 3);
});

test("a sign-up with no ticked box records nothing", async () => {
  const r = await tx((db) => su.completeSignup(db, { session: { kind: "teacher", app_code: null, country_code: "SA" }, user: user() }));
  const c = (await pool.query(`select count(*)::int n from legal_acceptance where account_id = $1`, [r.account_id])).rows[0].n;
  assert.equal(c, 0);
  assert.equal((await lg.acceptanceStatus(pool, r.account_id)).needs_acceptance, true);
});
