// Platform admin API, /v1/admin/*. Used by the UMS admin MCP server
// (../ums-mcp), so that Leroy can run UMS from Claude.
//
// Two rules hold for every route here:
//
// 1. Who: a Keycloak access token issued to an admin client (UMS_ADMIN_CLIENTS)
//    for this API's audience (UMS_ADMIN_AUDIENCE), whose UMS account is active
//    and has is_platform_admin. Anything else is refused, and refusals by a
//    known account are audited.
// 2. What leaves UMS: ids, codes, counts, statuses and dates. A person is
//    only ever shown as short_name(): first name + family initial ("Sara A.").
//    No emails, usernames, full names, PINs, birth dates or audit before/after
//    bodies. The redaction is done here, in SQL, so the MCP server (and Claude)
//    never receives more. Do not add a route that returns more.
//
// Every call, read or write, writes one audit_log row (capacity platform_admin,
// via_app ums-admin) in the same transaction as its changes.
import { Router } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config.js";
import { pool, query } from "./db.js";
import { audit, renamePerson, resetPin } from "./people.js";
import { howToReset, usedElsewhere } from "./usedelsewhere.js";
import { setLoginStatus } from "./closeaccount.js";
import * as keycloak from "./keycloak.js";
import { reopenAccount } from "./noschool.js";
import { aloneAccountOf, suspendUnderThirteen, unsuspendUnderThirteen } from "./underthirteen.js";
import { homeAccountOf, pauseHomeChild, restartHomeChild } from "./homeaccounts.js";
import { changeEmailText, changeEmails, checkChangeEmail, parentCount, queueChangeEmail } from "./parentemails.js";
import { planRemoval, removePerson } from "./removal.js";
import { rightsSummary, sendDataLink } from "./rights.js";
import { send as sendMail } from "./mailer.js";
import { planJobs, publicPlan } from "./retentionjobs.js";
import { breachContact, breachContactSummary, schoolSettings, setTotalsObjection } from "./schoolsettings.js";
import { createInvitation, inviteUrl, maskEmail, ROLES, sendInvitation } from "./invitations.js";
import { setSchoolRollout } from "./pilot.js";
import { archivePreview, archiveSchool, refuseIfArchived, unarchiveSchool } from "./archive.js";
import { classChoiceApps, schoolClasses, setLicensedClasses } from "./licensedclasses.js";
import { cleanExportUrl, cleanReturnUrl, pupilSignupValue, createApp } from "./apps.js";
import { newJoinCode, settleJoin } from "./classes.js";
import { checkPupilForm, loginFree, normaliseLogin } from "./signup.js";
import { addSchoolRole, isRoleKey, renameSchoolRole, requireSchoolRole, schoolRoleList, schoolRoles, schoolRolesPreview, setSchoolRoles, SCHOOL_ROLES } from "./schoolroles.js";
import { approveAppScopes, removeFieldGroup, schoolAccess, setAccessMode, setAccessRules, setAppScopes, setFieldGroup } from "./access.js";
import { functionsOverview, saveSwitches } from "./functions.js";
import { SIGN_IN_FLOWS, installation, requireFlow, saveAppFlows, savedSettings, saveSettings } from "./installation.js";
import { checkLogin } from "./canary.js";
import { adminLoginProblem, usedTwoStep } from "./adminlogin.js";
import { agreementState, currentAgreementVersion, endAgreement, publicAgreement, recordAgreement, schoolApps, setSchoolApp, startEmailCheck, verificationGaps } from "./agreements.js";

const kc = config.keycloak;
const kcIssuer = `${kc.publicUrl}/realms/${kc.realm}`;
const kcJwks = createRemoteJWKSet(new URL(`${kc.internalUrl}/realms/${kc.realm}/protocol/openid-connect/certs`));

const VIA = "ums-admin";
const CAPACITY = "platform_admin";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// --- input helpers -----------------------------------------------------------

function uuid(v, name) {
  if (v == null || v === "") return null;
  if (!UUID.test(String(v))) throw fail(400, "bad_request", `${name} must be a uuid`);
  return String(v);
}
const need = (v, name) => {
  if (v == null || v === "") throw fail(400, "bad_request", `${name} is required`);
  return v;
};
function oneOf(v, name, allowed, { required = false } = {}) {
  if (v == null || v === "") { if (required) throw fail(400, "bad_request", `${name} is required`); return null; }
  if (!allowed.includes(v)) throw fail(400, "bad_request", `${name} must be one of ${allowed.join(", ")}`);
  return v;
}
/** A standard role key or a school's own (custom_...), plus any `extra` keys allowed here. */
function roleKey(v, name, { required = false, extra = [] } = {}) {
  if (v == null || v === "") { if (required) throw fail(400, "bad_request", `${name} is required`); return null; }
  if (!isRoleKey(v) && !extra.includes(v)) throw fail(400, "bad_request", `${name} must be one of ${[...SCHOOL_ROLES, ...extra].join(", ")}, or a school's own role (custom_...)`);
  return v;
}
function num(v, name) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw fail(400, "bad_request", `${name} must be a whole number`);
  return n;
}
const CLASS_COLS = "id, school_id, group_id, code, name, subject, year_group, academic_year, join_code, join_policy, status";
function limit(q) {
  const n = Number(q.limit ?? 50);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 200) : 50;
}
const offset = (q) => Math.max(Number.parseInt(q.offset ?? "0", 10) || 0, 0);
function date(v, name) {
  if (v == null || v === "") return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw fail(400, "bad_request", `${name} must be a date`);
  return d.toISOString();
}

// --- auth ----------------------------------------------------------------------

async function adminAuth(req, _res, next) {
  try {
    // GDPR rule 24: an installation can switch the connector off for its
    // data (the UK's live installation does). Refused before the token is
    // even read, so nothing reaches Claude.
    if (!installation().adminConnector) {
      throw fail(403, "admin_connector_off", "The admin connector is switched off for this installation (UMS_ADMIN_CONNECTOR)");
    }
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Bearer ")) throw fail(401, "no_token", "Bearer token required");
    let payload;
    try {
      ({ payload } = await jwtVerify(h.slice(7), kcJwks, { issuer: kcIssuer, audience: config.admin.audience }));
    } catch (e) {
      throw fail(401, "bad_token", e.message);
    }
    await checkLogin(payload.sub, `admin ${req.method} ${req.path}`, req.ip);
    if (!config.admin.clients.includes(payload.azp)) throw fail(403, "unknown_client", `client ${payload.azp} may not use the admin API`);
    const acc = (await query(`select id, status, is_platform_admin from account where keycloak_sub = $1`, [payload.sub])).rows[0];
    if (!acc) throw fail(403, "no_account", "Signed in, but UMS has no account for this user");
    if (acc.status !== "active" || !acc.is_platform_admin) {
      await audit(pool, { actorAccount: acc.id, capacity: null, via: VIA, action: "admin.auth", outcome: "refused",
        after: { reason: acc.status !== "active" ? `account_${acc.status}` : "not_platform_admin", path: req.path } });
      throw fail(403, "forbidden", "Only an active platform admin can use the admin API");
    }
    const login = await adminLoginProblem(pool, acc, { twoStep: usedTwoStep(payload) });
    if (login) {
      await audit(pool, { actorAccount: acc.id, capacity: null, via: VIA, action: "admin.auth", outcome: "refused", after: { reason: login.code, path: req.path } });
      throw fail(403, login.code, login.text);
    }
    req.adminAccountId = acc.id;
    next();
  } catch (e) {
    next(e);
  }
}

// Every handler below is also kept in `ops` by its audit action, so UMS's
// own site admin pages (src/siteadmin.js) run exactly the same code, checks,
// redaction and audit rows as the Claude connector. Only via_app differs.
const ops = new Map();

function toError(e) {
  return e.status ? e : (e.code === "23505" ? fail(409, "conflict", e.detail ?? e.message)
    : e.code === "P0001" || e.code === "23514" || e.code === "23503" ? fail(400, "bad_request", e.message) : e);
}

/**
 * Runs one handler in a transaction plus one audit row.
 * handler(db, req, a) returns the JSON body; it fills `a` (target, group,
 * before/after) for the audit row. before/after stay inside UMS.
 * req needs adminAccountId, via, params, query and body.
 */
