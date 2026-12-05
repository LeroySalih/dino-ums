// UMS testbed API: the slice of docs/design/03-api.md that signing in to an
// app needs, plus class rosters and PIN pupils.
import express from "express";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { pool, query, tx } from "./db.js";
import { migrate } from "./migrate.js";
import { signingKey } from "./keys.js";
import { capsFor, capacityForClass } from "./caps.js";
import { audit, createPinPupil, resetPin } from "./people.js";
import { admin } from "./admin.js";
import { activeSubscriptions, applyPaddleEvent, billingCapacity, createCheckout, currentSubscription, entitlements, planForApp, publicSub, scopeOf, startSweep, startTrial } from "./billing.js";
import { checkSignature, paddleConfigured } from "./paddle.js";
import { coveringLicences, ensureSoloGroup, entVersion, personEntitlements, soloGroup, syncLicencePauses } from "./licences.js";
import { grantAppAccess, signup, sweepSignupSessions } from "./signup.js";
import { classRoutes } from "./classes.js";
import { invitationRoutes } from "./invitations.js";
import { acceptanceStatus, currentVersions, legalRoutes, recordAcceptance } from "./legal.js";

const kc = config.keycloak;
const kcIssuer = `${kc.publicUrl}/realms/${kc.realm}`;
const kcJwks = createRemoteJWKSet(new URL(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`));

const app = express();

// Paddle webhooks need the raw body for the signature, so this comes before
// express.json(). Public: Paddle calls it. Trust comes from the signature only.
app.post("/v1/billing/paddle/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  if (!config.paddle.webhookSecret) return res.status(503).json({ error: "billing_not_configured" });
  const bad = checkSignature(req.get("Paddle-Signature"), req.body, config.paddle.webhookSecret);
  if (bad) return res.status(401).json({ error: "bad_signature", message: bad });
  let evt;
  try {
    evt = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "bad_request", message: "body is not JSON" });
  }
  if (!evt?.event_id || !evt?.event_type) return res.status(400).json({ error: "bad_request", message: "not a Paddle event" });
  try {
    const r = await tx((db) => applyPaddleEvent(db, evt));
    res.json({ ok: true, ...r });
    // A licence may have started or ended: pause or resume teacher plans now
    // rather than at the next sweep.
    if (r.outcome === "applied" && paddleConfigured()) syncLicencePauses(pool).catch((e) => console.error("[billing] licence sync:", e.message));
  } catch (e) {
    // 5xx makes Paddle retry later.
    console.error(`[billing] ${evt.event_type} ${evt.event_id}:`, e.message);
    res.status(500).json({ error: "internal" });
  }
});

// Behind Caddy (a private address): req.ip is the browser's address.
app.set("trust proxy", "loopback, uniquelocal");

// Home page, Terms and Conditions and Privacy Statement (src/legal.js).
app.use(legalRoutes);

// Sign-up pages (HTML, docs/design/08-sign-up.md). /join/<code> is the class
// link teachers share.
app.use("/signup", signup);
app.get("/join", (req, res) => res.redirect(303, `/signup/join${req.url.slice("/join".length)}`));
app.get("/join/:code", (req, res) => res.redirect(303, `/signup/join/${encodeURIComponent(req.params.code)}${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`));

app.use(express.json());

const fail = (status, error, message) => Object.assign(new Error(message), { status, code: error });

// --- auth -----------------------------------------------------------------

function bearer(req) {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Bearer ")) throw fail(401, "no_token", "Bearer token required");
  return h.slice(7);
}

/** A Keycloak access token: who signed in (account level, no group yet). */
async function keycloakAuth(req, _res, next) {
  try {
    const { payload } = await jwtVerify(bearer(req), kcJwks, { issuer: kcIssuer });
    const appCode = config.apps[payload.azp];
    if (!appCode) throw fail(403, "unknown_client", `client ${payload.azp} may not use UMS`);
    const acc = await query(`select * from account where keycloak_sub = $1`, [payload.sub]);
    if (!acc.rowCount) {
      // Someone with a Keycloak login who never finished UMS sign-up: the app
      // sends them to the sign-up page, which picks up from where they are.
      throw Object.assign(fail(403, "signup_required", "Signed in, but this account has not finished signing up"),
        { details: { signup_url: `${config.publicUrl}/signup?app=${encodeURIComponent(payload.azp)}` } });
    }
    if (acc.rows[0].status !== "active") throw fail(403, "account_not_active", `Account is ${acc.rows[0].status}`);
    req.kc = payload;
    req.app_code = appCode;
    req.account = acc.rows[0];
    next();
  } catch (e) {
    next(e.status ? e : fail(401, "bad_token", e.message));
  }
}

/** A UMS context token: one person in one group, with capacities. */
async function contextAuth(req, _res, next) {
  try {
    const key = await signingKey();
    const { payload } = await jwtVerify(bearer(req), key.publicKey, { issuer: config.publicUrl, typ: "at+jwt" });
    req.ctx = payload;
    next();
  } catch (e) {
    next(e.status ? e : fail(401, "bad_token", e.message));
  }
}

// --- session and context ---------------------------------------------------

app.get("/health", async (_req, res) => {
  await query("select 1");
  res.json({ ok: true });
});

app.get("/.well-known/jwks.json", async (_req, res) => {
  res.json({ keys: [(await signingKey()).publicJwk] });
});

app.get("/v1/me", keycloakAuth, async (req, res) => {
  const a = req.account;
  res.json({ id: a.id, email: a.email, username: a.username, display_name: a.display_name, locale: a.locale, status: a.status, is_platform_admin: a.is_platform_admin,
    legal: await acceptanceStatus(pool, a.id) });
});

/**
 * An app asks a teacher who has not accepted the current Terms and Privacy
 * Statement (legal.needs_acceptance in GET /v1/me), then posts their yes here.
 * Body: { "terms": "<version>", "privacy": "<version>" }, the versions the app
 * showed; they must be the current ones.
 */
app.post("/v1/me/legal/accept", keycloakAuth, async (req, res) => {
  const want = currentVersions();
  const b = req.body ?? {};
  if (b.terms !== want.terms || b.privacy !== want.privacy) {
    throw fail(409, "not_current_version", `Show and accept the current versions: terms ${want.terms}, privacy ${want.privacy}`);
  }
  await tx((db) => recordAcceptance(db, { accountId: req.account.id, versions: want, via: req.app_code, context: "app_prompt", ip: req.ip }));
  res.json(await acceptanceStatus(pool, req.account.id));
});

/** The apps this account uses, and whether each is active or waiting for a yes. */
app.get("/v1/me/apps", keycloakAuth, async (req, res) => {
  const rows = (await query(
    `select x.app_code as app, a.name, x.status, x.source, x.granted_at
       from app_access x join app a on a.code = x.app_code where x.account_id = $1 order by x.granted_at`, [req.account.id])).rows;
  res.json({ apps: rows });
});

app.get("/v1/me/groups", keycloakAuth, async (req, res) => {
  const persons = (await query(
    `select p.id as person_id, g.id as group_id, g.name, g.kind
       from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and p.status = 'active' and g.status = 'active' order by g.name`, [req.account.id])).rows;
  const groups = [];
  for (const p of persons) {
    const schools = (await query(`select id, name, short_code from school where group_id = $1 and not is_personal order by name`, [p.group_id])).rows;
    groups.push({ group_id: p.group_id, name: p.name, kind: p.kind, person_id: p.person_id, schools, caps: await capsFor(pool, p.person_id) });
  }
  res.json({ groups });
});

app.post("/v1/context", keycloakAuth, async (req, res) => {
  let groupId = req.body?.group_id;
  const persons = (await query(
    `select p.* from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and p.status = 'active' and g.status = 'active'`, [req.account.id])).rows;
  if (!groupId) {
    if (persons.length !== 1) throw fail(409, "group_required", `This account is in ${persons.length} groups; send group_id`);
    groupId = persons[0].group_id;
  }
  const person = persons.find((p) => p.group_id === groupId);
  if (!person) throw fail(403, "not_in_group", "This account has no active person in that group");

  // First sign-in to this app: open apps let the account straight in.
  const access = await grantAppAccess(pool, req.account.id, req.app_code, "first_sign_in");
  if (access && access.status !== "active") {
    throw fail(403, access.status === "pending" ? "app_access_pending" : "app_access_revoked",
      access.status === "pending" ? "This app has not approved this account yet" : "This account may no longer use this app");
  }

  const caps = await capsFor(pool, person.id);
  const ent = await entVersion(pool, person.id);
  const key = await signingKey();
  const token = await new SignJWT({ acct: req.account.id, grp: groupId, caps, ent: new Date(ent).toISOString(), sid: req.kc.sid })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt", kid: key.kid })
    .setIssuer(config.publicUrl)
    .setAudience(req.app_code)
    .setSubject(person.id)
    .setIssuedAt()
    .setNotBefore("0s")
    .setExpirationTime(`${config.contextTokenSeconds}s`)
    .setJti(randomUUID())
    .sign(key.privateKey);

  // One login event per context issued (design: logins are activity events).
  await query(`update account set last_login_at = now() where id = $1`, [req.account.id]);
  await query(
    `insert into activity_event (app_code, idempotency_key, group_id, person_id, event_type, occurred_at)
     values ($1, $2, $3, $4, 'login', now())`, [req.app_code, `ums:context:${randomUUID()}`, groupId, person.id]);

  res.json({ context_token: token, token_type: "Bearer", expires_in: config.contextTokenSeconds });
});

// --- reads with a context token -------------------------------------------

app.get("/v1/me/person", contextAuth, async (req, res) => {
  const p = (await query(
    `select p.id, p.given_name, p.family_name, g.name as group_name, g.kind as group_kind
       from person p join "group" g on g.id = p.group_id where p.id = $1`, [req.ctx.sub])).rows[0];
  res.json(p);
});

app.get("/v1/me/classes", contextAuth, async (req, res) => {
  const rows = (await query(
    `select c.id, c.code, c.name, c.subject, c.year_group, c.academic_year, cm.role, s.name as school_name, s.id as school_id,
            case when cm.role = 'teacher' then c.join_code end as join_code,
            case when cm.role = 'teacher' and c.join_code is not null then $2 || '/join/' || c.join_code end as join_url
       from class_member cm join class c on c.id = cm.class_id join school s on s.id = c.school_id
      where cm.person_id = $1 and cm.status = 'active' and c.status = 'active' order by c.code`, [req.ctx.sub, config.publicUrl])).rows;
  res.json({ classes: rows });
});

app.get("/v1/me/children", contextAuth, async (req, res) => {
  const rows = (await query(
    `select p.id as person_id, p.given_name, p.family_name, g.relationship, g.can_view_progress,
            coalesce((select json_agg(json_build_object('code', c.code, 'name', c.name) order by c.code)
                        from class_member cm join class c on c.id = cm.class_id
                       where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.status = 'active'), '[]') as classes
       from guardianship g join person p on p.id = g.pupil_person_id
      where g.guardian_person_id = $1 and g.status = 'active' and p.status = 'active' order by p.given_name`, [req.ctx.sub])).rows;
  res.json({ children: rows });
});

async function loadClass(id) {
  const cls = (await query(`select * from class where id = $1`, [id])).rows[0];
  if (!cls) throw fail(404, "not_found", "No such class");
  return cls;
}

app.get("/v1/classes/:id/members", contextAuth, async (req, res) => {
  const cls = await loadClass(req.params.id);
  if (cls.group_id !== req.ctx.grp) throw fail(404, "not_found", "No such class");
  const capacity = capacityForClass(req.ctx.caps, cls);
  if (!capacity) throw fail(403, "forbidden", "Only the class's teachers or a school admin can see its roster");
  const members = (await query(
    `select p.id as person_id, p.given_name, p.family_name, cm.role, a.email, a.username, m.pupil_code
       from class_member cm join person p on p.id = cm.person_id join account a on a.id = p.account_id
       left join membership m on m.person_id = p.id and m.school_id = $2 and m.role = 'pupil' and m.status = 'active'
      where cm.class_id = $1 and cm.status = 'active' order by cm.role desc, p.family_name, p.given_name`, [cls.id, cls.school_id])).rows;
  res.json({ class: { id: cls.id, code: cls.code, name: cls.name }, capacity, members });
});

// --- writes with a context token ------------------------------------------

app.post("/v1/classes/:id/pupils", contextAuth, async (req, res) => {
  const cls = await loadClass(req.params.id);
  if (cls.group_id !== req.ctx.grp) throw fail(404, "not_found", "No such class");
  const capacity = capacityForClass(req.ctx.caps, cls);
  if (!capacity) throw fail(403, "forbidden", "Only the class's teachers or a school admin can add pupils");
  const list = Array.isArray(req.body) ? req.body : [req.body];
  if (!list.length || list.length > 60) throw fail(400, "bad_request", "Send 1 to 60 pupils");
  const school = (await query(`select * from school where id = $1`, [cls.school_id])).rows[0];
  const created = [];
  for (const p of list) {
    if (!p?.given_name) throw fail(400, "bad_request", "given_name is required");
    const row = await tx(async (db) => {
      const r = await createPinPupil(db, { school, classId: cls.id, given: p.given_name, family: p.family_name, pupilCode: p.pupil_id, addedBy: req.ctx.sub });
      await audit(db, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId: cls.group_id,
        action: "pupil.create_pin", targetType: "person", targetId: r.person_id, after: { class: cls.code, username: r.username } });
      return r;
    });
    created.push(row);
  }
  res.status(201).json({ pupils: created, note: "PINs are shown once. Print the cards now." });
});

app.post("/v1/persons/:id/pin", contextAuth, async (req, res) => {
  const classes = (await query(
    `select c.* from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = $1 and cm.role = 'pupil' and cm.status = 'active' and c.group_id = $2`, [req.params.id, req.ctx.grp])).rows;
  const capacity = classes.map((c) => capacityForClass(req.ctx.caps, c)).find(Boolean);
  if (!capacity) throw fail(403, "forbidden", "Only a teacher of one of the pupil's classes, or a school admin, can reset a PIN");
  const r = await resetPin(pool, req.params.id);
  await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId: req.ctx.grp,
    action: "pupil.reset_pin", targetType: "person", targetId: req.params.id });
  res.json({ ...r, note: "Shown once." });
});

// --- billing: plan, trial, checkout (context token, own group only) ------------

function ownGroup(req) {
  if (req.params.id !== req.ctx.grp) throw fail(404, "not_found", "No such group");
  return req.ctx.grp;
}

/** Plan and features for any member of the group. Apps use this; it has no Paddle details. */
app.get("/v1/groups/:id/entitlements", contextAuth, async (req, res) => {
  const groupId = ownGroup(req);
  const app_code = typeof req.query.app === "string" ? req.query.app : null;
  res.json({ group_id: groupId, app: app_code, ...(await entitlements(pool, groupId, app_code)) });
});

/**
 * The subscription, plus whether this caller can start a trial or buy.
 * `subscription` is the plan for ?app= (or the base plan); `subscriptions`
 * lists the base plan and every per-app plan.
 */
app.get("/v1/groups/:id/subscription", contextAuth, async (req, res) => {
  const groupId = ownGroup(req);
  const app_code = typeof req.query.app === "string" ? req.query.app : null;
  const sub = await planForApp(pool, groupId, app_code);
  const all = await activeSubscriptions(pool, groupId);
  const capacity = await billingCapacity(pool, req.ctx);
  const trialUsed = (await query(`select 1 from trial_claim where key_type = 'group' and key_value = $1`, [groupId])).rowCount > 0;
  res.json({ group_id: groupId, app: app_code, subscription: sub ? publicSub(sub) : null, subscriptions: all.map(publicSub),
    can_manage_billing: Boolean(capacity),
    trial: { used: trialUsed, days: config.billing.trialDays, plan_code: config.billing.trialPlan } });
});

app.post("/v1/groups/:id/trial", contextAuth, async (req, res) => {
  const groupId = ownGroup(req);
  const capacity = await billingCapacity(pool, req.ctx);
  if (!capacity) throw fail(403, "forbidden", "Only the group's owner, billing contact or school admin can start a trial");
  let row;
  try {
    row = await tx((db) => startTrial(db, { groupId, accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud,
      planCode: req.body?.plan_code ?? null }));
  } catch (e) {
    if (e.status === 409) await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId,
      action: "billing.trial_start", outcome: "refused", after: { reason: e.code } });
    throw e;
  }
  const sub = await currentSubscription(pool, groupId, row.scope ?? "*");
  res.status(201).json({ subscription: publicSub(sub ?? row) });
});

app.post("/v1/groups/:id/checkout", contextAuth, async (req, res) => {
  const groupId = ownGroup(req);
  const capacity = await billingCapacity(pool, req.ctx);
  if (!capacity) throw fail(403, "forbidden", "Only the group's owner, billing contact or school admin can buy a plan");
  const r = await createCheckout(pool, { groupId, priceId: req.body?.price_id ?? null, planCode: req.body?.plan_code ?? null });
  await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId,
    action: "billing.checkout", after: { plan_code: r.plan_code, price_id: r.price_id, transaction_id: r.transaction_id } });
  res.status(201).json(r);
});

// --- a teacher's own plan (context token; any group they teach in) -----------

/** What this person gets: the best of their group's plan and, for a teacher, their personal plan or a covering school licence. */
app.get("/v1/me/entitlements", contextAuth, async (req, res) => {
  const app_code = typeof req.query.app === "string" ? req.query.app : null;
  res.json({ person_id: req.ctx.sub, app: app_code, ...(await personEntitlements(pool, req.ctx.sub, app_code)) });
});

/** The scope (app code or "*") of the plan a request names by plan_code or price_id. */
async function requestScope(body, fallbackPlan = null) {
  let plan = body?.plan_code ?? null;
  if (!plan && body?.price_id) plan = (await query(`select plan_code from plan_price where paddle_price_id = $1`, [body.price_id])).rows[0]?.plan_code ?? null;
  plan ??= fallbackPlan;
  return plan ? scopeOf(pool, plan) : "*";
}

async function personalTarget(req, scope) {
  const caps = req.ctx.caps ?? [];
  if (!caps.some((c) => c.r === "teacher")) throw fail(403, "forbidden", "Only teachers have personal plans");
  const covered = await coveringLicences(pool, req.ctx.acct, scope);
  if (covered.length) throw fail(409, "covered_by_school_licence", "Your school's licence already covers you");
  const me = (await query(`select given_name, family_name from person where id = $1`, [req.ctx.sub])).rows[0] ?? {};
  const country = (await query(`select country_code from "group" where id = $1`, [req.ctx.grp])).rows[0]?.country_code ?? "SA";
  return (await soloGroup(pool, req.ctx.acct)) ?? tx((db) => ensureSoloGroup(db, req.ctx.acct, { given: me.given_name, family: me.family_name, country }));
}

app.post("/v1/me/trial", contextAuth, async (req, res) => {
  const scope = await requestScope(req.body, config.billing.trialPlan);
  const groupId = await personalTarget(req, scope);
  const capacity = `teacher:personal:${groupId}`;
  try {
    await tx((db) => startTrial(db, { groupId, accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud,
      planCode: req.body?.plan_code ?? null }));
  } catch (e) {
    if (e.status === 409) await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId,
      action: "billing.trial_start", outcome: "refused", after: { reason: e.code } });
    throw e;
  }
  res.status(201).json(await personEntitlements(pool, req.ctx.sub, scope === "*" ? null : scope));
});

app.post("/v1/me/checkout", contextAuth, async (req, res) => {
  const groupId = await personalTarget(req, await requestScope(req.body));
  const r = await createCheckout(pool, { groupId, priceId: req.body?.price_id ?? null, planCode: req.body?.plan_code ?? null });
  await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity: `teacher:personal:${groupId}`, via: req.ctx.aud, groupId,
    action: "billing.checkout", after: { plan_code: r.plan_code, price_id: r.price_id, transaction_id: r.transaction_id } });
  res.status(201).json(r);
});

// Paddle's "default payment link": Paddle sends buyers here with ?_ptxn=txn_...
// and Paddle.js opens the checkout for that transaction. Nothing about the
// group is on this page; the transaction already carries it.
app.get("/billing/checkout", (_req, res) => {
  const token = config.paddle.clientToken;
  const sandbox = config.paddle.env === "sandbox";
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout · mr-salih.org</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}</style>
<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script></head>
<body><h1>Checkout</h1><p id="msg">${token ? "Opening secure checkout…" : "Checkout is not set up on this server yet."}</p>
${token ? `<script>
${sandbox ? 'Paddle.Environment.set("sandbox");' : ""}
Paddle.Initialize({ token: ${JSON.stringify(token)}, eventCallback: function (e) {
  if (e.name === "checkout.completed") document.getElementById("msg").textContent = "Payment received. Your plan updates within a minute; you can close this page.";
} });
if (!new URLSearchParams(location.search).get("_ptxn")) document.getElementById("msg").textContent = "No checkout to open. Start from Upgrade in the app.";
</script>` : ""}
</body></html>`);
});

// --- classes made by teachers in apps, and pupils joining with a code ---------

app.use(classRoutes({ keycloakAuth, contextAuth, fail }));
app.use(invitationRoutes({ keycloakAuth, contextAuth }));

// --- platform admin (used by the MCP server, ../ums-mcp) --------------------

app.use("/v1/admin", admin);

// --- errors ----------------------------------------------------------------

app.use((err, _req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code ?? "internal", message: err.message, ...(err.details ? { details: err.details } : {}) });
});

await migrate({ log: (m) => console.log(`[migrate] ${m}`) });
await signingKey();
startSweep(pool);
setInterval(() => sweepSignupSessions(pool).catch((e) => console.error("[signup] sweep:", e.message)), 3600_000).unref();
app.listen(config.port, () => console.log(`UMS listening on ${config.port} (public ${config.publicUrl})`));
