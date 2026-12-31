// School invitations for teachers (Leroy, Dec 4 2026: no school creation or
// verification for now; a school admin invites teachers to their school).
//
// A school admin (or the group's owner/admin) enters an email. UMS keeps only
// a hash of the invite token and emails the link (or hands it back when UMS
// has no email settings). The link opens /signup/invite/<token>: the teacher
// signs up, or signs in, with that email, and becomes an active teacher at the
// school, as a person in the school's group.
//
// A teacher's invitation can name the classes they will teach (Leroy, Dec 16
// 2026): the email lists them and accepting puts the teacher in them. Someone
// already on the staff is invited the same way to be given more classes.
import express from "express";
import { createHash, randomBytes } from "node:crypto";
import { config } from "./config.js";
import { query, tx } from "./db.js";
import { audit, ensureClassMember, ensureMembership, ensurePerson } from "./people.js";
import { mailConfigured, send } from "./mailer.js";
import { requireWritable } from "./agreements.js";
import { isSchoolOpen } from "./pilot.js";
import { requireAppFlow } from "./installation.js";
import { isRoleKey, requireSchoolRole, schoolRoles, withArticle } from "./schoolroles.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const hash = (token) => createHash("sha256").update(token).digest("hex");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The standard staff roles. A school's own roles (custom_...) are staff roles too. */
export const ROLES = ["teacher", "school_admin", "year_leader", "technician", "librarian"];
const isStaffRole = (r) => isRoleKey(r) && r !== "pupil";
/** The staff roles this school uses, so the ones people can be invited to. */
export const invitableRoles = async (db, schoolId) => (await schoolRoles(db, schoolId)).filter(isStaffRole);
export const inviteUrl = (token) => `${config.publicUrl}/signup/invite/${token}`;

/** Shows j***@bisak.org: enough to recognise, not enough to harvest. */
export const maskEmail = (e) => String(e ?? "").replace(/^(.)[^@]*(@.*)$/, "$1***$2");

const label = (c) => (c.code ? `${c.code}${c.name && c.name !== c.code ? ` · ${c.name}` : ""}` : c.name ?? "");

/** The classes an invitation is for that are still active. */
export async function invitationClasses(db, invitationId) {
  return (await db.query(
    `select c.id, c.code, c.name from invitation_class ic join class c on c.id = ic.class_id and c.status = 'active'
      where ic.invitation_id = $1 order by coalesce(c.code, c.name), c.name`, [invitationId])).rows.map((c) => ({ ...c, label: label(c) }));
}

/** Active classes of the school with these ids; refuses the lot if one isn't. */
async function chosenClasses(db, schoolId, classIds) {
  const ids = [...new Set([classIds ?? []].flat().map((x) => String(x).toLowerCase()))];
  if (!ids.length) return [];
  const rows = (await db.query(`select id from class where school_id = $1 and status = 'active' and id::text = any($2::text[])`, [schoolId, ids])).rows;
  if (rows.length !== ids.length) throw fail(400, "bad_class", "Some of those classes are not active classes of this school");
  return rows.map((r) => r.id);
}

/** The capacity that lets this context token invite staff to the school, or null. */
export function inviteCapacity(ctx, school) {
  if (!school || school.group_id !== ctx.grp) return null;
  for (const c of ctx.caps ?? []) if (c.r === "school_admin" && c.school === school.id) return `school_admin:school:${school.id}`;
  for (const c of ctx.caps ?? []) if (c.r === "group_owner" || c.r === "group_admin") return `${c.r}:group:${school.group_id}`;
  return null;
}

/**
 * Makes an invitation and returns { invitation, token }. An older invitation
 * still open for the same email and school is revoked, so only the newest link works.
 */