async function runOp(action, handler, req) {
  const a = { targetType: null, targetId: null, groupId: null, before: null, after: null };
  const client = await pool.connect();
  try {
    await client.query("begin");
    const body = await handler(client, req, a);
    await audit(client, { actorAccount: req.adminAccountId, capacity: CAPACITY, via: req.via, action, ...a });
    await client.query("commit");
    return body;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    const err = toError(e);
    await audit(pool, { actorAccount: req.adminAccountId, capacity: CAPACITY, via: req.via, action, ...a,
      before: null, after: { error: err.code ?? "internal" }, outcome: (err.status ?? 500) < 500 ? "refused" : "error" }).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** An Express handler for one admin action (Bearer token, via ums-admin). */
function route(action, handler, { status = 200 } = {}) {
  if (ops.has(action)) throw new Error(`admin action ${action} defined twice`);
  ops.set(action, handler);
  return async (req, res, next) => {
    try {
      req.via = VIA;
      res.status(status).json(await runOp(action, handler, req));
    } catch (e) {
      next(e);
    }
  };
}

/**
 * An action for UMS's own site admin pages only, with no /v1/admin route, so
 * the Claude connector can't reach it: making logins, changing names and
 * passwords (Leroy, Dec 3: no login creation or PIN resets through Claude;
 * Dec 12: password resets, but not PINs, are also POST /people/:id/password).
 */
function webOnly(action, handler) {
  if (ops.has(action)) throw new Error(`admin action ${action} defined twice`);
  ops.set(action, handler);
}

// Keycloak calls for the web-only actions; tests swap in a fake.
let kcUsers = keycloak;
export const _setAdminKeycloak = (k) => { kcUsers = k ?? keycloak; };
// Email UMS sends for admin actions; tests swap in a fake.
let mailer = sendMail;
export const _setAdminMailer = (m) => { mailer = m ?? sendMail; };

/**
 * Runs an admin action for UMS's site admin pages. The caller has already
 * checked that accountId is an active platform admin (src/siteadmin.js);
 * this checks again inside UMS so a mistake there can't skip it.
 */
export async function adminOp(action, { accountId, params = {}, query = {}, body = {}, via = WEB_VIA }) {
  const handler = ops.get(action);
  if (!handler) throw new Error(`no admin action ${action}`);
  const acc = (await pool.query(`select status, is_platform_admin from account where id = $1`, [accountId])).rows[0];
  if (!acc || acc.status !== "active" || !acc.is_platform_admin) throw fail(403, "forbidden", "Only an active site admin can do this");
  return runOp(action, handler, { adminAccountId: accountId, via, params, query, body });
}
export const WEB_VIA = "ums-admin-web";

const one = async (db, sql, params, what) => {
  const row = (await db.query(sql, params)).rows[0];
  if (!row) throw fail(404, "not_found", `No such ${what}`);
  return row;
};

// Group names of a solo teacher or a personal group are usually a person's
// name, so those are replaced with a label and the owner's short name.
const GROUP_LABEL = `case when g.kind in ('solo_teacher','personal')
  then (case g.kind when 'solo_teacher' then 'Solo teacher' else 'Personal' end)
       || coalesce(': ' || (select short_name(op.given_name, op.family_name) from person op
                             join group_role gr on gr.person_id = op.id and gr.role = 'owner'
                            where op.group_id = g.id limit 1), '')
  else g.name end`;
// Same for a solo teacher's hidden personal school.
const SCHOOL_LABEL = `case when s.is_personal then 'Personal school' else s.name end`;

// How a login signs in, from the login alone (no Keycloak call): email and
// password when it has no username (a username can have an email beside it); a username and password (pupils who joined by class link); or a
// pupil card, whose username is "<school code>.<pupil id>" (the dot never
// appears in a chosen username) and which signs in with a PIN. The site admin
// person page asks Keycloak for the exact methods.
const SIGN_IN = `case when acc.username is null then 'email'
  when acc.username like '%.%' then 'pin' else 'username' end`;

const inviteView = (i) => ({ id: i.id, role: i.role, email: maskEmail(i.email), sent: Boolean(i.sent_at), expires_at: i.expires_at,
  status: i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : new Date(i.expires_at) < new Date() ? "expired" : "open" });

// A group's licences: per app (and its base plan for every app), the latest
// paid or trial subscription, whether it is running or has lapsed. The
// default free plan is not a licence. No people here: plans, statuses, dates.
const LICENCE_STATE = { trial: "trial", active: "active", past_due: "past_due", paused: "paused", lapsed: "lapsed" };
export function licenceState(r, now = new Date()) {
  if (r.status !== "active") return r.ended_reason === "paddle_paused" ? LICENCE_STATE.paused : LICENCE_STATE.lapsed;
  if (r.ends_at && new Date(r.ends_at) <= now) return LICENCE_STATE.lapsed;
  if (r.is_trial) return LICENCE_STATE.trial;
  if (r.paddle_status === "past_due") return LICENCE_STATE.past_due;
  if (r.paddle_status === "paused") return LICENCE_STATE.paused;
  return LICENCE_STATE.active;
}
const LICENCE_ORDER = { active: 0, trial: 1, past_due: 2, paused: 3, lapsed: 4 };
async function groupLicences(db, groupIds) {
  const byGroup = new Map(groupIds.map((g) => [g, []]));
  if (!groupIds.length) return byGroup;
  const rows = (await db.query(
    `select distinct on (s.group_id, s.scope) s.group_id, s.scope, coalesce(a.name, 'All apps') as app_name,
            s.plan_code, p.name as plan_name, s.status, s.source, s.is_trial, s.paddle_status, s.starts_at, s.ends_at, s.ended_reason
       from subscription s join plan p on p.code = s.plan_code left join app a on a.code = s.scope
      where s.group_id = any($1::uuid[]) and not p.is_default
      order by s.group_id, s.scope, s.starts_at desc, s.id`, [groupIds])).rows;
  for (const r of rows) {
    byGroup.get(r.group_id)?.push({ app: r.scope === "*" ? null : r.scope, app_name: r.app_name, plan_code: r.plan_code, plan_name: r.plan_name,
      state: licenceState(r), source: r.source, starts_at: r.starts_at, ends_at: r.ends_at, ended_reason: r.ended_reason });
  }
  for (const list of byGroup.values()) list.sort((x, y) => LICENCE_ORDER[x.state] - LICENCE_ORDER[y.state] || String(x.app_name).localeCompare(y.app_name));
  return byGroup;
}

export const admin = Router();
admin.use(adminAuth);

// --- overview ------------------------------------------------------------------

admin.get("/overview", route("admin.read.overview", async (db) => {
  const r = (await db.query(`select
      (select count(*) from "group" where status = 'active')::int as groups_active,
      (select json_object_agg(kind, n) from (select kind, count(*)::int n from "group" where status = 'active' group by kind) k) as groups_by_kind,
      (select json_object_agg(verification, n) from (select verification, count(*)::int n from school where not is_personal and status = 'active' group by verification) v) as schools_by_verification,
      (select count(*) from account where status = 'active')::int as accounts_active,
      (select count(*) from person where status = 'active')::int as people_active,
      (select json_object_agg(role, n) from (select role, count(*)::int n from membership where status = 'active' group by role) m) as active_memberships_by_role,
      (select count(*) from membership where status = 'pending')::int as memberships_pending,
      (select count(*) from guardianship where status = 'pending')::int as guardianships_pending,
      (select count(*) from class where status = 'active')::int as classes_active,
      (select json_object_agg(plan_code, n) from (select plan_code, count(*)::int n from subscription where status = 'active' group by plan_code) p) as active_subscriptions_by_plan,
      (select count(*) from activity_event where occurred_at > now() - interval '7 days')::int as activity_events_7d`)).rows[0];
  return r;
}));

// --- groups --------------------------------------------------------------------

admin.get("/groups", route("admin.read.groups", async (db, req) => {
  const q = req.query;
  const rows = (await db.query(
    `select g.id, g.kind, ${GROUP_LABEL} as name, g.country_code, g.status, g.created_at,
            (select count(*) from school s where s.group_id = g.id and not s.is_personal)::int as schools,
            (select count(*) from person p where p.group_id = g.id and p.status = 'active')::int as people,
            (select count(*) from class c where c.group_id = g.id and c.status = 'active')::int as classes,
            (select plan_code from subscription sub where sub.group_id = g.id and sub.status = 'active' and sub.scope = '*') as plan,
            (select coalesce(json_object_agg(sub.scope, sub.plan_code), '{}') from subscription sub
              where sub.group_id = g.id and sub.status = 'active' and sub.scope <> '*') as app_plans
       from "group" g
      where ($1::text is null or g.kind = $1) and ($2::text is null or g.status = $2)
        and ($3::text is null or (g.kind not in ('solo_teacher','personal') and g.name ilike '%' || $3 || '%'))
      order by g.created_at desc limit $4 offset $5`,
    [oneOf(q.kind, "kind", ["organisation", "school", "solo_teacher", "personal"]), oneOf(q.status, "status", ["active", "cancelled", "pending_deletion", "deleted"]),
     q.q || null, limit(q), offset(q)])).rows;
  return { groups: rows };
}));

admin.get("/groups/:id", route("admin.read.group", async (db, req, a) => {
  const id = uuid(req.params.id, "group id");
  Object.assign(a, { targetType: "group", targetId: id, groupId: id });
  const g = await one(db, `select g.id, g.kind, ${GROUP_LABEL} as name, g.country_code, g.default_locale, g.timezone, g.status,
                                  g.cancelled_at, g.delete_after, g.created_at
                             from "group" g where g.id = $1`, [id], "group");
  const schools = (await db.query(
    `select s.id, ${SCHOOL_LABEL} as name, s.short_code, s.is_personal, s.verification, s.status, s.city,
            (select count(*) from class c where c.school_id = s.id and c.status = 'active')::int as classes,
            (select json_object_agg(role, n) from (select m.role, count(*)::int n from membership m
                where m.school_id = s.id and m.status = 'active' group by m.role) r) as members_by_role
       from school s where s.group_id = $1 order by s.name`, [id])).rows;
  const group_admins = (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, gr.role
       from group_role gr join person p on p.id = gr.person_id where p.group_id = $1 order by gr.role`, [id])).rows;
  const subscription = (await db.query(
    `select id, scope, plan_code, status, source, is_trial, starts_at, ends_at, ended_reason, paddle_status, paddle_subscription_id
       from subscription where group_id = $1 order by starts_at desc limit 5`, [id])).rows;
  const st = await agreementState(db, id);
  return { group: g, schools, group_admins, subscriptions: subscription,
    data_agreement: { state: st.state, read_only_until: st.read_only_until, current: st.agreement && st.state === "active" ? publicAgreement(st.agreement) : null } };
}));

// --- schools -------------------------------------------------------------------

admin.get("/schools", route("admin.read.schools", async (db, req) => {
  const q = req.query;
  const rows = (await db.query(
    `select s.id, s.group_id, s.name, s.short_code, s.verification, s.status, s.website, s.email_domain, s.country_code, s.city,
            s.verified_at, s.verification_note, s.contact_email_confirmed_at is not null as school_email_confirmed, s.rollout, s.pilot_until, s.archived_at,
            (select count(*) from membership m where m.school_id = s.id and m.status = 'active')::int as active_members,
            (select count(*) from membership m where m.school_id = s.id and m.status = 'pending')::int as pending_members
       from school s
      where not s.is_personal
        and ($1::text is null or s.verification = $1) and ($2::uuid is null or s.group_id = $2)
        and ($3::text is null or s.name ilike '%' || $3 || '%' or s.short_code ilike $3 || '%')
        -- Archived schools are hidden unless asked for (Leroy, Dec 11 2026).
        and ($6::text = 'all' or s.status = $6)
      order by s.name limit $4 offset $5`,
    [oneOf(q.verification, "verification", ["unverified", "verified", "rejected"]), uuid(q.group_id, "group_id"), q.q || null, limit(q), offset(q),
     oneOf(q.status, "status", ["active", "archived", "all"]) ?? "active"])).rows;
  const states = new Map();
  for (const s of rows) {
    if (!states.has(s.group_id)) states.set(s.group_id, await agreementState(db, s.group_id));
    const st = states.get(s.group_id);
    s.data_agreement = { state: st.state, is_interim: st.agreement?.is_interim ?? null, read_only_until: st.read_only_until };
  }
  const licences = await groupLicences(db, [...states.keys()]);
  for (const s of rows) s.licences = licences.get(s.group_id) ?? [];
  return { schools: rows };
}));

/** One school: details, data agreement, apps, staff invitations and its school admins (short names). */
admin.get("/schools/:id", route("admin.read.school", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db,
    `select s.id, s.group_id, s.name, s.short_code, s.verification, s.status, s.website, s.email_domain, s.country_code, s.city,
            s.verified_at, s.verification_note, s.contact_email_confirmed_at is not null as school_email_confirmed, s.rollout, s.pilot_until,
            s.archived_at, s.archive_note,
            (select count(*) from class c where c.school_id = s.id and c.archived_with_school)::int as classes_archived_with_school,
            (select count(*) from membership m where m.school_id = s.id and m.suspended_with_school)::int as members_archived_with_school,
            g.kind as group_kind, ${GROUP_LABEL} as group_name,
            (select count(*) from school o where o.group_id = s.group_id and not o.is_personal)::int as schools_in_group,
            (select count(*) from class c where c.school_id = s.id and c.status = 'active')::int as classes,
            (select coalesce(json_object_agg(role, n), '{}') from (select m.role, count(*)::int n from membership m
                where m.school_id = s.id and m.status = 'active' group by m.role) r) as members_by_role,
            (select count(*) from membership m where m.school_id = s.id and m.status = 'pending')::int as pending_members
       from school s join "group" g on g.id = s.group_id where s.id = $1 and not s.is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const st = await agreementState(db, s.group_id);
  const agreements = (await db.query(
    `select sa.*, short_name(p.given_name, p.family_name) as signer
       from school_agreement sa left join person p on p.id = sa.signer_person_id
      where sa.group_id = $1 order by sa.signed_at desc`, [s.group_id])).rows;
  const school_admins = (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name
       from membership m join person p on p.id = m.person_id
      where m.school_id = $1 and m.role = 'school_admin' and m.status = 'active' and p.status = 'active' order by 2`, [id])).rows;
  const invitations = (await db.query(
    `select id, role, email, sent_at, expires_at, accepted_at, revoked_at from invitation
      where school_id = $1 and role not in ('pupil','guardian','group_admin') order by expires_at desc limit 50`, [id])).rows;
  const licences = (await groupLicences(db, [s.group_id])).get(s.group_id);
  // GDPR day 3 (src/schoolsettings.js): the school's own settings, and its
  // breach contact without addresses or numbers (the connector sees this too).
  const settings = (await schoolSettings(db, id)).values;
  const breach_contact = breachContactSummary(await breachContact(db, id));
  return { school: s, roles: await schoolRoles(db, id), role_list: await schoolRoleList(db, id), school_admins, apps: await schoolApps(db, id), licences,
    settings, breach_contact,
    data_agreement: { state: st.state, read_only_until: st.read_only_until, needs_new_version: st.needs_new_version,
      current: st.agreement && st.state === "active" ? publicAgreement(st.agreement) : null, current_version: currentAgreementVersion(),
      history: agreements.map((r) => ({ ...publicAgreement(r), signer: r.signer ?? null, signer_person_id: r.signer_person_id, recorded: r.method === "recorded" })) },
    invitations: invitations.map(inviteView) };
}));

/** Creates a school. Without group_id, it is a standalone school: a new group of kind "school" on the free plan. */
admin.post("/schools", route("admin.school.create", async (db, req, a) => {
  const b = req.body ?? {};
  const name = need(b.name?.trim(), "name");
  const code = need(b.short_code?.trim().toLowerCase(), "short_code");
  if (!/^[a-z0-9-]{3,30}$/.test(code)) throw fail(400, "bad_request", "short_code must be 3-30 lowercase letters, digits or -");
  const country = need(b.country_code?.trim().toUpperCase(), "country_code");
  if (!/^[A-Z]{2}$/.test(country)) throw fail(400, "bad_request", "country_code must be two letters, e.g. SA");
  let groupId = uuid(b.group_id, "group_id");
  if (groupId) {
    await one(db, `select id from "group" where id = $1 and kind in ('organisation','school') and status = 'active'`, [groupId], "active organisation or school group");
  } else {
    groupId = (await db.query(`insert into "group" (kind, name, country_code, created_by_account) values ('school', $1, $2, $3) returning id`,
      [name, country, req.adminAccountId])).rows[0].id;
    await db.query(`insert into subscription (group_id, plan_code, status, created_by, source)
                    select $1, code, 'active', $2, 'default' from plan where is_default and active limit 1`, [groupId, req.adminAccountId]);
  }
  const s = (await db.query(
    `insert into school (group_id, name, short_code, website, email_domain, country_code, city)
     values ($1,$2,$3,$4,$5,$6,$7) returning id, group_id, name, short_code, verification, website, email_domain, country_code, city`,
    [groupId, name, code, b.website?.trim() || null, b.email_domain?.trim().toLowerCase() || null, country, b.city?.trim() || null])).rows[0];
  for (const m of ["email_password", "pupil_pin"]) {
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1, $2, true)`, [s.id, m]);
  }
  Object.assign(a, { targetType: "school", targetId: s.id, groupId, after: s });
  return { school: s, created_group: !b.group_id };
}), );

/** School verification: Leroy checks the website and school-domain email by hand, then records the decision. */
admin.post("/schools/:id/verification", route("admin.school.verify", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const decision = oneOf(req.body?.decision, "decision", ["verified", "rejected", "unverified"], { required: true });
  const before = await one(db, `select id, group_id, verification, verification_note, website, email_domain, contact_email, contact_email_confirmed_at
                                  from school where id = $1 and not is_personal for update`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: before.group_id, before: { verification: before.verification } });
  // Verified needs a website, the school's email domain and a confirmed address on it (send_school_email_check).
  const gaps = decision === "verified" && before.verification !== "verified" ? verificationGaps(before) : [];
  if (gaps.length) throw fail(409, "verification_incomplete", `Not ready to verify. Missing: ${gaps.join(", ")}. Set website/email_domain with update_school, then send_school_email_check.`);
  const s = (await db.query(
    `update school set verification = $2, verification_note = $3,
            verified_by = case when $2 = 'unverified' then null else $4::uuid end,
            verified_at = case when $2 = 'unverified' then null else now() end
      where id = $1 returning id, name, verification, verification_note, verified_at, website, email_domain`,
    [id, decision, req.body?.note?.trim() || null, req.adminAccountId])).rows[0];
  a.after = { verification: s.verification, verification_note: s.verification_note };
  return { school: s };
}));

