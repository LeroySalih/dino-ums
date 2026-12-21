// UMS testbed API: the slice of docs/design/03-api.md that signing in to an
// app needs, plus class rosters and PIN pupils.
import express from "express";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { pool, query, tx } from "./db.js";
import { migrate } from "./migrate.js";
import { pages } from "./pages.js";
import { signingKey } from "./keys.js";
import { capsFor, capacityForClass } from "./caps.js";
import { audit, createPinPupil } from "./people.js";
import { licensedClassesFor, licensedMap } from "./licensedclasses.js";
import { admin } from "./admin.js";
import { activeSubscriptions, applyPaddleEvent, billingCapacity, createCheckout, currentSubscription, entitlements, planForApp, publicSub, startSweep, startTrial } from "./billing.js";
import { checkSignature } from "./paddle.js";
import { entVersion, personEntitlements } from "./licences.js";
import { grantAppAccess, signup, sweepSignupSessions } from "./signup.js";
import { classRoutes } from "./classes.js";
import { invitationRoutes } from "./invitations.js";
import { isPupilAccount, parentRoutes } from "./parents.js";
import { acceptanceStatus, currentVersions, legalRoutes, recordAcceptance } from "./legal.js";
import { markPupilNoticeSeen, pupilNoticeRoutes, pupilNoticeStatus } from "./pupilnotice.js";
import { agreementState, appEnabledFor, requirePupilData } from "./agreements.js";
import { schoolAccess, schoolRoutes } from "./schools.js";
import { web, sweepWebSessions } from "./web.js";
import { siteAdmin } from "./siteadmin.js";
import { startRetentionSweep } from "./retention.js";
import { heartbeatStatus, startAlerts } from "./alerts.js";
import { sweepExports } from "./exports.js";
import { startRetentionJobs } from "./retentionjobs.js";
import { changesRoutes } from "./changes.js";
import { OLDER_PUPIL_FROM_YEAR, homeSettings, isOlderPupil, startHomeLapseSweep } from "./homeaccounts.js";
import { requestTeacherExport, selfExport } from "./exports.js";
import { schoolOpen } from "./pilot.js";
import { archivedOnly, cutOffByArchive } from "./archive.js";
import { appForClient } from "./apps.js";
import { parentAccessBlocked, settingsForPerson } from "./schoolsettings.js";
import { markNoticesSeen, resetPupilPassword, resetPupilPin, unseenNotices } from "./notices.js";
import * as keycloakAdmin from "./keycloak.js";
import { myAccess, rosterThroughRules, setPupilField } from "./access.js";
import { parseKeys } from "./fieldcrypt.js";
import { describe, installation, publicView, regionProblems } from "./installation.js";
import { checkKeys, checkLogin, reload as reloadCanaries } from "./canary.js";
import { homeAccountOff, homeAccountsOn, homeAppAllowed, homeGroups, selfSignup } from "./selfsignup.js";

// A bad UMS_FIELD_KEYS stops UMS at start rather than at the first sensitive field.
parseKeys(config.fieldKeys);