export async function createInvitation(db, { schoolId, email, role = "teacher", classIds = [], invitedBy = null, actor }) {
  await requireAppFlow(db, "school", actor?.via);
  const addr = String(email ?? "").trim().toLowerCase();
  if (!EMAIL.test(addr) || addr.length > 254) throw fail(400, "bad_email", "That email address does not look right");
  if (!isStaffRole(role)) throw fail(400, "bad_role", `role must be one of ${ROLES.join(", ")}, or one of the school's own roles`);
  const school = (await db.query(`select * from school where id = $1 and status = 'active' and not is_personal`, [schoolId])).rows[0];
  if (!school) throw fail(404, "not_found", "No such school");
  await requireSchoolRole(db, school.id, role);
  // Staff accounts exist only in verified schools (Leroy, Dec 5, 2026).
  if (!isSchoolOpen(school)) throw fail(403, "school_not_verified", "Verify the school (or start its pilot) before inviting staff");
  await requireWritable(db, school.group_id);
  const classes = await chosenClasses(db, school.id, classIds);
  if (classes.length && role !== "teacher") throw fail(400, "bad_request", "Only a teacher can be given classes");
  const already = !classes.length && (await db.query(
    `select 1 from account a join person p on p.account_id = a.id
       join membership m on m.person_id = p.id and m.school_id = $2 and m.role = $3 and m.status = 'active'
      where a.email = $1`, [addr, school.id, role])).rowCount;
  if (already) throw fail(409, "already_member", `That person is already a ${role} at this school`);
  await db.query(
    `update invitation set revoked_at = now()
      where school_id = $1 and email = $2 and role = $3 and accepted_at is null and revoked_at is null`, [school.id, addr, role]);
  const token = randomBytes(24).toString("base64url");
  const inv = (await db.query(
    `insert into invitation (group_id, school_id, role, email, token_hash, invited_by, source, expires_at)
     values ($1,$2,$3,$4,$5,$6,'ums', now() + make_interval(days => $7)) returning *`,
    [school.group_id, school.id, role, addr, hash(token), invitedBy, config.signup.inviteDays])).rows[0];
  if (classes.length) await db.query(`insert into invitation_class (invitation_id, class_id) select $1, unnest($2::uuid[])`, [inv.id, classes]);
  await audit(db, { actorAccount: actor?.acct ?? null, actorPerson: invitedBy, capacity: actor?.capacity ?? null, via: actor?.via ?? null,
    groupId: school.group_id, action: "invitation.create", targetType: "invitation", targetId: inv.id,
    after: { school: school.id, role, email: maskEmail(addr), ...(classes.length ? { classes } : {}) } });
  return { invitation: inv, token, school };
}

/** Emails the link if UMS can send email. Marks it sent. Returns true if sent. */
export async function sendInvitation(db, { invitation, token, school }) {
  const link = inviteUrl(token);
  const what = withArticle((await db.query(`select school_role_label($1, $2) as l`, [invitation.school_id, invitation.role])).rows[0].l);
  const classes = await invitationClasses(db, invitation.id);
  const sent = await send({
    to: invitation.email,
    subject: `You're invited to join ${school.name}`,
    text: `You've been invited to join ${school.name} as ${what} on mr-salih.org (Dino, the Materials Shop and other apps).\n\n`
      + (classes.length ? `You will teach ${classes.length === 1 ? "this class" : "these classes"}:\n${classes.map((c) => `- ${c.label}`).join("\n")}\n\n` : "")
      + `Open this link to accept. If you don't have an account yet, you can make one there with this email address:\n${link}\n\n`
      + `The link works for ${config.signup.inviteDays} days. If you weren't expecting this, you can ignore it.`,
  });
  if (sent) await db.query(`update invitation set sent_at = now() where id = $1`, [invitation.id]);
  return sent;
}

/** The open invitation for a token, with its school, or a reason it can't be used. */
export async function findInvitation(db, token) {
  if (typeof token !== "string" || !/^[\w-]{20,64}$/.test(token)) return { error: "not_found" };
  const inv = (await db.query(
    `select i.*, school_role_label(i.school_id, i.role) as role_name, s.name as school_name, s.status as school_status, s.verification as school_verification, s.rollout as school_rollout, s.pilot_until as school_pilot_until, s.country_code as school_country
       from invitation i join school s on s.id = i.school_id
      where i.token_hash = $1`, [hash(token)])).rows[0];
  if (!inv || inv.school_status !== "active" || !isSchoolOpen({ verification: inv.school_verification, rollout: inv.school_rollout, pilot_until: inv.school_pilot_until })) return { error: "not_found" };
  if (inv.revoked_at) return { error: "revoked", invitation: inv };
  if (inv.accepted_at) return { error: "accepted", invitation: inv };
  if (new Date(inv.expires_at) < new Date()) return { error: "expired", invitation: inv };
  return { invitation: inv };
}

/**
 * The account takes up the invitation: a person in the school's group (made
 * or reused), and an active membership at the school in the invited role.
 * The account's email must be the invited one.
 */