// --- classes -------------------------------------------------------------------

/** Text to look for with ilike (wildcards typed by people are matched as text), or null. */
const likeText = (v) => (String(v ?? "").trim() ? String(v).trim().slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`) : null);

admin.get("/classes", route("admin.read.classes", async (db, req, a) => {
  const q = req.query;
  const schoolId = uuid(q.school_id, "school_id");
  const groupId = uuid(q.group_id, "group_id");
  if (!schoolId && !groupId) throw fail(400, "bad_request", "send school_id or group_id");
  Object.assign(a, { groupId, targetType: schoolId ? "school" : "group", targetId: schoolId ?? groupId });
  const rows = (await db.query(
    `select c.id, c.school_id, c.group_id, c.code, c.name, c.subject, c.year_group, c.academic_year, c.join_code, c.join_policy, c.status,
            (select count(*) from class_member cm where cm.class_id = c.id and cm.role = 'teacher' and cm.status = 'active')::int as teachers,
            (select count(*) from class_member cm where cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'active')::int as pupils,
            (select count(*) from class_member cm where cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'pending')::int as waiting
       from class c
      where ($1::uuid is null or c.school_id = $1) and ($2::uuid is null or c.group_id = $2)
        and ($3::text is null or c.status = $3)
        and ($6::text is null or concat_ws(' ', c.code, c.name, c.subject) ilike '%' || $6 || '%' escape '\\')
      order by c.code limit $4 offset $5`,
    [schoolId, groupId, oneOf(q.status, "status", ["active", "archived"]), limit(q), offset(q), likeText(q.q)])).rows;
  return { classes: rows };
}));

admin.post("/classes", route("admin.class.create", async (db, req, a) => {
  const b = req.body ?? {};
  const schoolId = uuid(need(b.school_id, "school_id"), "school_id");
  const school = await one(db, `select id, group_id from school where id = $1 and status = 'active' and verification = 'verified' and not is_personal`,
    [schoolId], "active verified school");
  const joinPolicy = oneOf(b.join_policy, "join_policy", ["open", "approval", "closed"]) ?? "approval";
  // A join code like a teacher's class, so pupils can join it too.
  let c;
  for (let i = 0; !c; i++) {
    await db.query("savepoint new_class");
    try {
      c = (await db.query(
        `insert into class (school_id, group_id, name, code, subject, year_group, academic_year, join_code, join_policy)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning ${CLASS_COLS}`,
        [school.id, school.group_id, need(b.name?.trim(), "name"), b.code?.trim() || null, b.subject?.trim() || null,
         num(b.year_group, "year_group"), num(b.academic_year, "academic_year"), newJoinCode(), joinPolicy])).rows[0];
    } catch (e) {
      await db.query("rollback to savepoint new_class");
      if (e.code === "23505" && /join_code/.test(e.constraint ?? e.detail ?? "") && i < 5) continue;
      if (e.code === "23505") throw fail(409, "class_code_taken", "A class with that code already exists in this school");
      throw e;
    }
  }
  Object.assign(a, { targetType: "class", targetId: c.id, groupId: c.group_id, after: c });
  return { class: c };
}), );

admin.patch("/classes/:id", route("admin.class.update", async (db, req, a) => {
  const id = uuid(req.params.id, "class id");
  const b = req.body ?? {};
  const before = await one(db, `select id, school_id, group_id, name, code, subject, year_group, academic_year, join_policy, status from class where id = $1 for update`, [id], "class");
  Object.assign(a, { targetType: "class", targetId: id, groupId: before.group_id, before });
  if (b.status === "active" && before.status !== "active") await refuseIfArchived(db, before.school_id, "enable one of its classes");
  let c;
  try {
    await db.query("savepoint upd_class");
    c = (await db.query(
      `update class set name = coalesce($2, name), code = coalesce($3, code), subject = coalesce($4, subject),
              year_group = coalesce($5, year_group), academic_year = coalesce($6, academic_year), status = coalesce($7, status),
              join_policy = coalesce($8, join_policy)
        where id = $1 returning ${CLASS_COLS}`,
      [id, b.name?.trim() || null, b.code?.trim() || null, b.subject?.trim() || null, num(b.year_group, "year_group"), num(b.academic_year, "academic_year"),
       oneOf(b.status, "status", ["active", "archived"]), oneOf(b.join_policy, "join_policy", ["open", "approval", "closed"])])).rows[0];
  } catch (e) {
    await db.query("rollback to savepoint upd_class");
    if (e.code === "23505") throw fail(409, "class_code_taken", "A class with that code already exists in this school");
    throw e;
  }
  a.after = c;
  return { class: c };
}));

/** One class and everyone in it (id + "Sara A." only). */
admin.get("/classes/:id", route("admin.read.class", async (db, req, a) => {
  const id = uuid(req.params.id, "class id");
  const c = await one(db, `select ${CLASS_COLS} from class where id = $1`, [id], "class");
  Object.assign(a, { targetType: "class", targetId: id, groupId: c.group_id });
  const members = (await db.query(
    `select cm.person_id, short_name(p.given_name, p.family_name) as name, cm.role, cm.status
       from class_member cm join person p on p.id = cm.person_id
      where cm.class_id = $1 and ($2 or cm.status <> 'left')
      order by cm.role desc, cm.status, p.given_name, p.family_name, p.id`, [id, req.query.include_left === "true"])).rows;
  return { class: c, members };
}));

admin.post("/classes/:id/members", route("admin.class.add_member", async (db, req, a) => {
  const classId = uuid(req.params.id, "class id");
  const personId = uuid(need(req.body?.person_id, "person_id"), "person_id");
  const role = oneOf(req.body?.role, "role", ["teacher", "pupil"], { required: true });
  const cls = await one(db, `select id, group_id, school_id from class where id = $1 and status = 'active'`, [classId], "active class");
  // The person needs an active membership in the class's school in that role.
  const m = (await db.query(`select 1 from membership where person_id = $1 and school_id = $2 and role = $3 and status = 'active'`,
    [personId, cls.school_id, role])).rows[0];
  if (!m) throw fail(409, "no_membership", `That person is not an active ${role} at the class's school`);
  await db.query(
    `insert into class_member (class_id, person_id, role, status, added_by) values ($1,$2,$3,'active',null)
     on conflict (class_id, person_id, role) do update set status = 'active', left_at = null`, [classId, personId, role]);
  Object.assign(a, { targetType: "person", targetId: personId, groupId: cls.group_id, after: { class_id: classId, role } });
  return { ok: true, class_id: classId, person_id: personId, role };
}));

// --- import pupils (and optionally teachers) from another class (Leroy, Dec 11 2026) ---
// Copies who is in one class into another class of the same school: a new
// class for next year, say, starts with last year's pupils. Only people
// still active at the school in that role are copied; people already in the
// class are skipped. Nobody is taken out of either class.

const IMPORT_ROLES = ["pupil", "teacher"];
function importRoles(v) {
  const list = [v ?? "pupil"].flat().flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
  for (const r of list) oneOf(r, "roles", IMPORT_ROLES);
  return list.length ? [...new Set(list)] : ["pupil"];
}

/** Who would be copied from `fromId` into `toId`, and who is skipped and why. */
async function importPlan(db, toId, fromId, roles) {
  const to = await one(db, `select ${CLASS_COLS} from class where id = $1`, [toId], "class");
  const from = await one(db, `select ${CLASS_COLS} from class where id = $1`, [uuid(need(fromId, "from_class_id"), "from_class_id")], "class to import from");
  if (from.id === to.id) throw fail(400, "bad_request", "Choose a different class to import from");
  if (from.school_id !== to.school_id) throw fail(409, "other_school", "Both classes must be at the same school");
  const rows = (await db.query(
    `select cm.person_id, cm.role, short_name(p.given_name, p.family_name) as name,
            exists (select 1 from membership m where m.person_id = cm.person_id and m.school_id = $3 and m.role = cm.role and m.status = 'active') as at_school,
            exists (select 1 from class_member t where t.class_id = $1 and t.person_id = cm.person_id and t.role = cm.role and t.status = 'active') as already_in
       from class_member cm join person p on p.id = cm.person_id
      where cm.class_id = $2 and cm.status = 'active' and cm.role = any($4::text[])
      order by cm.role desc, p.given_name, p.family_name, p.id`, [to.id, from.id, to.school_id, roles])).rows;
  const add = rows.filter((r) => r.at_school && !r.already_in).map(({ person_id, role, name }) => ({ person_id, role, name }));
  return { class: to, from_class: from, roles, to_add: add,
    already_in: rows.filter((r) => r.already_in).length, not_at_school: rows.filter((r) => !r.at_school && !r.already_in).length };
}

/** A look before importing: who would be added, how many skipped. Changes nothing. */
admin.get("/classes/:id/import", route("admin.read.class_import", async (db, req, a) => {
  const plan = await importPlan(db, uuid(req.params.id, "class id"), req.query.from_class_id, importRoles(req.query.roles));
  Object.assign(a, { targetType: "class", targetId: plan.class.id, groupId: plan.class.group_id });
  return plan;
}));

admin.post("/classes/:id/import", route("admin.class.import_members", async (db, req, a) => {
  const id = uuid(req.params.id, "class id");
  await db.query(`select 1 from class where id = $1 for update`, [id]);
  const plan = await importPlan(db, id, req.body?.from_class_id, importRoles(req.body?.roles));
  Object.assign(a, { targetType: "class", targetId: id, groupId: plan.class.group_id });
  if (plan.class.status !== "active") throw fail(409, "class_disabled", "The class is disabled. Enable it before importing people into it");
  await refuseIfArchived(db, plan.class.school_id, "add people to its classes");
  for (const p of plan.to_add) {
    await db.query(
      `insert into class_member (class_id, person_id, role, status, added_by) values ($1,$2,$3,'active',null)
       on conflict (class_id, person_id, role) do update set status = 'active', left_at = null`, [id, p.person_id, p.role]);
  }
  a.after = { from_class_id: plan.from_class.id, roles: plan.roles, added: plan.to_add.length,
    added_people: plan.to_add.map((p) => ({ person_id: p.person_id, role: p.role })),
    skipped_already_in: plan.already_in, skipped_not_at_school: plan.not_at_school };
  return { ok: true, class_id: id, from_class_id: plan.from_class.id, roles: plan.roles, added: plan.to_add.length,
    already_in: plan.already_in, not_at_school: plan.not_at_school };
}));

/** Says yes or no to a pupil waiting to join a class by its link or code. */
admin.post("/classes/:id/join-requests/:personId/:verb", route("admin.class.decide_join", async (db, req, a) => {
  const classId = uuid(req.params.id, "class id");
  const personId = uuid(req.params.personId, "person id");
  const verb = oneOf(req.params.verb, "verb", ["approve", "reject"], { required: true });
  const cls = await one(db, `select * from class where id = $1`, [classId], "class");
  Object.assign(a, { targetType: "person", targetId: personId, groupId: cls.group_id, after: { class_id: classId, decision: verb } });
  if (verb === "approve") await refuseIfArchived(db, cls.school_id, "let anyone into its classes");
  return settleJoin(db, { cls, personId, approve: verb === "approve" });
}));

admin.delete("/classes/:id/members/:personId", route("admin.class.remove_member", async (db, req, a) => {
  const classId = uuid(req.params.id, "class id");
  const personId = uuid(req.params.personId, "person id");
  const role = oneOf(req.query.role, "role", ["teacher", "pupil"], { required: true });
  const cls = await one(db, `select id, group_id from class where id = $1`, [classId], "class");
  const r = await db.query(`update class_member set status = 'left', left_at = now()
                             where class_id = $1 and person_id = $2 and role = $3 and status <> 'left'`, [classId, personId, role]);
  if (!r.rowCount) throw fail(404, "not_found", "That person is not in the class in that role");
  Object.assign(a, { targetType: "person", targetId: personId, groupId: cls.group_id, after: { class_id: classId, role, status: "left" } });
  return { ok: true };
}));

