// School data agreements (Leroy, Dec 5 2026; docs/design/10-school-agreements.md).
//
// A school group is the controller of its people's data and signs a data
// agreement with mr-salih.org (the processor). An agreement has no fixed term:
// it runs until the school or mr-salih.org ends it (Leroy, Dec 5).
//
// A group's data state:
//   active     an agreement is in force: everything works
//   pilot      never signed, but a school in the group runs a pilot that has
//              not reached its end date: pupils are allowed, as if signed
//   none       never signed: staff can sign in and set up, but no pupil
//              features (pupil sign-in to apps, class joins, pupil cards)
//   read_only  the last agreement ended less than UMS_READ_ONLY_MONTHS (12)
//              ago: sign-in and exports work, nothing new is written
//   expired    read-only time is over: the data is due for deletion
// A new agreement at any time before deletion makes the group active again.
//
// A paid plan ending is a billing matter only (the group drops to free) and
// does not change the data state.
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { installation } from "./installation.js";
import { audit } from "./people.js";
import { schoolAgreement } from "./legal.js";
import { send } from "./mailer.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = (t) => createHash("sha256").update(t).digest("hex");

/** The agreement text (a placeholder until Leroy's real DPA exists). */
export const agreementDoc = schoolAgreement;
export const currentAgreementVersion = () => agreementDoc().version;
export const isPlaceholderVersion = (v) => /^placeholder/.test(String(v ?? ""));

const addMonths = (d, m) => { const x = new Date(d); x.setUTCMonth(x.getUTCMonth() + m); return x; };

/** The data state of a group, and the agreement it comes from. */
export async function agreementState(db, groupId, now = new Date()) {
  const rows = (await db.query(
    `select id, version, is_interim, method, signer_role, signed_at, starts_at, ended_at, ended_reason
       from school_agreement where group_id = $1 order by signed_at desc`, [groupId])).rows;
  const live = rows.find((a) => new Date(a.starts_at) <= now && (!a.ended_at || new Date(a.ended_at) > now));
  if (live) {
    return { state: "active", agreement: live, needs_new_version: live.version !== currentAgreementVersion(),
      read_only_until: null, delete_after: null };
  }
  const ended = rows.filter((a) => a.ended_at).sort((a, b) => new Date(b.ended_at) - new Date(a.ended_at))[0];
  if (!ended) {
    // Never signed, but running a pilot (Leroy, Dec 5 2026): pupils allowed
    // until the pilot's end date (src/pilot.js).
    const pilot = !installation().schoolPilots ? { open_ended: null } : (await db.query(
      `select bool_or(pilot_until is null) as open_ended, max(pilot_until) as until from school
        where group_id = $1 and not is_personal and rollout = 'pilot'
          and (pilot_until is null or pilot_until >= ($2::timestamptz at time zone '${installation().timeZone}')::date)`, [groupId, now])).rows[0];
    const running = pilot.open_ended !== null;
    if (running) return { state: "pilot", agreement: null, needs_new_version: false, read_only_until: null, delete_after: null, pilot_until: pilot.open_ended ? null : pilot.until };
    return { state: "none", agreement: null, needs_new_version: false, read_only_until: null, delete_after: null };
  }
  const until = addMonths(ended.ended_at, config.retention.readOnlyMonths);
  return { state: until > now ? "read_only" : "expired", agreement: ended, needs_new_version: false,
    read_only_until: until.toISOString(), delete_after: until.toISOString() };
}

/** For pupil features (pupil sign-in, joins, pupil cards): needs an agreement in force. */
export async function requirePupilData(db, groupId) {
  const s = await agreementState(db, groupId);
  if (s.state === "active" || s.state === "pilot") return s;
  if (s.state === "none" && !config.retention.requireAgreement) return s;
  if (s.state === "none") throw fail(403, "school_agreement_required", "This school has not signed its data agreement yet, so pupils can't use the apps");
  throw fail(403, "school_read_only", "This school's data agreement has ended. Its data is read-only");
}

/** For anything that writes school data: refused while read-only. */
export async function requireWritable(db, groupId) {
  const s = await agreementState(db, groupId);
  if (s.state === "read_only" || s.state === "expired") throw fail(403, "school_read_only", "This school's data agreement has ended. Its data is read-only");
  return s;
}