const kc = config.keycloak;
const kcIssuer = `${kc.publicUrl}/realms/${kc.realm}`;
const kcJwks = createRemoteJWKSet(new URL(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`));

const app = express();

// Schools only (Leroy, Dec 5, 2026): people get context tokens only in a
// school group that holds at least one verified school.
const SCHOOL_GROUP = `g.kind in ('school','organisation') and exists (select 1 from school vs where vs.group_id = g.id
  and ${schoolOpen("vs")} and not vs.is_personal and vs.status = 'active')`;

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
  } catch (e) {
    // 5xx makes Paddle retry later.
    console.error(`[billing] ${evt.event_type} ${evt.event_id}:`, e.message);
    res.status(500).json({ error: "internal" });
  }
});

// Behind Caddy (a private address): req.ip is the browser's address.
app.set("trust proxy", "loopback, uniquelocal");

// Canary keys (src/canary.js): a revoked key is refused, with an alert,
// before any route sees it.
app.use(checkKeys);

// Home page, Terms and Conditions and Privacy Statement (src/legal.js).
app.use(legalRoutes);
// The pupil privacy notice, KS2 and KS3 to KS5 (src/pupilnotice.js).
app.use(pupilNoticeRoutes);

// Sign-up pages (HTML, docs/design/08-sign-up.md). /join/<code> is the class
// link teachers share.
// Pupil self sign-up (GDPR day 7, src/selfsignup.js): only where the
// installation switches it on; elsewhere these pages answer 404.
app.use("/signup/self", selfSignup);
app.use("/signup", signup);
app.get("/join", (req, res) => res.redirect(303, `/signup/join${req.url.slice("/join".length)}`));
app.get("/join/:code", (req, res) => res.redirect(303, `/signup/join/${encodeURIComponent(req.params.code)}${req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`));

// Public information pages, e.g. /sign-up-flows (src/pages.js).
app.use(pages);

// UMS's own signed-in pages: /account, /school/<id>, /school-check/<token> (src/web.js).
app.use(web);
// Site admin pages for platform admins: /admin (src/siteadmin.js).
app.use(siteAdmin);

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
    await checkLogin(payload.sub, `${req.method} ${req.path}`, req.ip);
    const appCode = await appForClient(pool, payload.azp);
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
  // schema = the newest database migration applied: a quick way to see which
  // version is live (e.g. 016_pilot_until.sql = PR 29 or later).
  const m = (await query("select max(name) as name from schema_migrations")).rows[0];
  // audit: the newest audit row (the server writes a heartbeat row every
  // hour), so the dashboard app can alert when it is 24 hours old (GDPR day 4).
  const hb = await heartbeatStatus(pool);
  res.set("Cache-Control", "no-store").json({ ok: true, schema: m?.name ?? null, installation: installation().name,
    audit: { last_event_at: hb.last_event_at, quiet_hours: hb.quiet_hours, ok: hb.ok } });
});

// This installation's switches (src/installation.js), so an app can tell
// whether pupils may sign up on their own here, and from what age.
app.get("/v1/installation", (_req, res) => {
  res.set("Cache-Control", "no-store").json(publicView(installation()));
});

app.get("/.well-known/jwks.json", async (_req, res) => {
  res.json({ keys: [(await signingKey()).publicJwk] });
});

app.get("/v1/me", keycloakAuth, async (req, res) => {
  const a = req.account;
  res.json({ id: a.id, email: a.email, username: a.username, display_name: a.display_name, locale: a.locale, status: a.status, is_platform_admin: a.is_platform_admin,
    legal: await acceptanceStatus(pool, a.id), pupil_notice: await pupilNoticeStatus(pool, a.id) });
});

/**
 * A pupil was shown the pupil privacy notice (pupil_notice in GET /v1/me or
 * POST /v1/context, while needs_showing). Body: { key_stage, version,
 * parent_can_see }, as the app showed them; they must be the current ones.
 */
app.post("/v1/me/pupil-notice/seen", keycloakAuth, async (req, res) => {
  res.json(await tx((db) => markPupilNoticeSeen(db, req.account.id, req.body ?? {}, { via: req.app_code })));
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

/** The caller's own data (also after their school's agreement ended). */
app.get("/v1/me/export", keycloakAuth, async (req, res) => {
  const data = await tx(async (db) => {
    const d = await selfExport(db, req.account.id);
    await audit(db, { actorAccount: req.account.id, capacity: "self", via: req.app_code, action: "export.self", targetType: "account", targetId: req.account.id });
    return d;
  });
  res.set("Cache-Control", "no-store").json(data);
});

/**
 * A teacher asks for an export of their own classes. UMS emails a single-use
 * link (24 hours, sign-in required) to their school address; nothing comes back
 * here but where it went. Body: { school_id?, class_ids? }.
 */
app.post("/v1/me/exports", contextAuth, async (req, res) => {
  const schools = [...new Set((req.ctx.caps ?? []).filter((c) => c.r === "teacher").map((c) => c.school))];
  const schoolId = req.body?.school_id ?? (schools.length === 1 ? schools[0] : null);
  if (!schoolId) throw fail(400, "bad_request", "school_id is required");
  if (!schools.includes(schoolId)) throw fail(403, "forbidden", "Only teachers export their classes");
  const classIds = Array.isArray(req.body?.class_ids) ? req.body.class_ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : null;
  const r = await tx((db) => requestTeacherExport(db, { personId: req.ctx.sub, accountId: req.ctx.acct, schoolId, classIds, via: req.ctx.aud }));
  res.status(202).json(r);
});

/** The apps this account uses, and whether each is active or waiting for a yes. */
app.get("/v1/me/apps", keycloakAuth, async (req, res) => {
  const rows = (await query(
    `select x.app_code as app, a.name, x.status, x.source, x.granted_at
       from app_access x join app a on a.code = x.app_code
      where x.account_id = $1
        -- Only apps switched on at one of the account's schools (Leroy, Dec 5 2026).
        and (exists (select 1 from person p join school s on s.group_id = p.group_id and s.status = 'active'
                      join school_app sa on sa.school_id = s.id and sa.app_code = a.code and sa.enabled
                     where p.account_id = x.account_id and p.status = 'active' and a.approved)
             -- Or, for a pupil who signed up alone, apps that take them (GDPR day 7).
             or ($2 and a.self_signup and a.approved and exists (select 1 from person p join "group" g on g.id = p.group_id
                      where p.account_id = x.account_id and p.status = 'active' and g.kind = 'home')))
      order by x.granted_at`, [req.account.id, homeAccountsOn()])).rows;
  res.json({ apps: rows });
});

app.get("/v1/me/groups", keycloakAuth, async (req, res) => {
  const persons = (await query(
    `select p.id as person_id, g.id as group_id, g.name, g.kind
       from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and p.status = 'active' and g.status = 'active' and (${SCHOOL_GROUP}${homeGroups()}) and not ${cutOffByArchive("p")} order by g.name`, [req.account.id])).rows;
  const groups = [];
  for (const p of persons) {
    if (p.kind === "home") {
      groups.push({ group_id: p.group_id, name: p.name, kind: p.kind, person_id: p.person_id, schools: [], caps: await capsFor(pool, p.person_id),
        data_state: "home", read_only_until: null });
      continue;
    }
    const schools = (await query(
      `select s.id, s.name, s.short_code, s.rollout, s.pilot_until,
              coalesce((select json_agg(sa.app_code order by sa.app_code) from school_app sa join app a on a.code = sa.app_code
                         where sa.school_id = s.id and sa.enabled and a.approved), '[]') as apps
         from school s where s.group_id = $1 and not s.is_personal and s.status = 'active' order by s.name`, [p.group_id])).rows;
    const st = await agreementState(pool, p.group_id);
    groups.push({ group_id: p.group_id, name: p.name, kind: p.kind, person_id: p.person_id, schools, caps: await capsFor(pool, p.person_id),
      data_state: st.state, read_only_until: st.read_only_until });
  }
  res.json({ groups });
});

app.post("/v1/context", keycloakAuth, async (req, res) => {
  // An app that handles no personal data never gets a person from UMS.
  const appRow = (await query(`select data_mode from app where code = $1`, [req.app_code])).rows[0];
  if (appRow?.data_mode === "no_personal_data") throw fail(403, "app_holds_no_personal_data", "This app does not sign people in through UMS");
  let groupId = req.body?.group_id;
  const persons = (await query(
    `select p.*, g.kind as group_kind from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and p.status = 'active' and g.status = 'active' and (${SCHOOL_GROUP}${homeGroups()}) and not ${cutOffByArchive("p")}`, [req.account.id])).rows;
  // Archived school (Leroy, Dec 11 2026): its people have nothing to sign in to,
  // unless they are also in another school.
  if (!persons.length || (groupId && !persons.some((p) => p.group_id === groupId))) {
    const archived = await archivedOnly(pool, req.account.id, groupId);
    if (archived) throw fail(403, "school_archived", "This account's school has been archived, so it can't sign in to apps. Ask the school.");
  }
  if (!groupId) {
    if (!persons.length && req.account.self_signed_up_at) throw fail(403, "self_signup_off", "Pupils who signed up on their own can't sign in here any more");
    if (!persons.length) throw fail(403, "no_school", "This account is not in a verified school. Teachers join through their school's invitation.");
    if (persons.length !== 1) throw fail(409, "group_required", `This account is in ${persons.length} groups; send group_id`);
    groupId = persons[0].group_id;
  }
  const person = persons.find((p) => p.group_id === groupId);
  if (!person) throw fail(403, "not_in_group", "This account has no active person in that group");

  // The school's data agreement (docs/design/10-school-agreements.md). Staff
  // can sign in without one (to set up and sign); pupils and parents can't.
  // Read-only after it ends: everyone signs in, apps must not write.
  // A self-signed-up pupil (GDPR day 7, src/selfsignup.js): no school, so no
  // school agreement; only apps that take pupils who signed up alone.
  const home = person.group_kind === "home";
  const off = home ? homeAccountOff(req.account) : null;
  if (off) throw fail(403, off, off === "self_signup_off" ? "Pupils who signed up on their own can't sign in here any more" : "Home accounts set up by a parent can't sign in here any more");
  if (home && !(await homeAppAllowed(pool, req.app_code))) throw fail(403, "app_not_for_self_signup", "This app doesn't take pupils who signed up on their own");
  const dataState = home ? { state: "home" } : await agreementState(pool, groupId);
  if (dataState.state === "expired") throw fail(403, "school_data_expired", "This school's data agreement ended over a year ago");
  const staff = (await query(
    `select 1 from membership where person_id = $1 and status = 'active' and role <> 'pupil'
     union all select 1 from group_role where person_id = $1 limit 1`, [person.id])).rowCount > 0;
  if (!staff && dataState.state === "none") await requirePupilData(pool, groupId);
  // A parent whose children's schools have all switched parent access off
  // (GDPR rule 11, src/schoolsettings.js) has nothing to sign in to.
  if (!staff && await parentAccessBlocked(pool, person.id)) throw fail(403, "parent_access_off", "Your child's school has switched parent access off");
  // Only apps the school has switched on (Leroy, Dec 5 2026).
  if (!home && !(await appEnabledFor(pool, person.id, req.app_code))) throw fail(403, "app_not_enabled", "Your school has not switched this app on");

  // First sign-in to this app: open apps let the account straight in.
  const access = await grantAppAccess(pool, req.account.id, req.app_code, "first_sign_in");
  if (access && access.status !== "active") {
    throw fail(403, access.status === "pending" ? "app_access_pending" : "app_access_revoked",
      access.status === "pending" ? "This app has not approved this account yet" : "This account may no longer use this app");
  }

  const caps = await capsFor(pool, person.id);
  const ent = await entVersion(pool, person.id);
  const key = await signingKey();
  const token = await new SignJWT({ acct: req.account.id, grp: groupId, caps, ent: new Date(ent).toISOString(), sid: req.kc.sid, data: dataState.state })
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

  // Tell the person at sign-in about anything done to their account (e.g. a
  // teacher reset their password). The app shows these, then marks them seen.
  // Pupils: the privacy notice at first sign-in, and again when it changes or a
  // parent or carer starts or stops seeing their progress (GDPR rule 20).
  const pupilNotice = await pupilNoticeStatus(pool, req.account.id);
  res.json({ context_token: token, token_type: "Bearer", expires_in: config.contextTokenSeconds,
    notices: await unseenNotices(pool, req.account.id), ...(pupilNotice.applies ? { pupil_notice: pupilNotice } : {}) });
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
            s.rollout, s.pilot_until,
            case when cm.role = 'teacher' then c.join_code end as join_code,
            case when cm.role = 'teacher' and c.join_code is not null then $2 || '/join/' || c.join_code end as join_url
       from class_member cm join class c on c.id = cm.class_id join school s on s.id = c.school_id
      where cm.person_id = $1 and cm.status = 'active' and c.status = 'active' order by c.code`, [req.ctx.sub, config.publicUrl])).rows;
  // `licensed`: does the school's licence for the calling app cover this class?
  // null = the school hasn't chosen (src/licensedclasses.js).
  const lic = await licensedMap(pool, rows.map((r) => r.id), req.ctx.aud);
  res.json({ classes: rows.map((r) => ({ ...r, licensed: lic.has(r.id) ? lic.get(r.id) : null })) });
});

