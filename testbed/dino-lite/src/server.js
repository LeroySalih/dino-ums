// DINO-lite: a stand-in for DINO, to try signing in through Keycloak + UMS
// before DINO itself changes. It does what DINO would do after phase 3 of
// docs/design/04-migration-from-dino.md:
//   1. OIDC code + PKCE login at Keycloak (email/password, or pupil card PIN)
//   2. GET /v1/me/groups at UMS; pick a group if there are several
//   3. POST /v1/context at UMS -> context token; verify it with UMS's JWKS
//   4. Use sub (= person_id = DINO's user_id) against its own (fake) DINO data
import express from "express";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, decodeJwt, jwtVerify } from "jose";

const env = (k, d) => process.env[k] ?? d;
const cfg = {
  port: Number(env("PORT", 3000)),
  baseUrl: env("DINO_LITE_URL", "http://localhost:3000"),
  // When served under a path (the UMS preview's /dino), links and redirects get it in front.
  basePath: env("DINO_LITE_BASE_PATH", "").replace(/\/$/, ""),
  kcPublic: env("KC_PUBLIC_URL", "http://localhost:8080"),
  kcInternal: env("KC_INTERNAL_URL", env("KC_PUBLIC_URL", "http://localhost:8080")),
  realm: env("KC_REALM", "mrsalih"),
  clientId: env("KC_CLIENT_ID", "dino-lite"),
  clientSecret: env("KC_CLIENT_SECRET", "dino-lite-dev-secret"),
  umsPublic: env("UMS_PUBLIC_URL", "http://localhost:4000"),
  umsInternal: env("UMS_INTERNAL_URL", env("UMS_PUBLIC_URL", "http://localhost:4000")),
  dinoDb: env("DINO_DATABASE_URL", "postgres://postgres:postgres@localhost:5432/dino"),
};
const oidc = (base) => `${base}/realms/${cfg.realm}/protocol/openid-connect`;
const umsJwks = createRemoteJWKSet(new URL(`${cfg.umsInternal}/.well-known/jwks.json`));
const dino = new pg.Pool({ connectionString: cfg.dinoDb });

// --- sessions (in memory: restart = sign out) ------------------------------
const sessions = new Map();
const b64url = (buf) => buf.toString("base64url");
function session(req, res) {
  const sid = /(?:^|;\s*)dl_sid=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (sid && sessions.has(sid)) return sessions.get(sid);
  const id = b64url(randomBytes(18));
  const s = { id };
  sessions.set(id, s);
  res.setHeader("set-cookie", `dl_sid=${id}; HttpOnly; SameSite=Lax; Path=${cfg.basePath || "/"}`);
  return s;
}