/** Can this context sign or end the group's agreement? A school admin or the group's owner/admin. */
export function agreementCapacity(caps, groupSchools) {
  for (const c of caps ?? []) if (c.r === "school_admin" && groupSchools.includes(c.school)) return `school_admin:school:${c.school}`;
  for (const c of caps ?? []) if (c.r === "group_owner" || c.r === "group_admin") return c.r;
  return null;
}

/**
 * A school admin signs online. The version must be the one shown.
 * A live agreement is replaced (ended "replaced") so there is one in force.
 */
export async function signAgreement(db, { groupId, accountId, personId, name, role, version, authorised, capacity, via = "ums", ip = null }) {
  if (version !== currentAgreementVersion()) throw fail(409, "not_current_version", `Sign the current version (${currentAgreementVersion()})`);
  // GDPR rule 25 (Leroy, Dec 20 2026): the signer ticks that they are authorised to sign for the school.
  if (authorised !== true && authorised !== "yes") throw fail(400, "authorisation_required", "Tick the box to confirm you are authorised to sign for the school");
  const signer = String(name ?? "").trim(), title = String(role ?? "").trim();
  if (signer.length < 3 || signer.length > 120) throw fail(400, "bad_request", "Type your full name");
  if (!title || title.length > 80) throw fail(400, "bad_request", "Type your role at the school");
  return insertAgreement(db, { groupId, version, method: "online", signer_account_id: accountId, signer_person_id: personId,
    signer_name: signer, signer_role: title, signer_authorised: true, ip, actor: { accountId, personId, capacity, via } });
}

/**
 * Leroy records an agreement signed elsewhere (on paper, or the interim one
 * for BISAK). The signer is a person in the group, so no name passes through
 * the admin API.
 */
export async function recordAgreement(db, { groupId, signerPersonId, role, version = null, signedAt = null, interim = null, note = null, adminAccountId, via = "ums-admin" }) {
  const p = (await db.query(`select id, account_id, given_name, family_name from person where id = $1 and group_id = $2`, [signerPersonId, groupId])).rows[0];
  if (!p) throw fail(400, "bad_request", "signer_person_id must be a person in this group");
  const v = version ?? currentAgreementVersion();
  const title = String(role ?? "").trim();
  if (!title || title.length > 80) throw fail(400, "bad_request", "signer_role is required");
  const name = [p.given_name, p.family_name].filter(Boolean).join(" ") || "(no name)";
  return insertAgreement(db, { groupId, version: v, method: "recorded", is_interim: interim ?? isPlaceholderVersion(v),
    signer_account_id: p.account_id, signer_person_id: p.id, signer_name: name, signer_role: title,
    signed_at: signedAt, recorded_by: adminAccountId, note, actor: { accountId: adminAccountId, capacity: "platform_admin", via } });
}

async function insertAgreement(db, a) {
  const g = (await db.query(`select id, kind, status from "group" where id = $1 for update`, [a.groupId])).rows[0];
  if (!g || !["school", "organisation"].includes(g.kind)) throw fail(404, "not_found", "No such school group");
  if (g.status === "deleted") throw fail(410, "group_deleted", "This school's data was deleted");
  const before = await agreementState(db, a.groupId);
  await db.query(`update school_agreement set ended_at = now(), ended_reason = 'replaced by a new agreement'
                   where group_id = $1 and ended_at is null`, [a.groupId]);
  const row = (await db.query(
    `insert into school_agreement (group_id, version, is_interim, method, signer_account_id, signer_person_id, signer_name, signer_role,
                                   signed_at, recorded_by, ip, note, signer_authorised)
     values ($1,$2,$3,$4,$5,$6,$7,$8,coalesce($9::timestamptz, now()),$10,$11,$12,$13) returning *`,
    [a.groupId, a.version, a.is_interim ?? isPlaceholderVersion(a.version), a.method, a.signer_account_id ?? null, a.signer_person_id ?? null,
     a.signer_name, a.signer_role, a.signed_at ?? null, a.recorded_by ?? null, a.ip ?? null, a.note ?? null, a.signer_authorised ?? null])).rows[0];
  // Read-only or waiting for deletion: a new agreement restores everything.
  await db.query(`update "group" set status = 'active', cancelled_at = null, delete_after = null where id = $1 and status <> 'deleted'`, [a.groupId]);
  await audit(db, { actorAccount: a.actor.accountId ?? null, actorPerson: a.actor.personId ?? null, capacity: a.actor.capacity ?? null,
    via: a.actor.via, groupId: a.groupId, action: "agreement.sign", targetType: "school_agreement", targetId: row.id,
    before: { state: before.state }, after: { version: row.version, method: row.method, is_interim: row.is_interim, restored: before.state === "read_only" || before.state === "expired" } });
  return publicAgreement(row);
}