/** Which classes the school licence for an app (default: the calling app) covers, per school of the person. */
app.get("/v1/me/licensed-classes", contextAuth, async (req, res) => {
  const appCode = typeof req.query.app === "string" && req.query.app ? req.query.app : req.ctx.aud;
  res.set("Cache-Control", "no-store").json({ app: appCode, schools: await licensedClassesFor(pool, req.ctx.sub, appCode) });
});

/** What the signed-in person may do to pupils' fields through the calling app, per school (access rules). */
app.get("/v1/me/access", contextAuth, async (req, res) => {
  res.set("Cache-Control", "no-store").json({ app: req.ctx.aud, schools: await myAccess(pool, { personId: req.ctx.sub, appCode: req.ctx.aud }) });
});

// The school's privacy, parent and data-use settings (GDPR rules 5, 8, 11;
// src/schoolsettings.js). Apps must not offer what is off. Re-read at renewal.
app.get("/v1/me/school-settings", contextAuth, async (req, res) => {
  // A home account (no school): its own private settings, set by the parent or
  // by the pupil who signed up alone (GDPR rule 5, src/homeaccounts.js).
  const kind = (await query(`select kind from "group" where id = $1`, [req.ctx.grp])).rows[0]?.kind;
  res.set("Cache-Control", "no-store").json({ schools: kind === "home" ? [] : await settingsForPerson(pool, { personId: req.ctx.sub, groupId: req.ctx.grp }),
    home: kind === "home" ? { pupils: await homeSettings(pool, req.ctx.grp) } : null,
    // Rule 10: the older-pupil notice and self-managed settings only from Year 9 (or 13+ self sign-up).
    pupil: { older: await isOlderPupil(pool, req.ctx.sub), older_from_year: OLDER_PUPIL_FROM_YEAR } });
});

