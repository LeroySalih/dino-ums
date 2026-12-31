// Asks Caddy for UMS's and sign-in's pages five times a second while a server is updated or restored, for
// scripts/release-test/upgrade.sh, and ends (SIGTERM) with what it saw. Until UMS and Keycloak are ready a visitor may
// get an error only: an empty 502, or Keycloak's own "Bootstrap in progress". Keycloak's admin pages are never shown.
//   MAX_DOWN: for how many seconds Caddy may not answer at all; without it, that is not counted.
//   STILL: nothing is updated or restored yet, so every page must be there each time.
import https from "node:https";

const UMS = "ums.release-test.invalid", AUTH = "auth.release-test.invalid";
const NOT_READY = (a) => a.status === 502 && a.body === "";
const BOOTSTRAP = (a) => a.status === 503 && /^Bootstrap in progress\. Retry in \d+ seconds\.$/.test(a.body.trim());
const PAGES = [
  { host: UMS, path: "/health", ready: (a) => a.status === 200 && JSON.parse(a.body).ok === true },
  { host: UMS, path: "/", ready: (a) => a.status === 200 },
  { host: UMS, path: "/admin", ready: (a) => a.status === 303 },
  { host: UMS, path: "/mcp", ready: (a) => a.status === 401 },
  { host: AUTH, path: "/realms/mrsalih", ready: (a) => a.status === 200 && JSON.parse(a.body).realm === "mrsalih", wait: BOOTSTRAP },
  { host: AUTH, path: "/realms/master", always: 404 },
  { host: AUTH, path: "/admin/", always: 404 },
].map((p) => ({ ...p, errors: 0, shown: 0, last: "" }));

const get = ({ host, path }) => new Promise((done) => {
  const r = https.get({ host: "caddy", servername: host, path, headers: { host }, rejectUnauthorized: false, agent: false, timeout: 10_000 }, (res) => {
    let body = ""; res.setEncoding("utf8"); res.on("data", (d) => { body += d; }).on("end", () => done({ status: res.statusCode, body })).on("error", () => done(null));
  });
  r.on("timeout", () => r.destroy()).on("error", () => done(null));
});

let stop = false, down = 0, longest = 0, downSince = 0, first = false, told = false;
const wrong = [];
process.on("SIGTERM", () => { stop = true; });
while (!stop) {
  const answers = await Promise.all(PAGES.map(get)), now = Date.now();
  if (answers.every((a) => a === null)) { downSince ||= now; longest = Math.max(longest, now - downSince); down++; }
  else { downSince = 0; first = true; }
  PAGES.forEach((p, i) => {
    const a = answers[i];
    if (!a) return;
    if (p.always ? a.status === p.always && a.body === "" : p.ready(a)) { p.shown++; p.last = "ready"; }
    else if (!p.always && (NOT_READY(a) || p.wait?.(a))) { p.errors++; p.last = "error"; }
    else wrong.push(`${p.host}${p.path}: ${a.status} ${a.body.slice(0, 200)}`);
  });
  if (!told && PAGES.every((p) => p.last === "ready")) { told = true; console.log("    everything is ready"); }
  await new Promise((r) => setTimeout(r, 200));
}
for (const p of PAGES) console.log(`    ${p.host}${p.path}: ${p.errors} times an error, then ${p.shown} times ${p.always ?? "the page"}`);
console.log(`    Caddy did not answer for at most ${(longest / 1000).toFixed(1)} seconds`);
if (!first) wrong.push("Caddy never answered");
for (const p of PAGES) if (p.last !== "ready") wrong.push(`${p.host}${p.path} is not ready at the end`);
if (process.env.MAX_DOWN && longest > Number(process.env.MAX_DOWN) * 1000) wrong.push("Caddy, and so every site on the server, was down for too long");
if (process.env.STILL) { for (const p of PAGES) if (p.errors || p.shown < 20) wrong.push(`${p.host}${p.path} was not there all the time`); }
else if (process.env.MAX_DOWN && !PAGES[0].errors) wrong.push("the test itself: UMS was never asked for before it was ready");
for (const w of new Set(wrong)) console.error(`FAILED  ${w}`);
process.exit(wrong.length ? 1 : 0);