// --- people --------------------------------------------------------------------

admin.get("/people", route("admin.read.people", (db, req, a) => findPeople(db, req.query, a)));

/**
 * The people list. `login` (site admin pages only, see admin.read.people_by_login) keeps people whose
 * login email or username contains it; the connector's /v1 route never passes one.
 */
async function findPeople(db, q, a, { login = null, text = null } = {}) {
  const groupId = uuid(q.group_id, "group_id");
  const schoolId = uuid(q.school_id, "school_id");
  const classId = uuid(q.class_id, "class_id");
  // Across all of UMS by the start of a first name (2+ letters), or within a group, school or class.
  if (!groupId && !schoolId && !classId && !login && !text && String(q.first_name ?? "").trim().length < 2) throw fail(400, "bad_request", "send group_id, school_id, class_id or 2+ letters of a first_name");
  if (groupId || schoolId || classId) Object.assign(a, { groupId, targetType: classId ? "class" : schoolId ? "school" : "group", targetId: classId ?? schoolId ?? groupId });
  const role = roleKey(q.role, "role", { extra: ["guardian"] });
  const rows = (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, p.group_id, p.status,
            ${SIGN_IN} as sign_in,
            acc.status as account_status, acc.last_login_at,
            coalesce((select json_agg(json_build_object('school_id', m.school_id, 'role', m.role, 'role_name', school_role_label(m.school_id, m.role), 'status', m.status) order by m.role)
                        from membership m where m.person_id = p.id and m.status in ('pending','invited','active','suspended')), '[]') as memberships,
            coalesce((select json_agg(json_build_object('class_id', c.id, 'code', c.code, 'name', c.name) order by c.code, c.name)
                        from class_member cm join class c on c.id = cm.class_id
                       where cm.person_id = p.id and cm.status = 'active' and c.status = 'active'
                         and ($2::uuid is null or c.school_id = $2)), '[]') as classes,
            (select count(*) from guardianship g where g.pupil_person_id = p.id and g.status = 'active')::int as guardians,
            (select count(*) from guardianship g where g.guardian_person_id = p.id and g.status = 'active')::int as children
       from person p join account acc on acc.id = p.account_id
      where ($1::uuid is null or p.group_id = $1)
        and ($2::uuid is null or exists (select 1 from membership m where m.person_id = p.id and m.school_id = $2 and m.status <> 'left'))
        and ($3::uuid is null or exists (select 1 from class_member cm where cm.person_id = p.id and cm.class_id = $3 and cm.status = 'active'))
        and ($4::text is null
             or ($4 = 'guardian' and exists (select 1 from guardianship g where g.guardian_person_id = p.id and g.status <> 'revoked'))
             or exists (select 1 from membership m where m.person_id = p.id and m.role = $4 and m.status <> 'left'
                        and ($2::uuid is null or m.school_id = $2)))
        and ($5::text is null or p.status = $5)
        and ($6::text is null or p.given_name ilike $6 || '%')
        and ($9::text is null or strpos(lower(coalesce(acc.email, '')), $9) > 0 or strpos(lower(coalesce(acc.username, '')), $9) > 0)
        and ($10::text is null or lower(p.given_name) like $11 || '%' or lower(p.family_name) like $11 || '%'
             or strpos(lower(coalesce(acc.email, '')), $10) > 0 or strpos(lower(coalesce(acc.username, '')), $10) > 0)
      order by p.given_name, p.family_name, p.id limit $7 offset $8`,
    [groupId, schoolId, classId, role, oneOf(q.status, "status", ["active", "left", "pending_deletion"]), String(q.first_name ?? "").trim() || null, limit(q), offset(q),
     login ? String(login).trim().toLowerCase() : null,
     text ? String(text).trim().toLowerCase() : null,
     text ? String(text).trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`) : null])).rows;
  return { people: rows };
}

/**
 * The people list filtered by part of a login email or username (Leroy, Dec 11 2026). Site admin
 * pages only: the connector must not look people up by email. The list still shows names as first
 * name + initial, and the audit keeps only that a login filter was used, never the text.
 */
/**
 * The people list filtered by one box that matches the start of a first or family name, or part of
 * a login email or username (adding people to a class; Leroy, Dec 11 2026). Site admin pages only,
 * for the same reason as admin.read.people_by_login; the audit keeps only that it was used.
 */
/** The school's breach contact with its addresses and phone: site admin pages only, for the breach procedure. */
webOnly("admin.read.breach_contact", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const b = await breachContact(db, id);
  return { breach_contact: { ...breachContactSummary(b), extra_email: b.extra_email, phone: b.phone, recipients: b.recipients } };
});

webOnly("admin.read.people_search", async (db, req, a) => {
  const text = String(req.query?.text ?? "").trim();
  if (!text || text.length > 254) throw fail(400, "bad_request", "send 1 to 254 characters of a name, email or username");
  const { text: _, ...q } = req.query;
  const out = await findPeople(db, q, a, { text });
  a.after = { ...(a.after ?? {}), text_filter: true, found: out.people.length };
  return out;
});

webOnly("admin.read.people_by_login", async (db, req, a) => {
  const login = String(req.query?.login ?? "").trim();
  if (login.length < 3 || login.length > 254) throw fail(400, "bad_request", "send 3 to 254 characters of an email or username");
  const { login: _, ...q } = req.query;
  const out = await findPeople(db, q, a, { login });
  a.after = { ...(a.after ?? {}), login_filter: true, found: out.people.length };
  return out;
});

