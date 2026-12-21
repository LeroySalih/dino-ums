// The admin-style frame for signed-in pages (Leroy, Dec 19 2026; src/adminshell.js):
// a left menu with only the places the person may go, the open page marked,
// a school's sections listed under it, and the school admin page in sections.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { web } = await import("../src/web.js");
const pn = await import("../src/pupilnotice.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { createWebSession } = await import("../src/websession.js");
const { activeItem, statusBadges } = await import("../src/adminshell.js");

let base, server, n = 0;
const one = async (sql, p) => (await pool.query(sql, p)).rows[0];

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(web);
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

const account = ({ admin = false } = {}) => one(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning *`,
  [randomUUID(), `lay${++n}-${Date.now()}@example.test`, admin]);
async function session(acc) {
  let cookie;
  const { csrf } = await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return { cookie, csrf };
}
/** A school with one class and a person (with their own account) for each role asked for. */
async function school(roles = ["school_admin", "teacher", "pupil"]) {
  const g = (await one(`insert into "group" (kind, name, country_code) values ('school',$1,'SA') returning id`, [`Layout group ${++n}`])).id;
  const s = await one(`insert into school (group_id, name, short_code, country_code, verification) values ($1,$2,$3,'SA','verified') returning *`,
    [g, `Layout School ${n}`, `lay-${n}-${Date.now() % 100000}`]);
  const cls = await one(`insert into class (school_id, group_id, name, code) values ($1,$2,'Design 10A','26-10A') returning *`, [s.id, g]);
  const people = {};
  for (const role of roles) {
    const acc = await account();
    const id = (await one(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,'Lee','Hiddenname') returning id`, [acc.id, g])).id;
    await pool.query(`insert into membership (person_id, school_id, role, status) values ($1,$2,$3,'active')`, [id, s.id, role]);
    people[role] = { account: acc, id };
  }
  return { school: s, cls, people };
}
const get = async (path, who) => fetch(base + path, { headers: { cookie: who.cookie }, redirect: "manual" });
const menuOf = (html) => html.slice(html.indexOf('<aside class="adm-side">'), html.indexOf("</aside>"));
const mainOf = (html) => html.slice(html.indexOf("<main"), html.indexOf("</main>"));

test("the left menu lists only what each person may open", async () => {
  const t = await school();
  const other = await school();

  const adminHtml = await (await get("/account", await session(t.people.school_admin.account))).text();
  const adminMenu = menuOf(adminHtml);
  assert.match(adminMenu, /<nav class="adm-nav" aria-label="Main">/);
  assert.doesNotMatch(adminMenu, /Site admin/, "not a site admin");
  assert.match(adminMenu, new RegExp(`My schools[^]*href="/school/${t.school.id}"[^]*${t.school.name}`));
  assert.doesNotMatch(adminMenu, new RegExp(other.school.name), "only their own school");
  assert.match(adminMenu, /href="\/account\/join-requests"/, "staff see join requests");
  assert.match(adminMenu, /<a class="adm-item is-active" href="\/account" aria-current="page">/);
  assert.match(adminMenu, /href="\/account\/sign-out"/);

  const teacherMenu = menuOf(await (await get("/account", await session(t.people.teacher.account))).text());
  assert.doesNotMatch(teacherMenu, /My schools/, "teachers aren't school admins");
  assert.match(teacherMenu, /Pupils waiting to join/);

  // (A pupil sees the privacy notice first; seen here so /account opens.)
  await pn.markPupilNoticeSeen(pool, t.people.pupil.account.id, await pn.pupilNoticeStatus(pool, t.people.pupil.account.id));
  const pupilMenu = menuOf(await (await get("/account", await session(t.people.pupil.account))).text());
  assert.doesNotMatch(pupilMenu, /My schools|Pupils waiting to join|Site admin/);
  assert.match(pupilMenu, /My account/);

  const site = await session(await account({ admin: true }));
  const siteMenu = menuOf(await (await get("/admin/apps", site)).text());
  assert.match(siteMenu, /Site admin[^]*href="\/admin"[^]*Schools[^]*href="\/admin\/apps"[^]*Apps[^]*href="\/admin\/people"[^]*People[^]*href="\/admin\/audit"[^]*Audit log/);
  assert.match(siteMenu, /<a class="adm-item is-active" href="\/admin\/apps" aria-current="page">/);
  assert.doesNotMatch(siteMenu, /My schools/, "this site admin is in no school");
});