app.get("/v1/me/children", contextAuth, async (req, res) => {
  const rows = (await query(
    `select p.id as person_id, p.given_name, p.family_name, g.relationship, g.can_view_progress,
            coalesce((select json_agg(json_build_object('code', c.code, 'name', c.name) order by c.code)
                        from class_member cm join class c on c.id = cm.class_id
                       where cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active' and c.status = 'active'), '[]') as classes
       from guardianship g join person p on p.id = g.pupil_person_id
      where g.guardian_person_id = $1 and g.status = 'active' and p.status = 'active' and parent_access_allowed(p.id)
      order by p.given_name`, [req.ctx.sub])).rows;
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
  // Pupil data access rules (src/access.js): off, shadow or on per school.
  const r = await rosterThroughRules(pool, { ctx: req.ctx, schoolId: cls.school_id, members });
  res.json({ class: { id: cls.id, code: cls.code, name: cls.name }, capacity, access_rules: r.mode, members: r.members });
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
  await requirePupilData(pool, cls.group_id);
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
  const r = await tx((db) => resetPupilPin(db, { personId: req.params.id,
    actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud, groupId: req.ctx.grp } }));
  res.json({ ...r, note: "Shown once. The pupil is told about the reset when they next sign in." });
});

/**
 * A teacher of one of the pupil's classes (or a school admin) resets a
 * pupil's password: a temporary one, shown once; the pupil picks their own
 * at the next sign-in, and is told who reset it (logged, Leroy Dec 5 2026).
 */