admin.get("/people/:id", route("admin.read.person", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  const p = await one(db,
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, p.group_id, p.status, p.left_at, p.created_at,
            p.account_id, acc.status as account_status, acc.is_platform_admin, acc.last_login_at,
            ${SIGN_IN} as sign_in,
            (select count(*) from person o where o.account_id = p.account_id)::int as groups_for_this_account
       from person p join account acc on acc.id = p.account_id where p.id = $1`, [id], "person");
  Object.assign(a, { targetType: "person", targetId: id, groupId: p.group_id });
  const memberships = (await db.query(
    `select m.id as membership_id, m.school_id, ${SCHOOL_LABEL} as school, m.role, school_role_label(m.school_id, m.role) as role_name, m.status, m.year_group, m.requested_at, m.started_at, m.ended_at
       from membership m join school s on s.id = m.school_id where m.person_id = $1 order by m.status, m.role`, [id])).rows;
  const classes = (await db.query(
    `select c.id as class_id, c.code, c.name, cm.role, cm.status from class_member cm join class c on c.id = cm.class_id
      where cm.person_id = $1 order by cm.status, c.code`, [id])).rows;
  const guardians = (await db.query(
    `select g.id as guardianship_id, g.guardian_person_id as person_id, short_name(o.given_name, o.family_name) as name, g.relationship, g.status
       from guardianship g join person o on o.id = g.guardian_person_id where g.pupil_person_id = $1`, [id])).rows;
  const children = (await db.query(
    `select g.id as guardianship_id, g.pupil_person_id as person_id, short_name(o.given_name, o.family_name) as name, g.relationship, g.status
       from guardianship g join person o on o.id = g.pupil_person_id where g.guardian_person_id = $1`, [id])).rows;
  const group_roles = (await db.query(`select role from group_role where person_id = $1`, [id])).rows.map((r) => r.role);
  const h = await homeAccountOf(db, id); // a home account a parent made for this child
  const home = h && { paused_at: h.paused_at, ended_at: h.ended_at, delete_after: h.delete_after };
  return { person: p, group_roles, memberships, classes, guardians, children, home };
}));

// A child under 13 who signed up alone (src/underthirteen.js): from the person's page only.
webOnly("admin.read.signed_up_alone", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  Object.assign(a, { targetType: "person", targetId: id });
  const s = await aloneAccountOf(db, id);
  return { alone: s && { status: s.status, closed_at: s.closed_at, suspended_at: s.under_13_suspended_at, delete_after: s.delete_after } };
});
for (const [action, change] of [
  ["admin.under_13.suspend", (db, id) => suspendUnderThirteen(db, id, { kc: kcUsers })],
  ["admin.under_13.unsuspend", (db, id) => unsuspendUnderThirteen(db, id, { kc: kcUsers })],
]) {
  webOnly(action, async (db, req, a) => {
    const id = uuid(req.params.id, "person id");
    Object.assign(a, { targetType: "person", targetId: id });
    const r = await change(db, id);
    const { group_id, ...after } = r;
    Object.assign(a, { groupId: group_id, after });
    return r;
  });
}

// A dispute about a parent's permission (src/homeaccounts.js): from the person's page only.
for (const [action, change] of [["admin.home.pause", pauseHomeChild], ["admin.home.restart", restartHomeChild]]) {
  webOnly(action, async (db, req, a) => {
    const id = uuid(req.params.id, "person id");
    Object.assign(a, { targetType: "person", targetId: id });
    const r = await change(db, id, { kc: kcUsers });
    Object.assign(a, { groupId: r.group_id, after: { account_id: r.account_id, ...(r.sign_in === undefined ? {} : { sign_in: r.sign_in }) } });
    return r;
  });
}

// Emails to parents about a change (src/parentemails.js): from the site admin page only.
webOnly("admin.read.parent_emails", async (db) => ({ emails: await changeEmails(db), parents: await parentCount(db) }));
webOnly("admin.parent_email.check", async (db, req) => {
  const e = checkChangeEmail(req.body);
  return { email: e, text: changeEmailText(e), parents: await parentCount(db) };
});
webOnly("admin.parent_email.send", async (db, req, a) => {
  const e = checkChangeEmail(req.body);
  Object.assign(a, { targetType: "parent_change_email", targetId: e.id });
  const r = await queueChangeEmail(db, e, { createdBy: req.adminAccountId });
  a.after = { important: e.important, starts_on: e.starts_on, parents: r.parents };
  return r;
});

// Removing a person (duplicates and mistakes; see src/removal.js). The preview
// changes nothing; the removal needs confirm: true and refuses with the same
// blockers the preview shows. The audit row keeps ids and counts, no names.
const auditPlan = ({ person, removes, group, account }) => ({
  person_id: person.person_id, group_id: person.group_id, removes, group: { id: group.id, kind: group.kind, action: group.action },
  account: { id: account.id, action: account.action, other_people: account.other_people } });

admin.get("/people/:id/removal", route("admin.read.person_removal", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  const { _keycloakSub, ...plan } = await planRemoval(db, id, { adminAccountId: req.adminAccountId });
  Object.assign(a, { targetType: "person", targetId: id, groupId: plan.person.group_id });
  return { dry_run: true, ...plan,
    next: plan.can_remove ? "Nothing changed. Send confirm: true to remove." : "Nothing changed. This person cannot be removed until the blockers are dealt with." };
}));

admin.post("/people/:id/remove", route("admin.person.remove", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  Object.assign(a, { targetType: "person", targetId: id });
  if (req.body?.confirm !== true) throw fail(400, "confirm_required", "Send confirm: true to remove. Preview first with GET /people/:id/removal.");
  let r;
  try {
    // A rights request (GDPR rule 21) is a full erasure: the feed tells every app to delete its copy too.
    const reason = req.body?.reason === "rights_request" ? "rights_request" : "removed_by_admin";
    r = await removePerson(db, id, { adminAccountId: req.adminAccountId, deleteLogin: (sub) => kcUsers.deleteUser(sub), pupilLogins: true, reason });
  } catch (e) {
    if (e.plan) Object.assign(a, { groupId: e.plan.person.group_id });
    throw e;
  }
  Object.assign(a, { groupId: r.person.group_id, after: { ...auditPlan(r), reason: req.body?.reason === "rights_request" ? "rights_request" : "mistake" } });
  return r;
}));

// One person's rights requests (GDPR rule 21; src/rights.js): what UMS holds as
// counts, and a link emailed to their own address to download their data.
admin.get("/people/:id/rights", route("admin.read.person_rights", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  const r = await rightsSummary(db, id);
  Object.assign(a, { targetType: "person", targetId: id, groupId: r.person.group_id });
  return r;
}));

// A pupil or parent objects to anonymous totals (GDPR rule 11).
admin.put("/people/:id/totals-objection", route("admin.person.totals_objection", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  Object.assign(a, { targetType: "person", targetId: id });
  return await setTotalsObjection(db, { personId: id, objects: req.body?.objects, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
}));

admin.post("/people/:id/data-link", route("admin.person.data_link", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  Object.assign(a, { targetType: "person", targetId: id });
  const r = await sendDataLink(db, id, { mail: mailer });
  a.after = { sent: r.sent };
  return r;
}));

// Retention (GDPR rule 13; src/retentionjobs.js): what each job would delete now, and the last runs.
admin.get("/retention", route("admin.read.retention", async (db) => {
  const plan = publicPlan(await planJobs(db));
  const runs = (await db.query(`select id, ran_at, mode, results from retention_run order by id desc limit 10`)).rows;
  return { ...plan, recent_runs: runs.map((r) => ({ ...r, id: Number(r.id) })) };
}));

// --- users: web pages only (see webOnly) -----------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Makes a login and a person at a school, active at once: a Keycloak user
 * with the password the site admin typed, then account, person and membership.
 * The login is an email or a username. If anything after Keycloak fails, the
 * Keycloak user is removed again. The audit row keeps ids only, no names.
 */
webOnly("admin.person.create", async (db, req, a) => {
  requireFlow("school");
  const b = req.body ?? {};
  const schoolId = uuid(need(b.school_id, "school_id"), "school_id");
  const role = roleKey(b.role, "role", { required: true });
  // People are added only to verified schools (Leroy, Dec 5, 2026).
  const s = await one(db, `select id, group_id, country_code from school where id = $1 and status = 'active' and verification = 'verified' and not is_personal`,
    [schoolId], "active verified school");
  Object.assign(a, { targetType: "school", targetId: schoolId, groupId: s.group_id });
  await requireSchoolRole(db, schoolId, role);
  const given = String(b.given_name ?? "").trim().slice(0, 80) || null;
  const family = String(b.family_name ?? "").trim().slice(0, 80) || null;
  const login = normaliseLogin(b.login);
  const problem = checkPupilForm({ login, password: b.password, password2: b.password, given, family,
    // A pupil needs no name, and never signs in with an email address (GDPR rule 2).
    askNames: role !== "pupil", allowEmail: role !== "pupil" });
  if (problem) throw fail(400, "bad_request", problem.replace("Your password", "The password").replace("your username", "the login").replace("Type your", "Type the"));
  const isEmail = login.includes("@");
  if (isEmail && !EMAIL_RE.test(login)) throw fail(400, "bad_request", "That email address doesn't look right.");
  if (!(await loginFree(db, login, kcUsers))) throw fail(409, "login_taken", "That email or username already has a login. To add that person to this school, send a staff invitation instead.");
  const kcId = await kcUsers.createUser({ username: login, email: isEmail ? login : undefined, firstName: given ?? undefined, lastName: family ?? undefined,
    password: { value: String(b.password), temporary: b.temporary !== false } });
  try {
    const account = (await db.query(
      `insert into account (keycloak_sub, email, username, display_name, country_code) values ($1,$2,$3,$4,$5) returning id`,
      [kcId, isEmail ? login : null, isEmail ? null : login, [given, family].filter(Boolean).join(" ") || null, s.country_code])).rows[0];
    const person = (await db.query(`insert into person (account_id, group_id, given_name, family_name) values ($1,$2,$3,$4)
                                    returning id as person_id, short_name(given_name, family_name) as name`, [account.id, s.group_id, given, family])).rows[0];
    await db.query(`insert into membership (person_id, school_id, role, status, started_at, decided_at) values ($1,$2,$3,'active',now(),now())`,
      [person.person_id, schoolId, role]);
    a.after = { person_id: person.person_id, account_id: account.id, role, sign_in: isEmail ? "email" : "username", temporary_password: b.temporary !== false };
    return { person: { ...person, role } };
  } catch (e) {
    await kcUsers.deleteUser(kcId).catch(() => {});
    throw e;
  }
});

const loginOf = (db, personId) => one(db,
  `select p.id, p.group_id, p.given_name, p.family_name, acc.id as account_id, acc.keycloak_sub, acc.email, acc.username, acc.status,
          (select count(*) from person o where o.account_id = p.account_id)::int as people
     from person p join account acc on acc.id = p.account_id where p.id = $1 for update of p`, [personId], "person");

/** Changes a person's first or family name (blank = unchanged), in UMS and Keycloak. */
webOnly("admin.person.update", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  const p = await loginOf(db, id);
  Object.assign(a, { targetType: "person", targetId: id, groupId: p.group_id });
  const given = String(req.body?.given_name ?? "").trim().slice(0, 80) || p.given_name;
  const family = String(req.body?.family_name ?? "").trim().slice(0, 80) || p.family_name;
  if (given === p.given_name && family === p.family_name) return { person: { person_id: id, changed: false } };
  const r = await renamePerson(db, { personId: id, given, family, kc: kcUsers });
  a.after = { given_changed: given !== p.given_name, family_changed: family !== p.family_name };
  return { person: { ...r, changed: true } };
});

/**
 * Password help for one person's login:
 *   email: Keycloak emails a "choose a new password" link (logins with an email),
 *   set:   the site admin types a new password (temporary unless told otherwise),
 *   pin:   a new pupil-card PIN, returned once for the site admin to pass on.
 * A login also used outside one school group (src/usedelsewhere.js) gets set or pin only
 * from UMS's own pages, with `checked`: the last way in for someone with no other.
 */
async function passwordHelp(db, req, a, methods, { mayCheck = false } = {}) {
  const id = uuid(req.params.id, "person id");
  const method = oneOf(req.body?.method, "method", methods, { required: true });
  const p = await loginOf(db, id);
  Object.assign(a, { targetType: "person", targetId: id, groupId: p.group_id });
  if (p.account_id === req.adminAccountId) throw fail(409, "self", "Change your own password from your account, not here");
  if (p.status !== "active") throw fail(409, "bad_state", `This login is ${p.status}. Switch it back on first.`);
  if (!p.keycloak_sub) throw fail(409, "no_login", "This person has no login");
  if (method === "email") {
    if (!p.email) throw fail(409, "no_email", "This login has no email address. Set a new password instead.");
    await kcUsers.sendPasswordEmail(p.keycloak_sub);
    a.after = { method };
    return { ok: true, method };
  }
  const elsewhere = await usedElsewhere(db, id);
  if (elsewhere && !(mayCheck && req.body?.checked === true)) {
    throw Object.assign(fail(409, "used_elsewhere", `This login is also used outside this school or class, so a new ${method === "pin" ? "PIN" : "password"} would open that too. `
      + (elsewhere === "mr_salih" ? "They have no other way to reset it" : howToReset(elsewhere))
      + (mayCheck ? `${elsewhere === "mr_salih" ? "." : ""} If that doesn't work for them, check who is asking and tick the box.`
        : `${elsewhere === "mr_salih" ? ": check who is asking, then use" : " If that doesn't work for them, use"} the site admin pages.`)),
    { details: { reset_by: elsewhere } });
  }
  if (method === "pin") {
    if (!p.username) throw fail(409, "not_pin_pupil", "Only pupils who sign in with a pupil card have a PIN");
    const r = await resetPin(db, id, kcUsers);
    a.after = { method, ...(elsewhere ? { checked: true } : {}) };
    return { ok: true, method, username: r.username, pin: r.pin };
  }
  const pw = String(req.body?.password ?? "");
  if (pw.length < 8 || pw.length > 128) throw fail(400, "bad_request", "The new password needs 8 to 128 characters.");
  const logins = [p.email, p.username].filter(Boolean).map((x) => String(x).toLowerCase());
  if (logins.some((l) => pw.toLowerCase() === l || pw.toLowerCase() === l.split("@")[0])) throw fail(400, "bad_request", "The password can't be the login.");
  const temporary = req.body?.temporary !== false;
  await kcUsers.setPassword(p.keycloak_sub, pw, { temporary });
  a.after = { method, temporary, ...(elsewhere ? { checked: true } : {}) };
  return { ok: true, method, temporary };
}
webOnly("admin.person.password", (db, req, a) => passwordHelp(db, req, a, ["email", "set", "pin"], { mayCheck: true }));

/**
 * The same password help for the Claude connector (Leroy, Dec 12 2026: reset
 * passwords from Claude). Only email and set: a new PIN would have to come
 * back to Claude with the pupil-card username, and nothing here returns a
 * login, a PIN or the password. A platform admin's password can't be set
 * here (an email link is fine). The answer names the person as id + "Sara A.".
 */
admin.post("/people/:id/password", route("admin.person.reset_password", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  Object.assign(a, { targetType: "person", targetId: id });
  if (req.body?.method === "set") {
    const r = (await db.query(`select acc.id, acc.is_platform_admin from person p join account acc on acc.id = p.account_id where p.id = $1`, [id])).rows[0];
    if (r?.is_platform_admin && r.id !== req.adminAccountId) throw fail(409, "platform_admin", "A site admin's password can't be set from Claude. Email them a link instead, or use the site admin pages.");
  }
  const r = await passwordHelp(db, req, a, ["email", "set"]);
  const person = (await db.query(`select id as person_id, short_name(given_name, family_name) as name from person where id = $1`, [id])).rows[0];
  return { person, ...r };
}));

// --- sign-in details: web pages only ---------------------------------------------
//
// The login itself (email or username) and what Keycloak knows about it, for
// UMS's own site admin pages (Leroy, Dec 11 2026: "show the login method and
// details for each user"). Web-only like the password actions, so the Claude
// connector never receives an email or username. Each read is audited, with
// ids only.

const PROVIDER = { google: "Google", microsoft: "Microsoft" };
const CREDENTIAL = { "pupil-pin": "Pupil card (username and PIN)", otp: "Authenticator app code", webauthn: "Security key", "webauthn-passwordless": "Passkey" };

/** The ways a login can sign in, in words. Keycloak's credentials win; without them, the login's shape. */
export function signInMethods({ email, username, keycloak }) {
  const password = !username ? "Email and password" : email ? "Username or email, and password" : "Username and password";
  if (!keycloak) {
    if (!username) return [password];
    return [String(username ?? "").includes(".") ? CREDENTIAL["pupil-pin"] : password];
  }
  const out = [];
  for (const type of new Set(keycloak.credentials.map((c) => c.type))) {
    out.push(type === "password" ? password : CREDENTIAL[type] ?? type);
  }
  for (const idp of keycloak.identity_providers) out.push(PROVIDER[idp] ?? idp);
  return out;
}

webOnly("admin.read.person_login", async (db, req, a) => {
  const id = uuid(req.params.id, "person id");
  const p = await one(db,
    `select p.id as person_id, p.group_id, acc.id as account_id, acc.keycloak_sub, acc.email, acc.username, acc.status as account_status,
            acc.last_login_at, acc.created_at as account_created_at,
            (exists (select 1 from membership m where m.person_id = p.id and m.role <> 'pupil'
                      and m.status not in ('left','rejected'))
             or exists (select 1 from group_role gr where gr.person_id = p.id)) as staff
       from person p join account acc on acc.id = p.account_id where p.id = $1`, [id], "person");
  // The login itself shows for staff only, never a pupil's or a guardian's (Leroy, Dec 11 2026),
  // and not at all when the page asks without it.
  const shown = p.staff && req.query?.login !== "no";
  Object.assign(a, { targetType: "person", targetId: id, groupId: p.group_id, after: { shown } });
  let keycloak = null, keycloak_error = false;
  if (p.keycloak_sub) {
    try {
      keycloak = await kcUsers.loginDetails(p.keycloak_sub);
    } catch {
      keycloak_error = true;
    }
  }
  const methods = signInMethods({ email: p.email, username: p.username, keycloak });
  const { keycloak_sub, group_id, staff, ...login } = p;
  login.used_elsewhere = await usedElsewhere(db, id);
  if (!shown) {
    login.login_kind = p.username ? "username" : "email";
    login.has_email = Boolean(p.email);
    login.email = null;
    login.username = null;
    if (keycloak) { keycloak.email = null; keycloak.username = null; }
  }
  return { login: { ...login, login_shown: shown, has_keycloak_user: Boolean(keycloak), keycloak_error, keycloak, methods } };
});

/** The email or username of each listed staff member (a page of the users list); none for pupils or guardians. */
webOnly("admin.read.person_logins", async (db, req, a) => {
  const ids = [...new Set([].concat(req.body?.person_ids ?? []))].slice(0, 200).map((v) => uuid(v, "person id"));
  a.after = { people: ids.length };
  if (!ids.length) return { logins: [] };
  const rows = (await db.query(
    `select p.id as person_id, acc.email, acc.username from person p join account acc on acc.id = p.account_id where p.id = any($1::uuid[])
        and (exists (select 1 from membership m where m.person_id = p.id and m.role <> 'pupil'
                      and m.status not in ('left','rejected'))
             or exists (select 1 from group_role gr where gr.person_id = p.id))`, [ids])).rows;
  return { logins: rows };
});

// --- memberships ---------------------------------------------------------------

admin.get("/memberships", route("admin.read.memberships", async (db, req) => {
  const q = req.query;
  const rows = (await db.query(
    `select m.id as membership_id, m.person_id, short_name(p.given_name, p.family_name) as name, m.school_id, ${SCHOOL_LABEL} as school,
            m.role, school_role_label(m.school_id, m.role) as role_name, m.status, m.requested_at, m.started_at
       from membership m join person p on p.id = m.person_id join school s on s.id = m.school_id
      where m.status = coalesce($1, m.status) and ($2::uuid is null or m.school_id = $2) and ($3::text is null or m.role = $3)
      order by m.requested_at nulls last, m.id limit $4 offset $5`,
    [oneOf(req.query.status, "status", ["pending", "invited", "active", "suspended", "left", "rejected"]) ?? "pending",
     uuid(q.school_id, "school_id"), roleKey(q.role, "role"), limit(q), offset(q)])).rows;
  return { memberships: rows };
}));

