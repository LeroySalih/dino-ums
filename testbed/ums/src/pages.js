// Static information pages served by UMS (no sign-in needed).
//   /sign-up-flows  diagrams of the agreed sign-up and account flows (Dec 5 2026)
// The HTML lives in ../pages/. It uses the Geist font from /signup/assets/fonts
// and loads nothing from other sites.
import express from "express";
import { readFileSync } from "node:fs";

const page = (name) => readFileSync(new URL(`../pages/${name}.html`, import.meta.url), "utf8");
const flows = page("sign-up-flows");

export const pages = express.Router();

pages.get("/sign-up-flows", (_req, res) => {
  res
    .set("Content-Security-Policy", "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'")
    .set("Cache-Control", "public, max-age=300")
    .type("html")
    .send(flows);
});