app.post("/v1/persons/:id/password", contextAuth, async (req, res) => {
  const classes = (await query(
    `select c.* from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = $1 and cm.role = 'pupil' and cm.status = 'active' and c.group_id = $2`, [req.params.id, req.ctx.grp])).rows;
  const capacity = classes.map((c) => capacityForClass(req.ctx.caps, c)).find(Boolean);
  if (!capacity) throw fail(403, "forbidden", "Only a teacher of one of the pupil's classes, or a school admin, can reset a password");
  const r = await tx((db) => resetPupilPassword(db, { personId: req.params.id,
    actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud, groupId: req.ctx.grp } }));
  res.json(r);
});

/**
 * Sets one of a pupil's fields kept by UMS (e.g. On Learning Support Plan),
 * through the access rules: body { value } (null clears it). Only when the
 * pupil's school has its access rules on.
 */
app.put("/v1/persons/:id/fields/:field", contextAuth, async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw fail(404, "not_found", "No such pupil");
  if (!req.body || !("value" in req.body)) throw fail(400, "bad_request", "Send { value }, or { value: null } to clear it");
  res.json(await tx((db) => setPupilField(db, { ctx: req.ctx, personId: req.params.id, field: req.params.field, value: req.body.value, auditDb: pool })));
});

/** Notices for the signed-in account (e.g. "your teacher reset your password"). Apps show them, then mark them seen. */
app.get("/v1/me/notices", keycloakAuth, async (req, res) => {
  res.json({ notices: await unseenNotices(pool, req.account.id) });
});
app.post("/v1/me/notices/seen", keycloakAuth, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((x) => /^[0-9a-f-]{36}$/i.test(x)) : null;
  res.json({ marked: await markNoticesSeen(pool, req.account.id, ids) });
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

/** Rule 7 (Leroy, Dec 20 2026): payments and trials only from adult accounts (school staff, parents). */
async function refusePupils(req) {
  if ((req.ctx.caps ?? []).some((c) => c.r === "pupil" || c.r === "home_pupil") || await isPupilAccount(pool, req.ctx.acct)) {
    throw fail(403, "adult_account_required", "Only an adult (a parent or the school) can buy. Pupil accounts can't start a payment");
  }
}

app.post("/v1/groups/:id/trial", contextAuth, async (req, res) => {
  const groupId = ownGroup(req);
  await refusePupils(req);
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
  await refusePupils(req);
  const capacity = await billingCapacity(pool, req.ctx);
  if (!capacity) throw fail(403, "forbidden", "Only the group's owner, billing contact or school admin can buy a plan");
  const r = await createCheckout(pool, { groupId, priceId: req.body?.price_id ?? null, planCode: req.body?.plan_code ?? null });
  await audit(pool, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId,
    action: "billing.checkout", after: { plan_code: r.plan_code, price_id: r.price_id, transaction_id: r.transaction_id } });
  res.status(201).json(r);
});