const MEMBERSHIP_MOVES = {
  approve: { from: ["pending"], to: "active" },
  reject: { from: ["pending", "invited"], to: "rejected" },
  suspend: { from: ["active"], to: "suspended" },
  reinstate: { from: ["suspended"], to: "active" },
  end: { from: ["active", "suspended", "pending", "invited"], to: "left" },
};

admin.post("/memberships/:id/status", route("admin.membership.change", async (db, req, a) => {
  const id = uuid(req.params.id, "membership id");
  const action = oneOf(req.body?.action, "action", Object.keys(MEMBERSHIP_MOVES), { required: true });
  const m = await one(db, `select m.id, m.person_id, m.school_id, m.role, m.status, s.group_id
                             from membership m join school s on s.id = m.school_id where m.id = $1 for update of m`, [id], "membership");
  Object.assign(a, { targetType: "membership", targetId: id, groupId: m.group_id, before: { status: m.status } });
  const move = MEMBERSHIP_MOVES[action];
  if (!move.from.includes(m.status)) throw fail(409, "bad_state", `Cannot ${action} a membership that is ${m.status}`);
  if (move.to === "active") await refuseIfArchived(db, m.school_id, `${action} anyone there`);
  const r = (await db.query(
    `update membership set status = $2::text,
            decided_at = case when $3 then now() else decided_at end,
            started_at = case when $2::text = 'active' and started_at is null then now() else started_at end,
            ended_at = case when $2::text in ('left','rejected') then now() else ended_at end
      where id = $1 returning id as membership_id, person_id, school_id, role, status`,
    [id, move.to, action === "approve" || action === "reject"])).rows[0];
  if (move.to === "left") {
    await db.query(`update class_member cm set status = 'left', left_at = now() from class c
                     where cm.class_id = c.id and c.school_id = $2 and cm.person_id = $1 and cm.status = 'active'
                       and cm.role = $3`, [m.person_id, m.school_id, m.role === "pupil" ? "pupil" : "teacher"]);
  }
  a.after = { status: r.status };
  return { membership: r };
}));

/** Adds an existing person (in the school's group) to the school in a role, active at once. */
admin.post("/memberships", route("admin.membership.create", async (db, req, a) => {
  const b = req.body ?? {};
  const personId = uuid(need(b.person_id, "person_id"), "person_id");
  const schoolId = uuid(need(b.school_id, "school_id"), "school_id");
  const role = roleKey(b.role, "role", { required: true });
  // People are added only to verified schools (Leroy, Dec 5, 2026).
  const s = await one(db, `select id, group_id from school where id = $1 and status = 'active' and verification = 'verified' and not is_personal`, [schoolId], "active verified school");
  Object.assign(a, { targetType: "person", targetId: personId, groupId: s.group_id });
  await requireSchoolRole(db, schoolId, role);
  const r = (await db.query(
    `insert into membership (person_id, school_id, role, status, started_at, decided_at) values ($1,$2,$3,'active',now(),now())
     returning id as membership_id, person_id, school_id, role, status`, [personId, schoolId, role])).rows[0];
  a.after = { school_id: schoolId, role, status: "active" };
  return { membership: r };
}), );

// --- accounts ------------------------------------------------------------------

/** Suspends or reactivates a login everywhere (UMS and Keycloak). */
admin.post("/accounts/:id/status", route("admin.account.change", async (db, req, a) => {
  const id = uuid(req.params.id, "account id");
  const status = oneOf(req.body?.status, "status", ["active", "suspended"], { required: true });
  const acc = await one(db, `select id, keycloak_sub, status, under_13_suspended_at from account where id = $1 for update`, [id], "account");
  if (acc.id === req.adminAccountId) throw fail(409, "self", "You cannot change your own account here");
  Object.assign(a, { targetType: "account", targetId: id, before: { status: acc.status }, after: { status } });
  if (!["active", "suspended"].includes(acc.status)) throw fail(409, "bad_state", `Account is ${acc.status}`);
  const paused = (await db.query(
    `select 1 from account c join person p on p.account_id = c.id join "group" g on g.id = p.group_id and g.home_paused_at is not null
      where c.id = $1 and c.home_parent_account_id is not null`, [id])).rowCount > 0;
  if (status === "active" && paused) {
    throw fail(409, "home_paused", "This home account is paused. Restart it on the child's page in Site admin, People");
  }
  if (status === "active" && acc.under_13_suspended_at) {
    throw fail(409, "suspended_under_13", "This account is suspended because the pupil is under 13. Unsuspend it on the person's page in Site admin, People");
  }
  await setLoginStatus(db, id, status);
  await keycloak.setEnabled(acc.keycloak_sub, status === "active");
  if (status === "active") await reopenAccount(db, id);
  return { account: { id, status } };
}));

// --- guardianships -------------------------------------------------------------

admin.get("/guardianships", route("admin.read.guardianships", async (db, req, a) => {
  const q = req.query;
  const groupId = uuid(q.group_id, "group_id");
  const personId = uuid(q.person_id, "person_id");
  if (!groupId && !personId) throw fail(400, "bad_request", "send group_id or person_id");
  Object.assign(a, { groupId, targetType: personId ? "person" : "group", targetId: personId ?? groupId });
  const rows = (await db.query(
    `select g.id as guardianship_id, g.guardian_person_id, short_name(gp.given_name, gp.family_name) as guardian,
            g.pupil_person_id, short_name(pp.given_name, pp.family_name) as pupil, g.relationship, g.status,
            g.can_view_progress, g.is_primary_contact, g.confirmed_at
       from guardianship g join person gp on gp.id = g.guardian_person_id join person pp on pp.id = g.pupil_person_id
      where ($1::uuid is null or pp.group_id = $1) and ($2::uuid is null or $2 in (g.guardian_person_id, g.pupil_person_id))
        and ($3::text is null or g.status = $3)
      order by g.status, pp.given_name limit $4 offset $5`,
    [groupId, personId, oneOf(q.status, "status", ["pending", "active", "revoked"]), limit(q), offset(q)])).rows;
  return { guardianships: rows };
}));

/** Links two existing people in the same group as guardian and pupil, active at once. */
admin.post("/guardianships", route("admin.guardianship.create", async (db, req, a) => {
  const b = req.body ?? {};
  const guardian = uuid(need(b.guardian_person_id, "guardian_person_id"), "guardian_person_id");
  const pupil = uuid(need(b.pupil_person_id, "pupil_person_id"), "pupil_person_id");
  const rel = oneOf(b.relationship, "relationship", ["mother", "father", "guardian", "other"], { required: true });
  const p = await one(db, `select group_id from person where id = $1`, [pupil], "pupil person");
  const g = (await db.query(
    `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at, confirmed_via, linked_at)
     values ($1,$2,$3,'active',now(),'site_admin',now())
     on conflict (guardian_person_id, pupil_person_id) do update set status = 'active', relationship = excluded.relationship, confirmed_at = now(),
       confirmed_via = 'site_admin', linked_at = now()
     returning id as guardianship_id, guardian_person_id, pupil_person_id, relationship, status`, [guardian, pupil, rel])).rows[0];
  Object.assign(a, { targetType: "guardianship", targetId: g.guardianship_id, groupId: p.group_id, after: { relationship: rel, status: "active" } });
  return { guardianship: g };
}), );

admin.post("/guardianships/:id/status", route("admin.guardianship.change", async (db, req, a) => {
  const id = uuid(req.params.id, "guardianship id");
  const status = oneOf(req.body?.status, "status", ["active", "revoked"], { required: true });
  const g = await one(db, `select g.id, g.status, p.group_id from guardianship g join person p on p.id = g.pupil_person_id
                            where g.id = $1 for update of g`, [id], "guardianship");
  Object.assign(a, { targetType: "guardianship", targetId: id, groupId: g.group_id, before: { status: g.status }, after: { status } });
  const r = (await db.query(
    `update guardianship set status = $2::text, confirmed_at = case when $2::text = 'active' then now() else confirmed_at end
      where id = $1 returning id as guardianship_id, guardian_person_id, pupil_person_id, relationship, status`, [id, status])).rows[0];
  return { guardianship: r };
}));

// --- plans and subscriptions -------------------------------------------------

admin.get("/plans", route("admin.read.plans", async (db) => {
  const plans = (await db.query(
    `select p.code, p.name, p.tier, p.app_code, p.rank, p.is_default, p.active,
            coalesce((select json_object_agg(f.app_code || '.' || f.feature_key, f.value) from plan_feature f where f.plan_code = p.code), '{}') as features
       from plan p order by p.tier, p.code`)).rows;
  return { plans };
}));

/** Moves a group to a plan: ends its current subscription and starts a new one. */
admin.put("/groups/:id/subscription", route("admin.subscription.change", async (db, req, a) => {
  const groupId = uuid(req.params.id, "group id");
  const b = req.body ?? {};
  await one(db, `select id from "group" where id = $1 and status = 'active'`, [groupId], "active group");
  const plan = await one(db, `select code, coalesce(app_code, '*') as scope from plan where code = $1 and active`, [need(b.plan_code, "plan_code")], "active plan");
  // Plans are per app: this replaces only the group's plan for the same app (or its base plan).
  const before = (await db.query(`select id, plan_code, ends_at, source, paddle_subscription_id from subscription
                                    where group_id = $1 and status = 'active' and scope = $2 for update`, [groupId, plan.scope])).rows[0] ?? null;
  Object.assign(a, { targetType: "group", targetId: groupId, groupId, before });
  // Ending a Paddle subscription here does not stop Paddle billing them.
  if (before?.source === "paddle" && b.force !== true) {
    throw fail(409, "paid_in_paddle", `This group pays through Paddle (${before.paddle_subscription_id}). Cancel it in Paddle; or send force: true to override UMS only.`);
  }
  if (before) await db.query(`update subscription set status = 'cancelled', ends_at = now(), ended_reason = 'admin_change' where id = $1`, [before.id]);
  const s = (await db.query(
    `insert into subscription (group_id, plan_code, status, ends_at, billing_ref, created_by, source, scope) values ($1,$2,'active',$3,$4,$5,'admin',$6)
     returning id, group_id, scope, plan_code, status, starts_at, ends_at`,
    [groupId, plan.code, date(b.ends_at, "ends_at"), b.billing_ref?.trim() || null, req.adminAccountId, plan.scope])).rows[0];
  a.after = { plan_code: s.plan_code, ends_at: s.ends_at };
  return { subscription: s, replaced: before ? before.plan_code : null };
}));

// --- billing (Paddle) -------------------------------------------------------------

const PRICE = /^pri_[a-z0-9]{10,60}$/;

admin.get("/billing/prices", route("admin.read.billing_prices", async (db) => {
  const prices = (await db.query(
    `select paddle_price_id, plan_code, label, active, created_at from plan_price order by plan_code, created_at`)).rows;
  return { paddle_env: config.paddle.env, prices };
}));

/** Says which plan a Paddle price buys (or stops it being offered, with active: false). */
admin.put("/billing/prices/:price_id", route("admin.billing.set_price", async (db, req, a) => {
  const priceId = String(req.params.price_id);
  if (!PRICE.test(priceId)) throw fail(400, "bad_request", "price_id must be a Paddle price id (pri_...)");
  const b = req.body ?? {};
  const plan = await one(db, `select code from plan where code = $1 and tier = 'paid'`, [need(b.plan_code, "plan_code")], "paid plan");
  const r = (await db.query(
    `insert into plan_price (paddle_price_id, plan_code, label, active) values ($1,$2,$3,$4)
     on conflict (paddle_price_id) do update set plan_code = excluded.plan_code, label = excluded.label, active = excluded.active
     returning paddle_price_id, plan_code, label, active`,
    [priceId, plan.code, b.label?.trim() || null, b.active !== false])).rows[0];
  a.after = r;
  return { price: r };
}));

/** Recent Paddle webhooks and what UMS did with each (ids and statuses only). */
admin.get("/billing/events", route("admin.read.billing_events", async (db, req) => {
  const q = req.query;
  const rows = (await db.query(
    `select event_id, event_type, occurred_at, received_at, group_id, paddle_subscription_id, outcome, note
       from paddle_event where ($1::uuid is null or group_id = $1) and ($2::text is null or outcome = $2)
      order by received_at desc limit $3 offset $4`,
    [uuid(q.group_id, "group_id"), oneOf(q.outcome, "outcome", ["applied", "ignored", "stale", "unmatched", "error"]), limit(q), offset(q)])).rows;
  const trials = (await db.query(
    `select count(*) filter (where is_trial and status = 'active')::int as trials_running,
            count(*) filter (where is_trial)::int as trials_started,
            count(*) filter (where ended_reason = 'trial_converted')::int as trials_converted,
            count(*) filter (where source = 'paddle' and status = 'active')::int as paying_groups
       from subscription`)).rows[0];
  return { paddle_env: config.paddle.env, summary: trials, events: rows };
}));