/** Ends the agreement in force. Read-only time starts now. */
export async function endAgreement(db, { groupId, reason, actor }) {
  const live = (await db.query(`select * from school_agreement where group_id = $1 and ended_at is null for update`, [groupId])).rows;
  if (!live.length) throw fail(409, "no_agreement", "This school has no agreement in force");
  const why = String(reason ?? "").trim().slice(0, 300) || "ended";
  await db.query(`update school_agreement set ended_at = now(), ended_by = $2, ended_reason = $3 where group_id = $1 and ended_at is null`,
    [groupId, actor.accountId ?? null, why]);
  const s = await agreementState(db, groupId);
  await db.query(`update "group" set cancelled_at = now(), delete_after = $2 where id = $1`, [groupId, s.delete_after]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId, action: "agreement.end", targetType: "school_agreement", targetId: live[0].id, after: { reason: why, read_only_until: s.read_only_until } });
  return s;
}

/** An agreement as apps and the admin API see it: no signer name. */
export function publicAgreement(a) {
  return { id: a.id, version: a.version, is_interim: a.is_interim, method: a.method, signer_role: a.signer_role,
    signer_authorised: a.signer_authorised ?? null, signed_at: a.signed_at, ended_at: a.ended_at ?? null, ended_reason: a.ended_reason ?? null };
}

// --- verification: a contact on the school's own email domain ----------------

/** Does the address sit on the school's domain (or a subdomain of it)? */
export function onDomain(email, domain) {
  const at = String(email ?? "").toLowerCase().split("@");
  const d = String(domain ?? "").toLowerCase().replace(/^@/, "");
  return at.length === 2 && !!d && (at[1] === d || at[1].endsWith(`.${d}`));
}