export async function acceptInvitation(db, { invitationId, account, via }) {
  await requireAppFlow(db, "school", via);
  const inv = (await db.query(
    `select i.*, s.verification as school_verification, s.rollout as school_rollout, s.pilot_until as school_pilot_until
       from invitation i join school s on s.id = i.school_id
      where i.id = $1 for update of i`, [invitationId])).rows[0];
  if (!inv || inv.revoked_at || inv.accepted_at || new Date(inv.expires_at) < new Date()) throw fail(410, "invitation_gone", "This invitation can no longer be used");
  if (!isSchoolOpen({ verification: inv.school_verification, rollout: inv.school_rollout, pilot_until: inv.school_pilot_until })) throw fail(410, "invitation_gone", "This school is not verified");
  if (!account.email || account.email.toLowerCase() !== inv.email.toLowerCase()) {
    throw fail(403, "invitation_email_mismatch", "This invitation is for a different email address");
  }
  // Names: from a person the account already has (e.g. at another school), else the account's own name.
  const known = (await db.query(`select given_name, family_name from person where account_id = $1 and given_name is not null limit 1`, [account.id])).rows[0];
  const [first, ...rest] = String(account.display_name ?? "").split(" ");
  const person = await ensurePerson(db, { accountId: account.id, groupId: inv.group_id,
    given: known?.given_name ?? (first || null), family: known?.family_name ?? (rest.join(" ") || null) });
  if (person.status !== "active") await db.query(`update person set status = 'active', left_at = null, delete_after = null where id = $1`, [person.id]);
  // Someone who left and is invited back gets the place they had, so the apps hear that they are back (migration 036).
  await db.query(
    `update membership set status = 'active', ended_at = null
      where id = (select id from membership where person_id = $1 and school_id = $2 and role = $3 and status = 'left' order by ended_at desc nulls last limit 1)
        and not exists (select 1 from membership where person_id = $1 and school_id = $2 and role = $3 and status in ('pending','invited','active','suspended'))`,
    [person.id, inv.school_id, inv.role]);
  const m = await ensureMembership(db, { personId: person.id, schoolId: inv.school_id, role: inv.role });
  if (m.status !== "active") await db.query(`update membership set status = 'active', started_at = coalesce(started_at, now()) where id = $1`, [m.id]);
  // Classes archived since the invitation was sent are left out.
  const classes = inv.role === "teacher" ? await invitationClasses(db, inv.id) : [];
  for (const c of classes) await ensureClassMember(db, { classId: c.id, personId: person.id, role: "teacher", addedBy: inv.invited_by });
  await db.query(`update invitation set accepted_at = now(), accepted_person_id = $2 where id = $1`, [inv.id, person.id]);
  await audit(db, { actorAccount: account.id, actorPerson: person.id, capacity: "self", via, groupId: inv.group_id,
    action: "invitation.accept", targetType: "invitation", targetId: inv.id, after: { school: inv.school_id, role: inv.role, ...(classes.length ? { classes: classes.map((c) => c.id) } : {}) } });
  return { group_id: inv.group_id, school_id: inv.school_id, person_id: person.id, role: inv.role };
}

const publicInvitation = (i) => ({ id: i.id, school_id: i.school_id, role: i.role, email: i.email, sent_at: i.sent_at, expires_at: i.expires_at,
  status: i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : new Date(i.expires_at) < new Date() ? "expired" : "open" });

export function invitationRoutes({ keycloakAuth, contextAuth }) {
  const r = express.Router();

  // A school admin invites staff. Returns the link too when UMS could not email it.
  r.post("/v1/schools/:id/invitations", contextAuth, async (req, res) => {
    const school = (await query(`select * from school where id = $1`, [req.params.id])).rows[0];
    const capacity = inviteCapacity(req.ctx, school);
    if (!capacity) throw fail(403, "forbidden", "Only the school's admins can invite staff");
    const out = await tx(async (db) => {
      const made = await createInvitation(db, { schoolId: school.id, email: req.body?.email, role: req.body?.role ?? "teacher", classIds: req.body?.class_ids,
        invitedBy: req.ctx.sub, actor: { acct: req.ctx.acct, capacity, via: req.ctx.aud } });
      const emailed = await sendInvitation(db, made);
      return { invitation: publicInvitation(made.invitation), emailed, ...(emailed ? {} : { invite_url: inviteUrl(made.token) }) };
    });
    res.status(201).json(out);
  });

  r.get("/v1/schools/:id/invitations", contextAuth, async (req, res) => {
    const school = (await query(`select * from school where id = $1`, [req.params.id])).rows[0];
    if (!inviteCapacity(req.ctx, school)) throw fail(403, "forbidden", "Only the school's admins can see invitations");
    const rows = (await query(`select * from invitation where school_id = $1 and role not in ('pupil','guardian','group_admin')
                                order by expires_at desc limit 200`, [school.id])).rows;
    res.json({ invitations: rows.map(publicInvitation), email_configured: mailConfigured() });
  });

  r.delete("/v1/invitations/:id", contextAuth, async (req, res) => {
    const inv = (await query(`select i.*, s.group_id as school_group from invitation i join school s on s.id = i.school_id where i.id = $1`, [req.params.id])).rows[0];
    const school = inv ? { id: inv.school_id, group_id: inv.school_group } : null;
    const capacity = inviteCapacity(req.ctx, school);
    if (!capacity) throw fail(404, "not_found", "No such invitation");
    await query(`update invitation set revoked_at = now() where id = $1 and accepted_at is null and revoked_at is null`, [inv.id]);
    await audit({ query }, { actorAccount: req.ctx.acct, actorPerson: req.ctx.sub, capacity, via: req.ctx.aud, groupId: inv.group_id,
      action: "invitation.revoke", targetType: "invitation", targetId: inv.id });
    res.status(204).end();
  });

  // An app accepting for a signed-in user who followed the link in the app.
  r.post("/v1/invitations/:token/accept", keycloakAuth, async (req, res) => {
    const found = await findInvitation({ query }, req.params.token);
    if (found.error) throw fail(found.error === "not_found" ? 404 : 410, `invitation_${found.error}`, "This invitation can no longer be used");
    res.json(await tx((db) => acceptInvitation(db, { invitationId: found.invitation.id, account: req.account, via: req.app_code })));
  });
  return r;
}