// --- activity and audit ------------------------------------------------------

/** Counts and averages of activity, no people. Classes without a school are in no totals: the class agreement (4.2) says so. */
export async function activityTotals(db, { groupId = null, schoolId = null, classId = null, from, to } = {}) {
  from ??= new Date(Date.now() - 30 * 864e5).toISOString();
  to ??= new Date().toISOString();
  const where = `occurred_at >= $1 and occurred_at < $2 and ($3::uuid is null or group_id = $3)
                 and ($4::uuid is null or school_id = $4) and ($5::uuid is null or class_id = $5)
                 and not exists (select 1 from "group" g where g.id = activity_event.group_id and g.kind = 'no_school')`;
  const params = [from, to, groupId, schoolId, classId];
  const totals = (await db.query(
    `select count(*)::int as events, count(distinct person_id)::int as people,
            coalesce((select json_object_agg(event_type, n) from (select event_type, count(*)::int n from activity_event where ${where} group by event_type) t), '{}') as by_type,
            coalesce((select json_object_agg(app_code, n) from (select app_code, count(*)::int n from activity_event where ${where} group by app_code) t), '{}') as by_app,
            round(avg(case when max_score > 0 then score / max_score end) * 100, 1) as average_score_percent
       from activity_event where ${where}`, params)).rows[0];
  const by_day = (await db.query(
    `select (occurred_at at time zone '${installation().timeZone}')::date as day, count(*)::int as events, count(distinct person_id)::int as people
       from activity_event where ${where} group by 1 order by 1`, params)).rows;
  return { from, to, ...totals, by_day };
}

admin.get("/activity/summary", route("admin.read.activity", async (db, req, a) => {
  const q = req.query;
  const groupId = uuid(q.group_id, "group_id");
  const schoolId = uuid(q.school_id, "school_id");
  const classId = uuid(q.class_id, "class_id");
  Object.assign(a, { groupId, targetType: classId ? "class" : schoolId ? "school" : groupId ? "group" : null, targetId: classId ?? schoolId ?? groupId });
  return activityTotals(db, { groupId, schoolId, classId, from: date(q.from, "from") ?? undefined, to: date(q.to, "to") ?? undefined });
}));

admin.get("/audit", route("admin.read.audit", async (db, req) => {
  const q = req.query;
  const rows = (await db.query(
    `select l.id, l.occurred_at, l.actor_account_id, l.actor_person_id, l.capacity, l.via_app, l.group_id, l.action,
            l.target_type, l.target_id, l.outcome, l.flag, l.flag_reason, l.alerted_at
       from audit_log l
      where ($1::uuid is null or l.group_id = $1) and ($2::text is null or l.action like $2 || '%')
        and ($3::uuid is null or l.actor_account_id = $3) and ($4::uuid is null or l.target_id = $4)
        and ($5::timestamptz is null or l.occurred_at >= $5) and ($6::text is null or l.outcome = $6)
        and ($7::boolean or l.flag is not null or l.action not like 'admin.read.%')
        and (l.action <> 'system.heartbeat' or l.flag is not null)
        and ($7::boolean or l.source_id is null or l.flag is not null or $2 like 'keycloak.%')
        and ($10::text is null or ($10 = 'any' and l.flag is not null) or l.flag = $10)
      order by l.id desc limit $8 offset $9`,
    [uuid(q.group_id, "group_id"), q.action || null, uuid(q.actor_account_id, "actor_account_id"), uuid(q.target_id, "target_id"),
     date(q.since, "since"), oneOf(q.outcome, "outcome", ["ok", "refused", "error"]), q.include_reads === "true", limit(q), offset(q),
     oneOf(q.flag, "flag", ["any", "warn", "high"])])).rows;
  return { entries: rows, note: "before/after details stay in UMS and are not returned here. flag: warning signs (warn, or high = alerted at once; GDPR day 4)." };
}));

// --- migrations ----------------------------------------------------------------

admin.get("/migrations", route("admin.read.migrations", async (db) => {
  const schema = (await db.query(`select name, applied_at from schema_migrations order by name`)).rows;
  const imports = (await db.query(
    `select id, source, dry_run, started_at, finished_at, counts, jsonb_array_length(warnings) as warning_count
       from import_run order by id desc limit 20`)).rows;
  return {
    schema_migrations: schema,
    import_runs: imports,
    dino_import_configured: !!process.env.DINO_DATABASE_URL,
    note: "Warning texts name people, so only their count is shown. Read them on the server.",
  };
}));

// --- school invitations (staff) -------------------------------------------------

