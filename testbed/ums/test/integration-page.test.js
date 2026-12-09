// The /docs/integration page points to the app integration guide on GitHub,
// and the home page links to it. Needs no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { readdirSync } from "node:fs";

const { legalRoutes, GUIDE_URL } = await import("../src/legal.js");

async function get(path) {
  const server = express().use(legalRoutes).listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: "manual" });
    return { res, html: await res.text() };
  } finally { server.close(); }
}

test("GET /docs/integration links to the guide and to every file in docs/integration", async () => {
  const { res, html } = await get("/docs/integration");
  assert.equal(res.status, 200);
  assert.match(html, /<title>App integration guide · mr-salih.org<\/title>/);
  assert.ok(html.includes(`href="${GUIDE_URL}"`));
  const files = readdirSync(new URL("../../../docs/integration/", import.meta.url)).filter((f) => f.endsWith(".md"));
  assert.ok(files.length >= 8);
  for (const f of files) assert.ok(html.includes(`/blob/main/docs/integration/${f}"`), `missing link to ${f}`);
});

test("/docs redirects to the guide page, and the home page links to it", async () => {
  const r = await get("/docs");
  assert.equal(r.res.status, 302);
  assert.equal(r.res.headers.get("location"), "/docs/integration");
  const home = await get("/");
  assert.match(home.html, /href="\/docs\/integration"/);
});
