// End-to-end check of the admin connector against a running testbed
// (Keycloak :8080, UMS :4000, this server :4100, after import:dino and seed:extra).
//
//   node test/e2e.js
//
// 1. Signs in the way Claude does: discovery from a 401, authorization code
//    with PKCE S256 and the RFC 8707 resource parameter, in a real browser.
// 2. Calls every tool as Leroy (platform admin), writes included.
// 3. Checks that no result holds an email, username or full family name.
// 4. Checks that a non-admin, and a token for another client, are refused.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MCP = process.env.MCP_URL ?? "http://localhost:4100/mcp";
const UMS = process.env.UMS_URL ?? "http://localhost:4000";
const CLIENT_ID = "claude-ums-mcp";
const CLIENT_SECRET = process.env.MCP_CLIENT_SECRET ?? "claude-ums-mcp-dev-secret";
const REDIRECT = "http://localhost:6274/oauth/callback";
const b64url = (b) => b.toString("base64url");

let failures = 0;
async function step(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// --- discovery, as Claude does it ------------------------------------------------
async function discover() {
  const r = await fetch(MCP, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  const meta = /resource_metadata="([^"]+)"/.exec(r.headers.get("www-authenticate"))[1];
  const prm = await (await fetch(meta)).json();
  assert.equal(prm.resource, MCP);
  const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/openid-configuration`)).json();
  assert.ok(as.code_challenge_methods_supported.includes("S256"));
  return as;
}

/** Authorization code + PKCE + resource, signing in through Keycloak's real login page. */
async function signIn(as, username, password) {
  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require("playwright"); } catch { playwright = require("/opt/node22/lib/node_modules/playwright"); }
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(12));
  const url = new URL(as.authorization_endpoint);
  Object.entries({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: "openid offline_access",
    code_challenge: challenge, code_challenge_method: "S256", state, resource: MCP }).forEach(([k, v]) => url.searchParams.set(k, v));
  // Stands in for Claude's callback.
  let code = null;
  const cb = createServer((req, res) => { code = new URL(req.url, REDIRECT).searchParams.get("code"); res.end("done"); });
  await new Promise((r) => cb.listen(new URL(REDIRECT).port, "127.0.0.1", r));
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url.href);
    await page.fill("#username", username);
    await page.fill("#password", password);
    await page.click("#kc-login");
    await page.waitForURL(`${REDIRECT}**`);
    assert.ok(code, "no code");
    const res = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier,
        client_id: CLIENT_ID, client_secret: CLIENT_SECRET, resource: MCP }) });
    const tok = await res.json();
    assert.ok(tok.access_token, JSON.stringify(tok));
    return tok;
  } finally {
    await browser.close();
    cb.close();
  }
}

async function connect(token) {
  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

const allText = [];
async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text).join("\n");
  allText.push(text);
  if (r.isError) throw Object.assign(new Error(`${name}: ${text}`), { toolError: true, text });
  return JSON.parse(text);
}

console.log("UMS admin MCP e2e");
const as = await discover();
console.log("  ok   discovery: 401 -> resource metadata -> Keycloak");

const leroy = await signIn(as, "leroy@westfield.test", "Dino-test-1");
const claims = JSON.parse(Buffer.from(leroy.access_token.split(".")[1], "base64url"));
await step("token: audience is the MCP URL, no name or email claims", () => {
  assert.ok([].concat(claims.aud).includes(MCP));
  assert.equal(claims.email, undefined);
  assert.equal(claims.name, undefined);
  assert.ok(leroy.refresh_token, "refresh token");
});

const c = await connect(leroy.access_token);
const { tools } = await c.listTools();
await step(`tools/list: ${tools.length} tools, all annotated`, () => {
  assert.ok(tools.length >= 25);
  for (const t of tools) assert.ok(t.annotations && typeof t.annotations.readOnlyHint === "boolean", t.name);
});

let ids = {};
await step("ums_overview", async () => {
  const o = await call(c, "ums_overview");
  assert.ok(o.people_active > 20);
});
await step("list_groups / get_group (solo group shown by label)", async () => {
  const { groups } = await call(c, "list_groups");
  const solo = groups.find((g) => g.kind === "solo_teacher");
  assert.equal(solo.name, "Solo teacher: Sam T.");
  ids.westfieldGroup = groups.find((g) => g.kind === "school").id;
  ids.alnoorGroup = groups.find((g) => g.kind === "organisation").id;
  const g = await call(c, "get_group", { group_id: ids.alnoorGroup });
  assert.equal(g.schools.length, 2);
  assert.ok(g.group_admins.every((a) => /^\S+ [A-Z]\.$/.test(a.name)), JSON.stringify(g.group_admins));
});
await step("create_school (standalone) -> list_schools unverified -> set_school_verification", async () => {
  const s = await call(c, "create_school", { name: "Test Academy Dammam", short_code: `test-dammam-${Date.now() % 100000}`, country_code: "SA",
    website: "https://test-academy.example", email_domain: "test-academy.example", city: "Dammam" });
  assert.equal(s.created_group, true);
  ids.newSchool = s.school.id;
  const { schools } = await call(c, "list_schools", { verification: "unverified" });
  assert.ok(schools.some((x) => x.id === ids.newSchool));
  const v = await call(c, "set_school_verification", { school_id: ids.newSchool, decision: "verified", note: "website + domain email checked" });
  assert.equal(v.school.verification, "verified");
});
await step("create_class / update_class / list_classes", async () => {
  const k = await call(c, "create_class", { school_id: ids.newSchool, name: "Year 8 Design", code: "8D", year_group: 8, academic_year: 2026 });
  const u = await call(c, "update_class", { class_id: k.class.id, status: "archived" });
  assert.equal(u.class.status, "archived");
  const { classes } = await call(c, "list_classes", { group_id: ids.westfieldGroup });
  assert.ok(classes.length > 0);
  ids.westClass = classes.find((x) => x.pupils > 0).id;
});
await step("list_people / get_person: short names only", async () => {
  const { people } = await call(c, "list_people", { class_id: ids.westClass, role: "pupil" });
  assert.ok(people.length > 0);
  for (const p of people) assert.match(p.name, /^\S+( [A-Z]\.)?$/);
  ids.pupil = people[0].person_id;
  const p = await call(c, "get_person", { person_id: ids.pupil });
  assert.ok(p.memberships.length > 0);
  const { people: staff } = await call(c, "list_people", { group_id: ids.westfieldGroup, role: "teacher" });
  ids.teacher = staff[0].person_id;
});
await step("remove_class_member / add_class_member", async () => {
  await call(c, "remove_class_member", { class_id: ids.westClass, person_id: ids.pupil, role: "pupil" });
  await call(c, "add_class_member", { class_id: ids.westClass, person_id: ids.pupil, role: "pupil" });
});
await step("list_memberships / change_membership (suspend, reinstate)", async () => {
  const p = await call(c, "get_person", { person_id: ids.teacher });
  const m = p.memberships.find((x) => x.status === "active");
  assert.equal((await call(c, "change_membership", { membership_id: m.membership_id, action: "suspend" })).membership.status, "suspended");
  assert.equal((await call(c, "change_membership", { membership_id: m.membership_id, action: "reinstate" })).membership.status, "active");
  await call(c, "list_memberships", { status: "active", role: "teacher" });
  ids.teacherAccount = p.person.account_id;
});
await step("change_membership refuses a bad move", async () => {
  const p = await call(c, "get_person", { person_id: ids.teacher });
  const m = p.memberships.find((x) => x.status === "active");
  await assert.rejects(call(c, "change_membership", { membership_id: m.membership_id, action: "approve" }), /409/);
});
await step("list_guardianships / set_guardianship_status / link_guardian", async () => {
  const { guardianships } = await call(c, "list_guardianships", { group_id: ids.westfieldGroup, status: "active" });
  assert.ok(guardianships.length > 0);
  const g = guardianships[0];
  assert.equal((await call(c, "set_guardianship_status", { guardianship_id: g.guardianship_id, status: "revoked" })).guardianship.status, "revoked");
  assert.equal((await call(c, "link_guardian", { guardian_person_id: g.guardian_person_id, pupil_person_id: g.pupil_person_id, relationship: "guardian" })).guardianship.status, "active");
});
await step("set_account_status suspends in Keycloak too, then reactivates", async () => {
  await call(c, "set_account_status", { account_id: ids.teacherAccount, status: "suspended" });
  await call(c, "set_account_status", { account_id: ids.teacherAccount, status: "active" });
});
await step("remove_person previews without confirm and changes nothing", async () => {
  const r = await call(c, "remove_person", { person_id: ids.pupil });
  assert.equal(r.dry_run, true);
  assert.equal(r.group.action, "keep");
  assert.equal(r._keycloakSub, undefined);
  assert.equal((await call(c, "get_person", { person_id: ids.pupil })).person.status, "active");
});
await step("list_plans / set_group_plan", async () => {
  const { plans } = await call(c, "list_plans");
  assert.ok(plans.some((p) => p.code === "school"));
  const s = await call(c, "set_group_plan", { group_id: ids.westfieldGroup, plan_code: "school" });
  assert.equal(s.subscription.plan_code, "school");
});
await step("activity_summary (no people in it)", async () => {
  const a = await call(c, "activity_summary", { group_id: ids.westfieldGroup, from: "2020-01-01" });
  assert.ok(a.events > 0);
  assert.equal(JSON.stringify(a).includes("person_id"), false);
});
await step("audit_log shows the admin writes, as platform_admin via ums-admin", async () => {
  const { entries } = await call(c, "audit_log", { action: "admin.", limit: 100 });
  const w = entries.filter((e) => e.action === "admin.school.verify");
  assert.ok(w.length > 0);
  assert.equal(w[0].capacity, "platform_admin");
  assert.equal(w[0].via_app, "ums-admin");
  assert.equal(w[0].actor_account_id !== null, true);
  assert.equal(entries[0].before, undefined);
  const reads = await call(c, "audit_log", { action: "admin.read", include_reads: true, limit: 5 });
  assert.ok(reads.entries.length > 0);
});
await step("migration_status", async () => {
  const m = await call(c, "migration_status");
  assert.ok(m.schema_migrations.some((x) => x.name === "002_admin.sql"));
  assert.ok(m.import_runs.length > 0);
});
await step("bad input comes back as a tool error, not a crash", async () => {
  await assert.rejects(call(c, "list_people", {}), /group_id, school_id or class_id/);
});

// --- nothing beyond short names reached the client -------------------------------
await step("no emails, usernames or family names in any result", async () => {
  const blob = allText.join("\n");
  assert.equal(/[\w.+-]+@[\w-]+\.[\w.-]+/.test(blob), false, "an email address leaked");
  for (const s of ["Haddad", "Salih", "Taylor", "Saeed", "Rahman", "westfield.ya", "alnoor-riyadh.ro01"]) assert.equal(blob.includes(s), false, `${s} leaked`);
});

// --- refusals ----------------------------------------------------------------------
await step("a non-admin can sign in but every tool is refused (and audited)", async () => {
  const noor = await signIn(as, "noor.haddad@westfield.test", "Dino-test-1");
  const n = await connect(noor.access_token);
  await assert.rejects(call(n, "ums_overview"), /403/);
  const { entries } = await call(c, "audit_log", { action: "admin.auth", outcome: "refused", limit: 5 });
  assert.ok(entries.length > 0);
  await n.close();
});
await step("UMS admin API refuses a token without the MCP audience", async () => {
  const r = await fetch(`${UMS}/v1/admin/overview`, { headers: { authorization: `Bearer ${leroy.id_token}` } });
  assert.equal(r.status, 401);
});
await step("MCP refuses a garbage token with 401 + resource_metadata", async () => {
  const r = await fetch(MCP, { method: "POST", headers: { authorization: "Bearer x.y.z", "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /invalid_token/);
});

await c.close();
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
