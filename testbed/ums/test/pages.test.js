import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { pages } from "../src/pages.js";

test("GET /sign-up-flows serves the flow diagrams page without loading other sites", async () => {
  const app = express().use(pages);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/sign-up-flows`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/html/);
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
    const html = await res.text();
    assert.match(html, /<title>UMS sign-up flows<\/title>/);
    assert.equal((html.match(/<svg /g) || []).length, 5);
    assert.doesNotMatch(html, /https?:\/\/(?!www\.w3\.org)/);
  } finally {
    server.close();
  }
});