test("a site admin's class and person pages show their school's tabs, with the right one marked", async () => {
  const t = await school();
  const site = await session(await account({ admin: true }));
  const base = `/admin/schools/${t.school.id}`;
  const cls = await (await get(`${base}/classes/${t.cls.id}`, site)).text();
  assert.match(menuOf(cls), new RegExp(`<p class="adm-sub-h">${t.school.name}</p>`));
  assert.match(menuOf(cls), new RegExp(`<a href="${base}\\?tab=classes" aria-current="page" class="is-active">Classes<`));
  assert.match(mainOf(cls), /<dl class="adm-facts">[^]*<dt>Class id<\/dt><dd><code>/);
  const person = await (await get(`${base}/users/${t.people.teacher.id}`, site)).text();
  assert.match(menuOf(person), new RegExp(`<a href="${base}\\?tab=users" aria-current="page" class="is-active">Users<`));
  assert.match(mainOf(person), /<dt>Roles here<\/dt><dd>Teacher<\/dd>/);
  assert.doesNotMatch(person, /Hiddenname/, "names stay first name and family initial");
});

test("the school admin page is in sections: overview first, each part on its own", async () => {
  const t = await school();
  const me = await session(t.people.school_admin.account);
  const page = `/school/${t.school.id}`;
  const overview = await (await get(page, me)).text();
  const menu = menuOf(overview);
  for (const [key, label] of [["overview", "Overview"], ["agreement", "Data agreement"], ["apps", "Apps"], ["pupil-data", "Pupil data"], ["roles", "Roles"], ["export", "Export"]]) {
    assert.match(menu, new RegExp(`<a href="${page}\\?section=${key}"[^>]*>${label}</a>`));
  }
  assert.match(menu, new RegExp(`<a href="${page}\\?section=overview" aria-current="page" class="is-active">Overview<`));
  assert.match(mainOf(overview), /<div class="adm-cards">/);
  assert.match(mainOf(overview), /<p class="adm-badges">[^]*<span class="adm-badge is-good">verified<\/span>/);
  assert.doesNotMatch(mainOf(overview), /<h2 id="roles">/, "roles have their own section");

  const roles = await (await get(`${page}?section=roles`, me)).text();
  assert.match(mainOf(roles), /<h2 id="roles">Roles<\/h2>/);
  assert.doesNotMatch(mainOf(roles), /<h2>Apps<\/h2>/);
  // A "done" message opens the section it belongs to; an unknown section is the overview.
  assert.match(mainOf(await (await get(`${page}?done=apps`, me)).text()), /<h2>Apps<\/h2>[^]*Saved\.|Saved\.[^]*<h2>Apps<\/h2>/);
  assert.match(mainOf(await (await get(`${page}?section=nope`, me)).text()), /<div class="adm-cards">/);
  // No class-limited app switched on: no classes section.
  assert.doesNotMatch(menu, /section=classes/);
});

test("public pages keep the plain frame; a refused site admin page still has the menu", async () => {
  const home = await (await fetch(`${base}/school-check/nothing-here`)).text();
  assert.doesNotMatch(home, /adm-side/);
  const t = await school(["teacher"]);
  const res = await get("/admin", await session(t.people.teacher.account));
  assert.equal(res.status, 403);
  const html = await res.text();
  assert.match(html, /Site admins only/);
  assert.match(menuOf(html), /My account/);
  assert.doesNotMatch(menuOf(html), /Audit log/);
});

test("which menu item a path opens, and status badges", () => {
  assert.equal(activeItem("/admin"), "admin:schools");
  assert.equal(activeItem("/admin/schools/x/users/y?tab=users"), "admin:schools");
  assert.equal(activeItem("/admin/people/abc"), "admin:people");
  assert.equal(activeItem("/school/AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA?section=apps"), "school:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  assert.equal(activeItem("/account/join-requests"), "me:join");
  assert.equal(activeItem("/account?done=x"), "me:account");
  assert.equal(statusBadges("Pilot until 30 June 2027 · verified · no data agreement yet (not needed during the pilot)"),
    `<p class="adm-badges"><span class="adm-badge is-warn">Pilot until 30 June 2027</span><span class="adm-badge is-good">verified</span><span class="adm-badge is-warn">no data agreement yet (not needed during the pilot)</span></p>`);
  assert.match(statusBadges("School-wide · rejected · data agreement ended, data due for deletion"), /is-good">School-wide<[^]*is-bad">rejected<[^]*is-bad">data agreement ended/);
  assert.match(statusBadges("<b>"), /&lt;b&gt;/);
});