// --- UMS calls -------------------------------------------------------------
async function ums(path, token, { method = "GET", body } = {}) {
  const r = await fetch(`${cfg.umsInternal}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.message ?? `UMS ${path}: ${r.status}`), { status: r.status, ums: data });
  return data;
}

async function getContext(s, groupId) {
  const { context_token } = await ums("/v1/context", s.kcAccess, { method: "POST", body: groupId ? { group_id: groupId } : {} });
  const { payload } = await jwtVerify(context_token, umsJwks, { issuer: cfg.umsPublic, audience: "dino", typ: "at+jwt" });
  s.context = context_token;
  s.claims = payload;
  s.groupId = payload.grp;
}

// Sign-up lives in UMS (docs/design/08-sign-up.md): send people there, and
// back to /login afterwards, where Keycloak already has them signed in.
const signupUrl = () => `${cfg.umsPublic}/signup?${new URLSearchParams({ app: cfg.clientId, return_to: `${cfg.baseUrl}/login` })}`;

// --- HTML ------------------------------------------------------------------
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const withBase = (html) => (cfg.basePath ? html.replace(/(href|action)="\/(?!\/)/g, `$1="${cfg.basePath}/`) : html);
const page = (title, body) => withBase(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · DINO-lite</title><style>
:root{--bg:#f7f7f5;--fg:#1d1d1b;--muted:#6b6b66;--card:#fff;--line:#e3e3de;--acc:#2f6f4f}
body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
header{background:var(--acc);color:#fff;padding:12px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header a{color:#fff}main{max-width:960px;margin:0 auto;padding:20px 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px;margin:0 0 16px}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.muted{color:var(--muted)}.btn{display:inline-block;background:var(--acc);color:#fff;border:0;border-radius:6px;padding:8px 14px;text-decoration:none;cursor:pointer;font:inherit}
.btn.alt{background:#fff;color:var(--acc);border:1px solid var(--acc)}code,pre{font:13px ui-monospace,monospace}pre{white-space:pre-wrap;word-break:break-all;background:#f0f0ec;padding:10px;border-radius:6px}
.ok{color:#2f6f4f}.bad{color:#a33}.pill{display:inline-block;border:1px solid var(--line);border-radius:99px;padding:0 8px;margin:0 4px 4px 0;font-size:13px}
input{font:inherit;padding:6px;border:1px solid var(--line);border-radius:4px}
</style></head><body><header><strong>DINO-lite</strong><span>test stand-in for DINO · signs in through Keycloak + UMS</span><span style="flex:1"></span><a href="/">Home</a></header><main>${body}</main></body></html>`);

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => {
  const redirect = res.redirect.bind(res);
  res.redirect = (url) => redirect(cfg.basePath && /^\/(?!\/)/.test(url) ? cfg.basePath + url : url);
  next();
});

app.get("/", async (req, res) => {
  const s = session(req, res);
  if (!s.claims) {
    return res.send(page("Sign in", `<div class="card"><h2>Sign in</h2>
      <p>All three buttons go to Keycloak. The second asks for the pupil card form (school code, pupil ID, PIN), the third for the form of a class without a school (class code, made-up name, PIN).</p>
      <p><a class="btn" href="/login">Sign in with email</a> <a class="btn alt" href="/login?pupil=pin">Pupil card sign-in</a> <a class="btn alt" href="/login?pupil=class">Sign in with a class code</a></p>
      <p>Teacher? Your school invites you by email. <a href="${esc(signupUrl())}">How accounts work</a> <span class="muted">(UMS's sign-up page)</span></p>
      <p>Pupil with a class code? <a href="${esc(`${cfg.umsPublic}/join?${new URLSearchParams({ app: cfg.clientId })}`)}">Join your class</a></p></div>
      <div class="card"><h3>Test logins</h3><p class="muted">See testbed/README.md for the full list. DINO users keep their DINO password (<code>Dino-test-1</code>); Keycloak checks the imported bcrypt hash and re-hashes it on first sign-in.</p></div>`));
  }
  if (s.claims.exp * 1000 < Date.now()) {
    try { await getContext(s, s.groupId); } catch { s.claims = null; return res.redirect("/"); }
  }
  res.send(page("Home", await dashboard(s)));
});

app.get("/login", (req, res) => {
  const s = session(req, res);
  s.state = b64url(randomBytes(16));
  s.verifier = b64url(randomBytes(32));
  s.nonce = b64url(randomBytes(16));
  const u = new URL(`${oidc(cfg.kcPublic)}/auth`);
  u.search = new URLSearchParams({
    client_id: cfg.clientId, response_type: "code", scope: "openid", redirect_uri: `${cfg.baseUrl}/callback`,
    state: s.state, nonce: s.nonce, code_challenge_method: "S256",
    code_challenge: b64url(createHash("sha256").update(s.verifier).digest()),
    ...(["pin", "class"].includes(req.query.pupil) ? { pupil_login: req.query.pupil, prompt: "login" } : {}),
  });
  res.redirect(u.toString());
});

app.get("/callback", async (req, res, next) => {
  try {
    const s = session(req, res);
    if (req.query.error) throw new Error(`Keycloak: ${req.query.error} ${req.query.error_description ?? ""}`);
    if (!s.state || req.query.state !== s.state) throw new Error("state mismatch; start again");
    const r = await fetch(`${oidc(cfg.kcInternal)}/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: req.query.code, redirect_uri: `${cfg.baseUrl}/callback`,
        client_id: cfg.clientId, client_secret: cfg.clientSecret, code_verifier: s.verifier }),
    });
    const tok = await r.json();
    if (!r.ok) throw new Error(`token exchange: ${JSON.stringify(tok)}`);
    if (decodeJwt(tok.id_token).nonce !== s.nonce) throw new Error("nonce mismatch");
    Object.assign(s, { kcAccess: tok.access_token, kcRefresh: tok.refresh_token, idToken: tok.id_token, state: null, verifier: null });
    let groups;
    try {
      ({ groups } = await ums("/v1/me/groups", s.kcAccess));
    } catch (e) {
      // A Keycloak login that never finished UMS sign-up.
      if (e.ums?.error === "signup_required") return res.redirect(signupUrl());
      throw e;
    }
    s.groups = groups;
    if (groups.length === 0) throw Object.assign(new Error("UMS knows this account but it has no active group"), { status: 403 });
    if (groups.length > 1) return res.redirect("/pick-group");
    await getContext(s, groups[0].group_id);
    res.redirect("/");
  } catch (e) { next(e); }
});

app.get("/pick-group", (req, res) => {
  const s = session(req, res);
  if (!s.groups) return res.redirect("/");
  res.send(page("Pick a group", `<div class="card"><h2>Which group?</h2><p>This account has a person in ${s.groups.length} groups. A context token covers one.</p>
    <table><tr><th>Group</th><th>Kind</th><th>Your capacities there</th><th></th></tr>${s.groups.map((g) => `<tr>
    <td>${esc(g.name)}<div class="muted">${g.schools.map((x) => esc(x.name)).join(", ")}</div></td><td>${esc(g.kind)}</td>
    <td>${g.caps.map((c) => `<span class="pill">${esc(c.r)}</span>`).join("")}</td>
    <td><form method="post" action="/pick-group"><input type="hidden" name="group_id" value="${esc(g.group_id)}"><button class="btn">Use</button></form></td></tr>`).join("")}</table></div>`));
});

app.post("/pick-group", async (req, res, next) => {
  try { await getContext(session(req, res), req.body.group_id); res.redirect("/"); } catch (e) { next(e); }
});

app.get("/logout", (req, res) => {
  const s = session(req, res);
  const idt = s.idToken;
  sessions.delete(s.id);
  if (!idt) return res.redirect("/");
  res.redirect(`${oidc(cfg.kcPublic)}/logout?${new URLSearchParams({ id_token_hint: idt, post_logout_redirect_uri: `${cfg.baseUrl}/` })}`);
});

async function dashboard(s) {
  const c = s.claims;
  const me = await ums("/v1/me/person", s.context);
  // What DINO has for this id. person_id must equal DINO's user_id.
  const prof = (await dino.query(`select user_id, first_name, last_name, email, active from profiles where user_id = $1`, [c.sub])).rows[0];
  const subs = prof ? (await dino.query(`select count(*)::int as n from submissions where user_id = $1`, [c.sub])).rows[0].n : 0;
  const parts = [];
  parts.push(`<div class="card"><h2>Hello ${esc(me.given_name ?? "")} ${esc(me.family_name ?? "")}</h2>
    <p>Group: <strong>${esc(me.group_name)}</strong> <span class="muted">(${esc(me.group_kind)})</span>
    ${s.groups?.length > 1 ? ` · <a href="/pick-group">switch group</a>` : ""} · <a href="/logout">sign out</a></p>
    <p>Capacities: ${c.caps.map((x) => `<span class="pill">${esc(x.r)}</span>`).join("") || '<span class="muted">none</span>'}</p></div>`);

  parts.push(`<div class="card"><h3>Does DINO's data line up?</h3>${prof
    ? `<p class="ok">✓ person_id <code>${esc(c.sub)}</code> is DINO user_id for <strong>${esc(prof.first_name)} ${esc(prof.last_name)}</strong> (${esc(prof.email ?? "no email")}${prof.active ? "" : ", inactive in DINO"}). ${subs} DINO submission(s) keyed on it.</p>`
    : `<p class="muted">person_id <code>${esc(c.sub)}</code> is not in DINO's profiles. Expected for people made in UMS (parents, Al Noor, solo teachers).</p>`}</div>`);

  // Classes without a school are looked after on UMS's page, which also makes the PINs.
  const ownClasses = c.data === "no_school";
  if (ownClasses && c.caps.some((x) => x.r === "teacher")) {
    const { classes } = await ums("/v1/me/classes", s.context);
    const back = `app=${encodeURIComponent(cfg.clientId)}&return_to=${encodeURIComponent(`${cfg.baseUrl}/`)}`;
    parts.push(`<div class="card"><h3>Your classes</h3>${classes.length ? `<table><tr><th>Class</th><th>Class code</th><th>Deleted if not used by</th><th></th></tr>${classes.map((x) => `<tr><td>${esc(x.name)}</td><td><code>${esc(x.code)}</code></td><td>${esc(x.delete_on.split("-").reverse().join("-"))}</td><td><a href="/classes/${esc(x.id)}">roster</a> · <a href="${esc(`${x.manage_url}?${back}`)}">look after the class</a></td></tr>`).join("")}</table>` : '<p class="muted">None.</p>'}
      <p><a class="btn" href="${esc(`${cfg.umsPublic}/account/classes?${back}`)}">Make a class</a></p></div>`);
  }
  for (const cap of ownClasses ? [] : c.caps) {
    if (cap.r === "teacher" || cap.r === "school_admin") {
      const { classes } = await ums("/v1/me/classes", s.context);
      const mine = classes.filter((x) => x.role === "teacher");
      parts.push(`<div class="card"><h3>Classes you teach</h3>${mine.length ? `<table><tr><th>Code (DINO group_id)</th><th>Name</th><th>School</th><th>Join code</th><th>Join link</th><th></th></tr>${mine.map((x) => `<tr><td><code>${esc(x.code ?? "")}</code></td><td>${esc(x.name)}</td><td>${esc(x.school_name)}</td><td><code>${esc(x.join_code ?? "")}</code></td><td>${x.join_url ? `<a href="${esc(x.join_url)}?app=${esc(cfg.clientId)}&return_to=${esc(encodeURIComponent(`${cfg.baseUrl}/login`))}">${esc(x.join_url)}</a>` : ""}</td><td><a href="/classes/${esc(x.id)}">roster</a></td></tr>`).join("")}</table>` : '<p class="muted">None.</p>'}
        ${c.caps.some((x) => x.r === "school_admin") ? `<form method="post" action="/classes" style="margin-top:12px"><input name="name" placeholder="New class name" required>
        <button class="btn">Make class</button></form>` : '<p class="muted">Your school admin makes classes in UMS.</p>'}</div>`);
      break;
    }
  }
  if (c.caps.some((x) => x.r === "year_leader")) {
    const { classes } = await ums("/v1/me/year-classes", s.context);
    parts.push(`<div class="card"><h3>Classes in the years you lead</h3>${classes.length ? `<ul>${classes.map((x) => `<li><a href="/classes/${esc(x.id)}">${esc(x.code ?? x.name)}</a> <span class="muted">Year ${esc(x.year_group)}</span></li>`).join("")}</ul>` : '<p class="muted">None.</p>'}</div>`);
  }
  if (c.caps.some((x) => x.r === "pupil")) {
    const { classes } = await ums("/v1/me/classes", s.context);
    parts.push(`<div class="card"><h3>Your classes</h3><ul>${classes.filter((x) => x.role === "pupil").map((x) => `<li><code>${esc(x.code)}</code> ${esc(x.subject ?? "")}</li>`).join("")}</ul>${await ownFields(s, c.sub)}</div>`);
  }
  if (!ownClasses && !c.caps.some((x) => x.r === "teacher" || x.r === "school_admin")) {
    parts.push(`<div class="card"><h3>Join a class</h3><form method="post" action="/join"><input name="join_code" placeholder="Code from your teacher" required> <button class="btn">Join</button></form>${s.flash ?? ""}</div>`);
    s.flash = null;
  }
  if (c.caps.some((x) => x.r === "guardian")) {
    const { children } = await ums("/v1/me/children", s.context);
    const details = new Map();
    for (const k of children) details.set(k.person_id, await ownFields(s, k.person_id));
    parts.push(`<div class="card"><h3>Your children</h3><table><tr><th>Name</th><th>Relationship</th><th>Classes</th><th>From the school</th></tr>${children.map((k) => `<tr><td>${esc(k.given_name)} ${esc(k.family_name)}</td><td>${esc(k.relationship)}</td><td>${k.classes.map((x) => `<code>${esc(x.code)}</code>`).join(" ")}</td><td>${details.get(k.person_id)}</td></tr>`).join("")}</table></div>`);
  }
  parts.push(`<details class="card"><summary>Context token claims (from UMS)</summary><pre>${esc(JSON.stringify(c, null, 2))}</pre></details>`);
  return parts.join("");
}

app.get("/classes/:id", async (req, res, next) => {
  try {
    const s = session(req, res);
    if (!s.context) return res.redirect("/");
    const r = await ums(`/v1/classes/${encodeURIComponent(req.params.id)}/members`, s.context);
    const { requests } = await ums(`/v1/classes/${encodeURIComponent(req.params.id)}/join-requests`, s.context);
    const flash = (s.flash ?? "") + (requests.length ? `<h3>Waiting to join</h3><table>${requests.map((q) => `<tr><td>${esc(q.given_name)} ${esc(q.family_name ?? "")}</td>
      <td><form method="post" action="/classes/${esc(req.params.id)}/requests/${esc(q.person_id)}/approve"><button class="btn">Let in</button></form></td>
      <td><form method="post" action="/classes/${esc(req.params.id)}/requests/${esc(q.person_id)}/reject"><button class="btn alt">Turn away</button></form></td></tr>`).join("")}</table>` : "");
    s.flash = null;
    res.send(page(r.class.code, `<div class="card"><h2><code>${esc(r.class.code)}</code> ${esc(r.class.name !== r.class.code ? r.class.name : "")}</h2>
      <p class="muted">Allowed as <code>${esc(r.capacity)}</code></p>${flash ?? ""}
      <p class="muted">Pupil data access rules at this school: <strong>${esc(r.access_rules ?? "off")}</strong>. Anything shown as <em>restricted</em> is held back by UMS.</p>
      ${roster(req.params.id, r.members, r.additional_fields, s.claims?.data === "no_school")}</div>
      ${s.claims?.data === "no_school" ? "" : `<div class="card"><h3>Add a pupil with a PIN login</h3><form method="post" action="/classes/${esc(req.params.id)}/pupils">
      <input name="given_name" placeholder="First name" required> <input name="family_name" placeholder="Last name"> <input name="pupil_id" placeholder="Pupil ID (optional)" size="14">
      <button class="btn">Create</button></form></div>`}`));
  } catch (e) { next(e); }
});

// A UMS value: "restricted" is shown as held back, never as the word itself.
const R = "restricted";
const shown = (v) => (v === R ? '<span class="muted"><em>restricted</em></span>' : esc(v ?? ""));
const nameOf = (m) => `${shown(m.given_name)} ${m.family_name && m.family_name !== R ? esc(m.family_name) : m.family_initial && m.family_initial !== R ? `${esc(m.family_initial)}.` : shown(m.family_name)}`;
// Fields UMS keeps that the app can set: this standard one, and the school's own (additional_fields).
const LSP = { key: "learning_support_plan", label: "On Learning Support Plan", kind: "yes_no" };
const valueOf = (f, v) => (v === R ? shown(R) : v == null ? '<span class="muted">not set</span>' : f.kind === "yes_no" ? (v ? "Yes" : "No") : esc(v));
const fieldForm = (classId, personId, f, v) => `<form method="post" action="/classes/${esc(classId)}/fields" style="white-space:nowrap">
        <input type="hidden" name="person_id" value="${esc(personId)}"><input type="hidden" name="field" value="${esc(f.key)}"><input type="hidden" name="kind" value="${esc(f.kind)}">${f.kind === "yes_no"
    ? '<button class="btn alt" name="value" value="true">Yes</button> <button class="btn alt" name="value" value="false">No</button> <button class="btn alt" name="value" value="">Clear</button>'
    : `<input name="value" size="8" aria-label="${esc(f.label)}" value="${esc(v ?? "")}"${f.kind === "number" ? ' type="number" step="any"' : ""}> <button class="btn alt">Save</button>`}</form>`;

function roster(classId, members, additional = [], noSchool = false) {
  const fields = [...(members.some((m) => LSP.key in m) ? [LSP] : []), ...additional];
  return `<div style="overflow-x:auto"><table><tr><th>Name</th><th>Role</th><th>Sign-in</th>${fields.map((f) => `<th>${esc(f.label)}</th>`).join("")}<th></th></tr>${members.map((m) => `<tr><td>${nameOf(m)}</td><td>${esc(m.role)}</td>
      <td>${m.email && m.email !== R ? esc(m.email) : m.username && m.username !== R ? `<code>${esc(m.username)}</code>` : m.role === "pupil" ? shown(m.username ?? m.email) : ""}</td>
      ${fields.map((f) => `<td>${m.role !== "pupil" ? "" : `${valueOf(f, m[f.key])}${m[f.key] === R ? "" : fieldForm(classId, m.person_id, f, m[f.key])}`}</td>`).join("")}
      <td>${!noSchool && m.role === "pupil" && m.username && m.username !== R ? `<form method="post" action="/classes/${esc(classId)}/reset-pin"><input type="hidden" name="person_id" value="${esc(m.person_id)}"><button class="btn alt">Reset PIN</button></form>` : ""}</td></tr>`).join("")}</table></div>`;
}

/** What a pupil sees of themselves, or a parent of their child: the school's additional fields UMS lets them read. */
async function ownFields(s, personId) {
  try {
    const { schools } = await ums(`/v1/persons/${encodeURIComponent(personId)}/fields`, s.context);
    const items = schools.flatMap((x) => x.additional_fields.map((f) => `<li>${esc(f.label)}: ${valueOf(f, x.fields[f.key])}</li>`));
    return items.length ? `<ul>${items.join("")}</ul>` : "";
  } catch (e) {
    if (e.ums) return ""; // nothing opened to them, or the school's rules aren't on
    throw e;
  }
}

/** Sets a pupil's field through UMS; UMS checks the school's rules and its approval for this app. */
app.post("/classes/:id/fields", async (req, res, next) => {
  try {
    const s = session(req, res);
    const raw = String(req.body.value ?? "").trim();
    const value = raw === "" ? null : req.body.kind === "yes_no" ? raw === "true" : req.body.kind === "number" ? Number(raw) : raw;
    try {
      await ums(`/v1/persons/${encodeURIComponent(req.body.person_id)}/fields/${encodeURIComponent(req.body.field)}`, s.context, { method: "PUT", body: { value } });
      s.flash = `<p class="ok">Saved in UMS.</p>`;
    } catch (e) {
      if (!e.ums) throw e;
      s.flash = `<p class="bad">UMS said no: <code>${esc(e.ums.error)}</code> ${esc(e.ums.message ?? "")}</p>`;
    }
    res.redirect(`/classes/${encodeURIComponent(req.params.id)}`);
  } catch (e) { next(e); }
});

app.post("/classes", async (req, res, next) => {
  try {
    const s = session(req, res);
    await ums("/v1/classes", s.context, { method: "POST", body: { name: req.body.name } });
    await getContext(s, s.groupId);   // the new class is in caps from the next token
    res.redirect("/");
  } catch (e) { next(e); }
});

app.post("/join", async (req, res, next) => {
  try {
    const s = session(req, res);
    const r = await ums("/v1/classes/join", s.kcAccess, { method: "POST", body: { join_code: req.body.join_code } });
    ({ groups: s.groups } = await ums("/v1/me/groups", s.kcAccess));
    if (r.status === "active") {
      await getContext(s, r.group_id);   // the class lives in the teacher's group
    } else {
      s.flash = `<p class="ok">Asked to join ${esc(r.class_name)}. Your teacher needs to say yes.</p>`;
    }
    res.redirect("/");
  } catch (e) { next(e); }
});

app.post("/classes/:id/pupils", async (req, res, next) => {
  try {
    const s = session(req, res);
    const r = await ums(`/v1/classes/${encodeURIComponent(req.params.id)}/pupils`, s.context, { method: "POST",
      body: [{ given_name: req.body.given_name, family_name: req.body.family_name || undefined, pupil_id: req.body.pupil_id || undefined }] });
    s.flash = r.pupils.map((p) => `<p class="ok">Created. Card: school code <code>${esc(p.school_code)}</code>, pupil ID <code>${esc(p.pupil_id)}</code>, PIN <code>${esc(p.pin)}</code> (shown once)</p>`).join("");
    res.redirect(`/classes/${encodeURIComponent(req.params.id)}`);
  } catch (e) { next(e); }
});

app.post("/classes/:id/requests/:person/:verb", async (req, res, next) => {
  try {
    const s = session(req, res);
    const verb = req.params.verb === "approve" ? "approve" : "reject";
    await ums(`/v1/classes/${encodeURIComponent(req.params.id)}/join-requests/${encodeURIComponent(req.params.person)}/${verb}`, s.context, { method: "POST" });
    res.redirect(`/classes/${encodeURIComponent(req.params.id)}`);
  } catch (e) { next(e); }
});

app.post("/classes/:id/reset-pin", async (req, res, next) => {
  try {
    const s = session(req, res);
    const r = await ums(`/v1/persons/${encodeURIComponent(req.body.person_id)}/pin`, s.context, { method: "POST" });
    s.flash = `<p class="ok">New PIN for <code>${esc(r.username)}</code>: <code>${esc(r.pin)}</code> (shown once)</p>`;
    res.redirect(`/classes/${encodeURIComponent(req.params.id)}`);
  } catch (e) { next(e); }
});

app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(err.status ?? 500).send(page("Error", `<div class="card"><h2 class="bad">Something went wrong</h2><p>${esc(err.message)}</p>${err.ums ? `<pre>${esc(JSON.stringify(err.ums, null, 2))}</pre>` : ""}<p><a href="/logout">Sign out and start again</a></p></div>`));
});

app.listen(cfg.port, () => console.log(`DINO-lite on ${cfg.baseUrl}`));