// --- what one person gets (context token) ----------------------------------------

/** The plan and features of the person's school group. No personal teacher plans (Leroy, Dec 5, 2026). */
app.get("/v1/me/entitlements", contextAuth, async (req, res) => {
  const app_code = typeof req.query.app === "string" ? req.query.app : null;
  res.json({ person_id: req.ctx.sub, app: app_code, ...(await personEntitlements(pool, req.ctx.sub, app_code)) });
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

// The archived and removed feed apps poll with their own client-credentials token (src/changes.js).
app.use(changesRoutes({ db: pool, verify: async (t) => (await jwtVerify(t, kcJwks, { issuer: kcIssuer })).payload }));
app.use(classRoutes({ keycloakAuth, contextAuth, fail }));
app.use(invitationRoutes({ keycloakAuth, contextAuth }));
app.use(parentRoutes({ keycloakAuth, contextAuth, schoolAccess }));
app.use(schoolRoutes({ contextAuth }));

// --- platform admin (used by the MCP server, ../ums-mcp) --------------------

app.use("/v1/admin", admin);

// --- errors ----------------------------------------------------------------

app.use((err, _req, res, _next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.code ?? "internal", message: err.message, ...(err.details ? { details: err.details } : {}) });
});

// GDPR rule 9: an installation with region checks on won't start unless its
// declared hosting and backup regions are its data region.
const regionTrouble = regionProblems(installation());
if (regionTrouble.length) {
  for (const p of regionTrouble) console.error(`[installation] ${p}`);
  console.error("[installation] UMS will not start until the hosting and backup regions match (UMS_REGION_CHECKS=off turns the check off).");
  process.exit(1);
}
console.log(`[installation] ${installation().name}: ${describe(installation()).map(([k, v]) => `${k}: ${v}`).join("; ")}`);
await migrate({ log: (m) => console.log(`[migrate] ${m}`) });
await reloadCanaries();
await signingKey();
startSweep(pool);
setInterval(() => sweepSignupSessions(pool).catch((e) => console.error("[signup] sweep:", e.message)), 3600_000).unref();
startRetentionSweep({ tx, deleteLogin: (sub) => keycloakAdmin.deleteUser(sub) });
startRetentionJobs({ tx, deleteLogin: (sub) => keycloakAdmin.deleteUser(sub) });
startHomeLapseSweep({ deleteLogin: (sub) => keycloakAdmin.deleteUser(sub) });
setInterval(() => sweepWebSessions(pool).catch((e) => console.error("[web] sweep:", e.message)), 3600_000).unref();
setInterval(() => sweepExports(pool).catch((e) => console.error("[exports] sweep:", e.message)), 3600_000).unref();
startAlerts(pool);
app.listen(config.port, () => console.log(`UMS listening on ${config.port} (public ${config.publicUrl})`));