// Invites someone to a school as staff. The email goes in, but only a masked
// form comes back (MCP rule: no emails in output). The invite link is returned
// only when UMS could not email it, so Leroy can send it himself.
admin.post("/invitations", route("admin.invitation.create", async (db, req, a) => {
  const b = req.body ?? {};
  const schoolId = uuid(need(b.school_id, "school_id"), "school_id");
  const role = roleKey(b.role, "role") ?? "teacher";
  const made = await createInvitation(db, { schoolId, email: need(b.email, "email"), role,
    actor: { acct: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  const emailed = await sendInvitation(db, made);
  Object.assign(a, { targetType: "invitation", targetId: made.invitation.id, groupId: made.school.group_id,
    after: { school: schoolId, role, email: maskEmail(made.invitation.email), emailed } });
  return { invitation_id: made.invitation.id, school_id: schoolId, role, email: maskEmail(made.invitation.email),
    expires_at: made.invitation.expires_at, emailed, ...(emailed ? {} : { invite_url: inviteUrl(made.token),
      note: "UMS has no email settings yet: send this link to the person yourself. It works once." }) };
}, { status: 201 }));

admin.get("/invitations", route("admin.read.invitations", async (db, req) => {
  const schoolId = uuid(need(req.query.school_id, "school_id"), "school_id");
  const rows = (await db.query(
    `select id, role, email, sent_at, expires_at, accepted_at, revoked_at from invitation
      where school_id = $1 and role not in ('pupil','guardian','group_admin') order by expires_at desc limit 200`, [schoolId])).rows;
  return { invitations: rows.map(inviteView) };
}));

admin.post("/invitations/:id/revoke", route("admin.invitation.revoke", async (db, req, a) => {
  const id = uuid(req.params.id, "invitation id");
  const inv = await one(db, `select id, group_id from invitation where id = $1 for update`, [id], "invitation");
  await db.query(`update invitation set revoked_at = now() where id = $1 and accepted_at is null and revoked_at is null`, [id]);
  Object.assign(a, { targetType: "invitation", targetId: id, groupId: inv.group_id });
  return { invitation_id: id, status: "revoked" };
}));

// --- schools: details, email check (verification step) -----------------------------

/** Website and email domain, for the verification check. */
admin.patch("/schools/:id", route("admin.school.update", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const b = req.body ?? {};
  const s0 = await one(db, `select id, group_id, website, email_domain from school where id = $1 and not is_personal for update`, [id], "school");
  const website = b.website === undefined ? s0.website : (String(b.website).trim() || null);
  if (website && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(website)) throw fail(400, "bad_request", "website must be a full URL, e.g. https://school.edu.sa");
  const domain = b.email_domain === undefined ? s0.email_domain : (String(b.email_domain).trim().toLowerCase().replace(/^@/, "") || null);
  if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw fail(400, "bad_request", "email_domain must be a domain, e.g. school.edu.sa");
  const s = (await db.query(
    `update school set website = $2, email_domain = $3,
            contact_email_confirmed_at = case when $3 is distinct from email_domain then null else contact_email_confirmed_at end
      where id = $1 returning id, name, website, email_domain, verification, contact_email_confirmed_at is not null as school_email_confirmed`,
    [id, website, domain])).rows[0];
  Object.assign(a, { targetType: "school", targetId: id, groupId: s0.group_id, before: { website: s0.website, email_domain: s0.email_domain }, after: { website, email_domain: domain } });
  return { school: s };
}));

/** Emails a confirm link to an address on the school's own domain. */
admin.post("/schools/:id/email-check", route("admin.school.email_check", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const r = await startEmailCheck(db, { schoolId: id, email: req.body?.email, adminAccountId: req.adminAccountId });
  Object.assign(a, { targetType: "school", targetId: id, groupId: r.school.group_id, after: { email: maskEmail(r.check.email), emailed: r.emailed } });
  return { school_id: id, email: maskEmail(r.check.email), emailed: r.emailed, expires_at: r.check.expires_at,
    ...(r.emailed ? {} : { confirm_url: r.url, note: "UMS has no email settings: send this link to the school address yourself." }) };
}, { status: 201 }));

// --- school data agreements -----------------------------------------------------------

admin.get("/groups/:id/agreements", route("admin.read.agreements", async (db, req, a) => {
  const id = uuid(req.params.id, "group id");
  Object.assign(a, { targetType: "group", targetId: id, groupId: id });
  await one(db, `select id from "group" where id = $1`, [id], "group");
  const st = await agreementState(db, id);
  const rows = (await db.query(
    `select sa.*, short_name(p.given_name, p.family_name) as signer
       from school_agreement sa left join person p on p.id = sa.signer_person_id
      where sa.group_id = $1 order by sa.signed_at desc`, [id])).rows;
  return { group_id: id, state: st.state, read_only_until: st.read_only_until, current_version: currentAgreementVersion(),
    agreements: rows.map((r) => ({ ...publicAgreement(r), signer: r.signer ?? null, signer_person_id: r.signer_person_id, recorded: r.method === "recorded" })) };
}));

/** Records an agreement signed elsewhere (paper, or BISAK's interim one). The signer is a person in the group. */
admin.post("/groups/:id/agreements", route("admin.agreement.record", async (db, req, a) => {
  const id = uuid(req.params.id, "group id");
  const b = req.body ?? {};
  Object.assign(a, { targetType: "group", targetId: id, groupId: id });
  const row = await recordAgreement(db, { groupId: id, signerPersonId: uuid(need(b.signer_person_id, "signer_person_id"), "signer_person_id"),
    role: b.signer_role, version: b.version?.trim() || null, signedAt: date(b.signed_at, "signed_at"), interim: typeof b.interim === "boolean" ? b.interim : null,
    note: b.note?.trim() || null, adminAccountId: req.adminAccountId, via: req.via });
  a.after = { agreement: row.id, version: row.version, is_interim: row.is_interim };
  return { agreement: row, state: (await agreementState(db, id)).state };
}, { status: 201 }));

admin.post("/groups/:id/agreements/end", route("admin.agreement.end", async (db, req, a) => {
  const id = uuid(req.params.id, "group id");
  Object.assign(a, { targetType: "group", targetId: id, groupId: id });
  const s = await endAgreement(db, { groupId: id, reason: need(req.body?.reason?.trim(), "reason"),
    actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  return { group_id: id, state: s.state, read_only_until: s.read_only_until };
}));

// --- approved apps and each school's apps -------------------------------------------------

admin.get("/apps", route("admin.read.apps", async (db) => {
  const rows = (await db.query(
    `select a.code, a.name, a.status, a.data_mode, a.approved, a.guest, a.self_signup, a.parent_home_accounts, a.teacher_flow, a.school_flow, a.no_school_classes, a.purpose, a.data_used, a.access_policy, a.keycloak_client_id, a.return_urls, a.export_url, a.pupil_signup,
            (select count(*) from school_app sa where sa.app_code = a.code and sa.enabled)::int as schools_on
       from app a where a.code not in ('ums','ums-admin') order by a.name`)).rows;
  return { apps: rows };
}));

// A new app (no code change needed): it signs in with its own Keycloak client,
// UMS finds it by keycloak_client_id (src/apps.js). Schools then switch it on.
admin.post("/apps", route("admin.app.create", async (db, req, a) => {
  const row = await createApp(db, req.body ?? {});
  Object.assign(a, { targetType: "app", after: { app: row.code, approved: row.approved, client: row.keycloak_client_id } });
  return { app: row };
}, { status: 201 }));

admin.put("/apps/:code", route("admin.app.update", async (db, req, a) => {
  const code = need(req.params.code, "app code");
  const b = req.body ?? {};
  const before = await one(db, `select code, name, approved, purpose, data_used, data_mode, keycloak_client_id, return_urls, export_url, pupil_signup from app where code = $1 and code not in ('ums','ums-admin') for update`, [code], "app");
  const approved = typeof b.approved === "boolean" ? b.approved : before.approved;
  if (approved && before.data_mode !== "school_agreement") throw fail(409, "no_personal_data_app", "Apps that hold no personal data are not on the school list");
  const purpose = b.purpose === undefined ? before.purpose : (String(b.purpose).trim().slice(0, 500) || null);
  const dataUsed = b.data_used === undefined ? before.data_used : (String(b.data_used).trim().slice(0, 1000) || null);
  if (approved && (!purpose || !dataUsed)) throw fail(400, "bad_request", "An approved app needs a purpose and data_used (the school's list shows them)");
  const name = b.name === undefined ? before.name : (String(b.name).trim().slice(0, 80) || before.name);
  let clientId = before.keycloak_client_id;
  if (b.keycloak_client_id !== undefined && String(b.keycloak_client_id).trim() && String(b.keycloak_client_id).trim() !== clientId) {
    clientId = String(b.keycloak_client_id).trim();
    if (!/^[A-Za-z0-9._-]{2,80}$/.test(clientId)) throw fail(400, "bad_request", "The Keycloak client id has letters, digits, ., _ or - only");
    if ((await db.query(`select 1 from app where keycloak_client_id = $1 and code <> $2`, [clientId, code])).rowCount)
      throw fail(409, "client_in_use", `Another app already uses the Keycloak client ${clientId}`);
  }
  let returnUrls = before.return_urls;
  if (b.return_urls !== undefined) {
    if (!Array.isArray(b.return_urls)) throw fail(400, "bad_request", "return_urls must be a list of URL prefixes");
    returnUrls = [...new Set(b.return_urls.map(cleanReturnUrl).filter(Boolean))];
  }
  const exportUrl = b.export_url === undefined ? before.export_url : cleanExportUrl(b.export_url);
  const row = (await db.query(
    `update app set approved = $2, purpose = $3, data_used = $4, name = $5, keycloak_client_id = $6, return_urls = $7, pupil_signup = $8, export_url = $9 where code = $1
     returning code, name, keycloak_client_id, return_urls, export_url, approved, purpose, data_used, pupil_signup`,
    [code, approved, purpose, dataUsed, name, clientId, returnUrls, pupilSignupValue(b.pupil_signup, before.pupil_signup), exportUrl])).rows[0];
  Object.assign(a, { targetType: "app", before: { approved: before.approved, client: before.keycloak_client_id, pupil_signup: before.pupil_signup, export_url: before.export_url },
    after: { app: code, approved, client: clientId, pupil_signup: row.pupil_signup, export_url: exportUrl } });
  return { app: row };
}));

// The Sign In Flows page: which flows are allowed for all apps, and which each
// app uses. Web only: Claude can't open sign-up to children.
webOnly("admin.read.sign_in_flows", async (db, _req, a) => {
  a.targetType = "installation";
  return { saved_at: (await savedSettings(db))?.updated_at ?? null,
    apps: (await db.query(`select * from app where code not in ('ums','ums-admin') and status = 'active' order by lower(name), code`)).rows };
});

webOnly("admin.installation.update", async (db, req, a) => {
  const pick = ({ guest, selfSignup, minSignupAge, parentHomeAccounts, schoolPickList, teacher, school, teacherNoSchool }) => ({ guest, selfSignup, minSignupAge, parentHomeAccounts, schoolPickList, teacher, school, teacherNoSchool });
  const want = pick(req.body), apps = req.body.apps ?? {};
  // The audit row has only the apps that change.
  const now = Object.fromEntries((await db.query(`select * from app where code = any($1) for update`, [Object.keys(apps)])).rows
    .map((row) => [row.code, Object.fromEntries(SIGN_IN_FLOWS.map((f) => [f.api, row[f.column]]))]));
  const changed = Object.keys(apps).filter((code) => !now[code] || Object.entries(apps[code]).some(([k, v]) => now[code][k] !== v));
  const only = (from) => Object.fromEntries(changed.map((code) => [code, from[code]]));
  Object.assign(a, { targetType: "installation", before: { ...pick(installation()), apps: only(now) }, after: { ...want, apps: only(apps) } });
  await saveSettings(db, want, req.adminAccountId);
  await saveAppFlows(db, only(apps));
  return { saved: true };
});

// The Functions page (rule 38; src/functions.js). Web only, like the sign-in flows.
webOnly("admin.read.functions", async (db, _req, a) => {
  a.targetType = "installation";
  return functionsOverview(db);
});

webOnly("admin.functions.update", async (db, req, a) => {
  const { before, after } = await saveSwitches(db, req.body);
  Object.assign(a, { targetType: "installation", before, after });
  return { saved: true };
});

admin.get("/schools/:id/apps", route("admin.read.school_apps", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  return { school_id: id, apps: await schoolApps(db, id) };
}));

admin.put("/schools/:id/apps/:code", route("admin.school_app.set", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  if (typeof req.body?.enabled !== "boolean") throw fail(400, "bad_request", "enabled must be true or false");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  return await setSchoolApp(db, { schoolId: id, appCode: req.params.code, enabled: req.body.enabled, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
}));

// --- classes each app licence covers (src/licensedclasses.js) -------------------------------

admin.get("/schools/:id/licensed-classes", route("admin.read.licensed_classes", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  return { school_id: id, apps: await classChoiceApps(db, s), classes: await schoolClasses(db, id) };
}));

admin.put("/schools/:id/licensed-classes/:code", route("admin.licensed_classes.set", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  const ids = req.body?.class_ids;
  if (ids !== null && !(Array.isArray(ids) && ids.every((x) => typeof x === "string"))) throw fail(400, "bad_request", "class_ids must be a list of class ids, or null to clear the choice");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  return await setLicensedClasses(db, { schoolId: id, appCode: req.params.code, classIds: ids, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
}));

// --- roles per school (Leroy, Dec 14 2026; src/schoolroles.js) -----------------------------

admin.get("/schools/:id/roles", route("admin.read.school_roles", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  return { school_id: id, roles: (await schoolRoleList(db, id)).map(({ archived_at, ...r }) => ({ ...r, used: !r.archived })) };
}));

/** Adds a role of the school's own (staff, no classes). */
admin.post("/schools/:id/roles", route("admin.school_role.add", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const r = await addSchoolRole(db, { schoolId: id, label: need(req.body?.label, "label"), actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  a.after = { role: r.role, label: r.label };
  return r;
}));

/** Renames a role at the school (blank = a standard role's standard name). The key never changes. */
admin.patch("/schools/:id/roles/:role", route("admin.school_role.rename", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const r = await renameSchoolRole(db, { schoolId: id, role: roleKey(req.params.role, "role", { required: true }), label: req.body?.label ?? "",
    actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  a.after = { role: r.role, label: r.label };
  return r;
}));

/**
 * Sets which of the school's roles are in use: roles left out are archived,
 * roles put back are restored. Archiving ends everyone's membership in that
 * role there, so without confirm: true it only previews (changes nothing).
 */
admin.put("/schools/:id/roles", route("admin.school_roles.set", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const roles = req.body?.roles;
  const p = await schoolRolesPreview(db, id, roles);
  if (p.removed.length && req.body?.confirm !== true) {
    const { school, ...preview } = p;
    a.after = { preview: true, roles: p.roles, removed: p.removed };
    return { preview: true, needs_confirm: true, ...preview, note: "Nothing changed. Send the same roles with confirm: true to save; the memberships listed end." };
  }
  const r = await setSchoolRoles(db, { schoolId: id, roles, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  a.before = { roles: p.before };
  a.after = { roles: r.roles, memberships_ended: r.memberships_ended, invitations_withdrawn: r.invitations_withdrawn };
  return r;
}));

/** Archives one role: everyone at the school loses it. Without confirm: true it only previews. */
admin.post("/schools/:id/roles/:role/archive", route("admin.school_role.archive", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const role = roleKey(req.params.role, "role", { required: true });
  const roles = (await schoolRoles(db, id)).filter((r) => r !== role);
  const p = await schoolRolesPreview(db, id, roles);
  if (!p.removed.length) throw fail(409, "bad_state", p.roles.includes(role) ? "The school admin role can't be archived" : "That role is already archived, or the school has no such role");
  if (req.body?.confirm !== true) {
    const { school, ...preview } = p;
    a.after = { preview: true, role };
    return { preview: true, needs_confirm: true, ...preview, note: "Nothing changed. Send confirm: true to archive; the memberships listed end." };
  }
  const r = await setSchoolRoles(db, { schoolId: id, roles, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  a.after = { archived: role, memberships_ended: r.memberships_ended, invitations_withdrawn: r.invitations_withdrawn };
  return r;
}));

/** Restores an archived role. It comes back with no one in it. */
admin.post("/schools/:id/roles/:role/restore", route("admin.school_role.restore", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const role = roleKey(req.params.role, "role", { required: true });
  const r = await setSchoolRoles(db, { schoolId: id, roles: [...await schoolRoles(db, id), role], actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
  a.after = { restored: role };
  return r;
}));

// --- pupil data access rules (Leroy, Dec 17 2026; src/access.js) ----------------------------

const schoolFor = (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  return one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school").then((s) => {
    Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
    return s;
  });
};
const adminActor = (req) => ({ accountId: req.adminAccountId, capacity: CAPACITY, via: req.via });

admin.get("/schools/:id/access", route("admin.read.access", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await schoolAccess(db, s.id);
}));

/** off (today's behaviour), shadow (log differences only) or on. */
admin.put("/schools/:id/access/mode", route("admin.access.mode", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await setAccessMode(db, { schoolId: s.id, mode: req.body?.mode, actor: adminActor(req) });
}));

/** Replaces all the school's rules: [{ role, reach, field_group, actions }]. */
admin.put("/schools/:id/access/rules", route("admin.access.rules", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await setAccessRules(db, { schoolId: s.id, rules: req.body?.rules, actor: adminActor(req) });
}));

admin.put("/schools/:id/access/field-groups/:key", route("admin.access.field_group", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await setFieldGroup(db, { schoolId: s.id, key: req.params.key, label: req.body?.label, fields: req.body?.fields, actor: adminActor(req) });
}));

admin.delete("/schools/:id/access/field-groups/:key", route("admin.access.field_group.remove", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await removeFieldGroup(db, { schoolId: s.id, key: req.params.key, actor: adminActor(req) });
}));

/** The school approves what an app asked for: [{ field_group, actions }], never more than asked. */
admin.put("/schools/:id/access/apps/:code", route("admin.access.app_approval", async (db, req, a) => {
  const s = await schoolFor(db, req, a);
  return await approveAppScopes(db, { schoolId: s.id, appCode: req.params.code, scopes: req.body?.scopes, actor: adminActor(req) });
}));

/** What an app asks for: [{ field_group, actions }]. Schools must approve anything new. */
admin.put("/apps/:code/scopes", route("admin.access.app_scopes", async (db, req, a) => {
  a.targetType = "app";
  return await setAppScopes(db, { appCode: req.params.code, scopes: req.body?.scopes, actor: adminActor(req) });
}));

// --- pilot schools --------------------------------------------------------------------------

admin.put("/schools/:id/rollout", route("admin.school.rollout", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const s = await one(db, `select id, group_id from school where id = $1 and not is_personal`, [id], "school");
  Object.assign(a, { targetType: "school", targetId: id, groupId: s.group_id });
  const rollout = oneOf(req.body?.rollout, "rollout", ["pilot", "school_wide"], { required: true });
  return await setSchoolRollout(db, { schoolId: id, rollout, pilotUntil: req.body?.pilot_until ?? null, actor: { accountId: req.adminAccountId, capacity: CAPACITY, via: req.via } });
}));

// --- archive a school (Leroy, Dec 11 2026; src/archive.js) ---------------------

/** What archiving would change: classes, members by role, logins left with no school. Changes nothing. */
admin.get("/schools/:id/archive", route("admin.read.school_archive", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const p = await archivePreview(db, id);
  Object.assign(a, { targetType: "school", targetId: id, groupId: p.school.group_id });
  return p;
}));

/** Archives a school: hidden, classes disabled, memberships suspended. Needs confirm: true. */
admin.post("/schools/:id/archive", route("admin.school.archive", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  if (req.body?.confirm !== true) throw fail(400, "confirm_required", "Preview with GET first, then send confirm: true");
  const r = await archiveSchool(db, { schoolId: id, note: req.body?.note ?? null, accountId: req.adminAccountId });
  Object.assign(a, { targetType: "school", targetId: id, groupId: r.group_id, before: { status: "active" },
    after: { status: "archived", classes_disabled: r.classes_disabled, memberships_suspended: r.memberships_suspended, note: req.body?.note ?? null } });
  return r;
}));

/** Unarchives a school: puts back the classes and memberships the archive changed. */
admin.post("/schools/:id/unarchive", route("admin.school.unarchive", async (db, req, a) => {
  const id = uuid(req.params.id, "school id");
  const r = await unarchiveSchool(db, { schoolId: id });
  Object.assign(a, { targetType: "school", targetId: id, groupId: r.group_id, before: { status: "archived", archived_at: r.was_archived_at },
    after: { status: "active", classes_enabled: r.classes_enabled, memberships_restored: r.memberships_restored } });
  return r;
}));