/** Starts the email check: returns { token, check }. Sends the link if UMS can email. */
export async function startEmailCheck(db, { schoolId, email, adminAccountId }) {
  const s = (await db.query(`select * from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  if (!s.email_domain) throw fail(409, "no_email_domain", "Set the school's email domain first");
  const addr = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) throw fail(400, "bad_email", "That email address does not look right");
  if (!onDomain(addr, s.email_domain)) throw fail(400, "not_school_domain", `The address must be on the school's own domain (${s.email_domain})`);
  const token = randomBytes(24).toString("base64url");
  await db.query(`update school_email_check set expires_at = now() where school_id = $1 and confirmed_at is null and expires_at > now()`, [s.id]);
  const check = (await db.query(
    `insert into school_email_check (school_id, email, token_hash, created_by, expires_at) values ($1,$2,$3,$4, now() + interval '7 days') returning *`,
    [s.id, addr, hash(token), adminAccountId ?? null])).rows[0];
  const url = `${config.publicUrl}/school-check/${token}`;
  const emailed = await send({ to: addr, subject: `Confirm ${s.name} for mr-salih.org`,
    text: `mr-salih.org is checking ${s.name} before it can use our apps.\n\nOpen this link and press "Confirm" to show that this address belongs to the school:\n${url}\n\n`
      + `The link works for 7 days. If you don't know about this, you can ignore it.` });
  return { check, token, url, emailed, school: s };
}

/** The open check for a token, or null. */
export async function findEmailCheck(db, token) {
  if (typeof token !== "string" || !/^[\w-]{20,64}$/.test(token)) return null;
  return (await db.query(
    `select c.*, s.name as school_name from school_email_check c join school s on s.id = c.school_id
      where c.token_hash = $1 and c.confirmed_at is null and c.expires_at > now()`, [hash(token)])).rows[0] ?? null;
}

export async function confirmEmailCheck(db, token, ip = null) {
  const c = await findEmailCheck(db, token);
  if (!c) throw fail(410, "check_gone", "This link has expired or was already used");
  await db.query(`update school_email_check set confirmed_at = now() where id = $1`, [c.id]);
  await db.query(`update school set contact_email = $2, contact_email_confirmed_at = now() where id = $1`, [c.school_id, c.email]);
  const g = (await db.query(`select group_id from school where id = $1`, [c.school_id])).rows[0];
  await audit(db, { capacity: "school_contact", via: "ums", groupId: g.group_id, action: "school.email_confirmed",
    targetType: "school", targetId: c.school_id, after: { domain: c.email.split("@")[1] } });
  return { school_id: c.school_id, school_name: c.school_name };
}

/** What still stops Leroy verifying a school. Empty = ready. */
export function verificationGaps(s) {
  const gaps = [];
  if (!s.website) gaps.push("website");
  if (!s.email_domain) gaps.push("email_domain");
  if (!s.contact_email_confirmed_at || !onDomain(s.contact_email, s.email_domain)) gaps.push("confirmed_school_email");
  return gaps;
}

// --- approved apps ------------------------------------------------------------------

/** Approved apps, with whether each is on at this school. */
export async function schoolApps(db, schoolId) {
  return (await db.query(
    `select a.code as app, a.name, a.purpose, a.data_used, coalesce(sa.enabled, false) as enabled, sa.changed_at
       from app a left join school_app sa on sa.app_code = a.code and sa.school_id = $1
      where a.approved and a.data_mode = 'school_agreement' and a.status = 'active' and a.code not in ('ums','ums-admin')
      order by a.name`, [schoolId])).rows;
}

export async function setSchoolApp(db, { schoolId, appCode, enabled, actor }) {
  const app = (await db.query(`select code, approved, data_mode from app where code = $1`, [appCode])).rows[0];
  if (!app || app.data_mode !== "school_agreement" || ["ums", "ums-admin"].includes(app.code)) throw fail(404, "not_found", "No such app");
  if (enabled && !app.approved) throw fail(409, "app_not_approved", "This app is not on the approved list");
  const s = (await db.query(`select id, group_id from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  if (enabled) await requireWritable(db, s.group_id);
  await db.query(
    `insert into school_app (school_id, app_code, enabled, changed_by_account, changed_at) values ($1,$2,$3,$4, now())
     on conflict (school_id, app_code) do update set enabled = excluded.enabled, changed_by_account = excluded.changed_by_account, changed_at = now()`,
    [schoolId, app.code, !!enabled, actor.accountId ?? null]);
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via,
    groupId: s.group_id, action: enabled ? "school_app.enable" : "school_app.disable", targetType: "school", targetId: schoolId, after: { app: app.code } });
  return { school_id: schoolId, app: app.code, enabled: !!enabled };
}

/**
 * Is the app on at a school where the person belongs? Their own schools, and for a
 * parent their children's (one school of a trust can have it on and another off).
 * Someone with neither, such as a trust's own staff: any school of the group.
 */
export async function appEnabledFor(db, personId, appCode) {
  return (await db.query(
    `with mine as (
       select m.school_id from membership m where m.person_id = $1 and m.status = 'active'
       union select m.school_id from guardianship g join membership m on m.person_id = g.pupil_person_id and m.role = 'pupil' and m.status = 'active'
              where g.guardian_person_id = $1 and g.status = 'active' and child_visible(g.pupil_person_id))
     select 1 from person p join school s on s.group_id = p.group_id and not s.is_personal and s.status = 'active'
       join school_app sa on sa.school_id = s.id and sa.app_code = $2 and sa.enabled
       join app a on a.code = sa.app_code and a.approved
      where p.id = $1
        and (s.id in (select school_id from mine) or not exists (select 1 from mine))
      limit 1`, [personId, appCode])).rowCount > 0;
}

const csvCell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/** The approved-apps list a school admin downloads: app, purpose, data used, on/off. */
export function appsCsv(school, apps) {
  const lines = [["App", "Purpose", "Data used", "Switched on"].join(",")];
  for (const a of apps) lines.push([a.name, a.purpose ?? "[not written yet]", a.data_used ?? "[not written yet]", a.enabled ? "yes" : "no"].map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

export const _test = { hash, addMonths };
