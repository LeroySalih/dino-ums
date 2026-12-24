// Site admin > What's new (src/whatsnew.js) and the files it lists (whats-new/).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
if (!/_test$/.test(new URL(process.env.UMS_DATABASE_URL).pathname)) throw new Error("UMS_DATABASE_URL must name a *_test database");

const { pool } = await import("../src/db.js");
const { migrate } = await import("../src/migrate.js");
const { siteAdmin } = await import("../src/siteadmin.js");
const { createWebSession } = await import("../src/websession.js");
const { readWhatsNew, whatsNew } = await import("../src/whatsnew.js");

const DIR = new URL("../whats-new/", import.meta.url);
let base, server;

before(async () => {
  await migrate({ log: () => {} });
  const app = express();
  app.use(siteAdmin);
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool.end(); });

async function open(admin) {
  const acc = (await pool.query(`insert into account (keycloak_sub, email, is_platform_admin) values ($1,$2,$3) returning id`,
    [randomUUID(), `new-${randomUUID()}@example.test`, admin])).rows[0];
  let cookie;
  await createWebSession(pool, { cookie: (k, v) => { cookie = `${k}=${v}`; } }, { accountId: acc.id });
  return fetch(`${base}/admin/whats-new`, { headers: { cookie }, redirect: "manual" });
}

test("every What's new file has a dated name and one short plain line", () => {
  const files = readdirSync(DIR);
  assert.ok(files.length > 0);
  for (const f of files) {
    const date = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(-[a-z0-9]+)*\.txt$/.exec(f)?.[1];
    assert.ok(date, `${f}: name it <year-month-day>-<topic>.txt`);
    const day = new Date(`${date}T00:00:00Z`);
    assert.ok(!Number.isNaN(day.getTime()) && day.toISOString().startsWith(date), `${f}: not a real date`);
    const text = readFileSync(new URL(f, DIR), "utf8").trim();
    assert.doesNotMatch(text, /\n/, `${f}: one line only`);
    assert.match(text, /^[A-Z].*\.$/, `${f}: a sentence, with a full stop`);
    assert.ok(text.length <= 200, `${f}: ${text.length} characters, keep it to 200`);
  }
  assert.equal(whatsNew.reduce((n, d) => n + d.lines.length, 0), files.length, "all of them are listed");
});

test("changes are grouped by day, newest first, and badly named files are left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "whats-new-"));
  try {
    for (const [f, t] of [["2026-12-30-b-thing.txt", "B.\n"], ["2026-12-30-a-thing.txt", "A."], ["2027-01-02-later.txt", "Later."], ["notes.md", "Not one."]]) writeFileSync(join(dir, f), t);
    assert.deepEqual(readWhatsNew(pathToFileURL(`${dir}/`)), [{ date: "2027-01-02", lines: ["Later."] }, { date: "2026-12-30", lines: ["A.", "B."] }]);
  } finally { rmSync(dir, { recursive: true }); }
});

test("a site admin opens What's new from the menu and sees the changes by date", async () => {
  const res = await open(true);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<a class="adm-item is-active" href="\/admin\/whats-new" aria-current="page">[^]*?What&#39;s new<\/span>/);
  assert.match(html, /<h2[^>]*>23 December 2026<\/h2>\s*<ul[^>]*>[^]*bottom of UMS pages can be set for each server/);
  assert.ok(html.indexOf("23 December 2026") < html.indexOf("21 December 2026"), "newest first");
});

test("What's new is for site admins only", async () => {
  const res = await open(false);
  assert.equal(res.status, 403);
  assert.doesNotMatch(await res.text(), /bottom of UMS pages/);
});
