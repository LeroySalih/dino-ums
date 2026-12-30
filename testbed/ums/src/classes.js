// Classes that school admins make from inside an app, and pupils joining them with
// a join code (docs/design/03-api.md, "Classes and pupils"; 08-sign-up.md).
// Only school admins make classes (Leroy, Dec 16 2026), mostly on UMS's own
// page (src/schoolpeople.js); a teacher who tries gets 403 school_admins_only.
//
//   POST /v1/classes                         context token: a school admin makes a class
//   POST /v1/classes/join                    Keycloak token: a signed-in pupil types a join code
//   GET  /v1/classes/:id/join-requests       context token: teacher sees who is waiting
//   POST /v1/classes/:id/join-requests/:person_id/approve | reject
//
// Joining by link or code always waits for the class's teacher to say yes
// (Leroy, Dec 4). Classes exist only in verified schools (Leroy, Dec 5, 2026:
// no personal data outside schools), so pupils only ever join a school.
import express from "express";
import { randomInt } from "node:crypto";
import { requireAppOn } from "./appschools.js";
import { asViewer, pool, query, tx } from "./db.js";
import { capacityForClass } from "./caps.js";
import { waitingThroughRules } from "./access.js";
import { audit, ensurePerson } from "./people.js";
import { config } from "./config.js";
import { requirePupilData, requireWritable } from "./agreements.js";
import { isSchoolOpen, schoolOpen } from "./pilot.js";
import { requireAppFlow } from "./installation.js";
import { refuseNoSchoolWrites } from "./noschool.js";

/** The link a teacher shares: opens the pupil "join and make an account" page. */
export const joinUrl = (code) => `${config.publicUrl}/join/${code}`;

// No 0/O, 1/I/L: join codes are read off a board.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const newJoinCode = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

/** Which school a new class goes in, and the capacity that allows it. */
export async function classTarget(db, ctx, schoolId) {
  const caps = ctx.caps ?? [];
  if (!schoolId) {
    // An admin of exactly one school needn't say which. Nor need a teacher, who is told why not below.
    const at = (roles) => [...new Set(caps.filter((c) => roles.includes(c.r) && c.school).map((c) => c.school))];
    const mine = at(["school_admin"]).length ? at(["school_admin"]) : at(["teacher"]);
    if (mine.length !== 1) throw Object.assign(new Error("school_id is required"), { status: 400, code: "bad_request" });
    schoolId = mine[0];
  }
  const school = (await db.query(`select * from school where id = $1 and status = 'active' and not is_personal`, [schoolId])).rows[0];
  if (!school || school.group_id !== ctx.grp) throw Object.assign(new Error("No such school"), { status: 404, code: "not_found" });
  if (!isSchoolOpen(school)) {
    throw Object.assign(new Error("Classes can only be made in a verified school"), { status: 403, code: "school_not_verified" });
  }
  if (caps.some((c) => c.r === "school_admin" && c.school === school.id)) return { school, capacity: `school_admin:school:${school.id}` };
  throw Object.assign(new Error("Only a school admin can make classes. Ask your school admin"), { status: 403, code: "school_admins_only" });
}

/** A school admin makes a class from an app, and is its first teacher until the school changes that. */
export async function createClass(db, { ctx, schoolId, name, subject, yearGroup, academicYear, code, joinPolicy }) {
  const { school, capacity } = await classTarget(db, ctx, schoolId);
  await requireAppOn(db, { ctx, schoolId: school.id, capacity });
  if (!name?.trim()) throw Object.assign(new Error("name is required"), { status: 400, code: "bad_request" });
  await requireWritable(db, school.group_id);
  if (joinPolicy && !["open", "approval", "closed"].includes(joinPolicy)) throw Object.assign(new Error("join_policy must be open, approval or closed"), { status: 400, code: "bad_request" });
  let cls;
  for (let i = 0; !cls; i++) {
    try {
      await db.query("savepoint new_class");
      cls = (await db.query(
        `insert into class (school_id, group_id, name, code, subject, year_group, academic_year, join_code, join_policy, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         returning id, school_id, group_id, name, code, subject, year_group, academic_year, join_code, join_policy, status`,
        [school.id, school.group_id, name.trim(), code?.trim() || null, subject?.trim() || null, yearGroup ?? null, academicYear ?? null,
         newJoinCode(), joinPolicy ?? "approval", ctx.sub])).rows[0];
    } catch (e) {
      await db.query("rollback to savepoint new_class");
      if (e.code === "23505" && /join_code/.test(e.constraint ?? e.detail ?? "") && i < 5) continue;
      if (e.code === "23505") throw Object.assign(new Error("A class with that code already exists in this school"), { status: 409, code: "class_code_taken" });
      throw e;
    }
  }
  await db.query(`insert into class_member (class_id, person_id, role, status, added_by) values ($1,$2,'teacher','active',$2)`, [cls.id, ctx.sub]);
  await audit(db, { actorAccount: ctx.acct, actorPerson: ctx.sub, capacity, via: ctx.aud, groupId: cls.group_id,
    action: "class.create", targetType: "class", targetId: cls.id, after: { name: cls.name, school: school.id } });
  return cls;
}

/**
 * May this account join classes in this school group as a pupil? Only one that is, or was, a pupil there
 * (Leroy, Dec 30 2026): a pupil who signed up alone or whose parent made their account gets a separate account
 * for school, and an adult's account can't be a pupil's. Someone who only asked and isn't in may ask again,
 * unless the account came from home or has an email address (an adult's).
 */
export async function mayJoinAsPupil(db, accountId, groupId) {
  return (await db.query(
    `select 1 from account a join person p on p.account_id = a.id and p.group_id = $2 join membership m on m.person_id = p.id and m.role = 'pupil'
      where a.id = $1 and (m.status in ('active','suspended','left') or m.started_at is not null
        or (a.email is null and a.self_signed_up_at is null and a.parent_signed_up_at is null and a.home_parent_account_id is null)) limit 1`, [accountId, groupId])).rowCount > 0;
}
export const SEPARATE_ACCOUNT = "This account can't join a class at this school. If you are a pupil, make a separate account for school: open the class link again and choose a new username and password. Your other account stays as it is. Adults can't join a class as a pupil.";

/**
 * A signed-in account joins a class by its join code. isNew: made just now on the class's own page. Makes (or reuses) a
 * person in the class's group, a pupil membership at the school and a place
 * in the class: active for an open class, pending for one that needs a yes.
 */
export async function joinClass(db, { account, joinCode, via, isNew = false }) {
  await requireAppFlow(db, "teacher", via);
  const code = String(joinCode ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(code)) throw Object.assign(new Error("Type the code your teacher gave you"), { status: 400, code: "bad_join_code" });
  const cls = (await db.query(
    `select c.*, s.status as school_status from class c join school s on s.id = c.school_id
      where c.join_code = $1 and c.status = 'active' and c.join_policy <> 'closed'
        and ${schoolOpen("s")} and not s.is_personal`, [code])).rows;
  if (cls.length !== 1 || cls[0].school_status !== "active") throw Object.assign(new Error("No class has that code"), { status: 404, code: "no_such_class" });
  const c = cls[0];
  // Pupils only under the school's data agreement (Leroy, Dec 5 2026).
  await requirePupilData(db, c.group_id);
  // A school that doesn't use the pupil role takes no pupils (src/schoolroles.js).
  if (!(await db.query(`select 1 from school_role where school_id = $1 and role = 'pupil' and archived_at is null`, [c.school_id])).rowCount) {
    throw Object.assign(new Error("This school doesn't take pupils in UMS"), { status: 409, code: "role_not_used" });
  }
  const staff = (await db.query(
    `select 1 from person p join membership m on m.person_id = p.id
      where p.account_id = $1 and p.group_id = $2 and m.role <> 'pupil' and m.status in ('active','pending')`, [account.id, c.group_id])).rowCount;
  if (staff) throw Object.assign(new Error("Staff are added to classes by the school, not with a join code"), { status: 409, code: "staff_cannot_join" });
  if (!isNew && !(await mayJoinAsPupil(db, account.id, c.group_id))) throw Object.assign(new Error(SEPARATE_ACCOUNT), { status: 409, code: "separate_account_needed" });

  // Names: from the account's own default name (the pupil's personal group).
  const own = (await db.query(
    `select p.given_name, p.family_name from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and g.kind = 'personal' order by p.id limit 1`, [account.id])).rows[0] ?? {};
  const [given, ...rest] = (account.display_name ?? "").split(" ");
  const person = await ensurePerson(db, { accountId: account.id, groupId: c.group_id,
    given: own.given_name ?? (given || null), family: own.family_name ?? (rest.join(" ") || null) });
  // Every pupil who joins by link or code waits for the teacher (Leroy, Dec 4).
  // join_policy only matters to say 'closed' (no joining at all).
  const status = "pending";

  const m = (await db.query(
    `select * from membership where person_id = $1 and school_id = $2 and role = 'pupil' and status in ('pending','invited','active','suspended')`,
    [person.id, c.school_id])).rows[0];
  if (!m) {
    await db.query(`insert into membership (person_id, school_id, role, status, started_at) values ($1,$2,'pupil',$3, case when $3 = 'active' then now() end)`,
      [person.id, c.school_id, status]);
  } else if (m.status === "pending" && status === "active") {
    await db.query(`update membership set status = 'active', started_at = now() where id = $1`, [m.id]);
  }
  const placed = (await db.query(
    `insert into class_member (class_id, person_id, role, status) values ($1,$2,'pupil',$3)
     on conflict (class_id, person_id, role) do update set status = case when class_member.status = 'active' then 'active' else excluded.status end, left_at = null
     returning status`, [c.id, person.id, status])).rows[0];
  await audit(db, { actorAccount: account.id, actorPerson: person.id, capacity: "self", via, groupId: c.group_id,
    action: "class.join", targetType: "class", targetId: c.id, after: { status: placed.status } });
  return { class_id: c.id, class_name: c.name, group_id: c.group_id, person_id: person.id, status: placed.status };
}

/** Teacher of the class (or school admin) says yes or no to a pupil waiting to join. */
export async function decideJoin(db, { ctx, classId, personId, approve }) {
  const cls = (await db.query(`select * from class where id = $1`, [classId])).rows[0];
  if (!cls || cls.group_id !== ctx.grp) throw Object.assign(new Error("No such class"), { status: 404, code: "not_found" });
  const capacity = capacityForClass(ctx.caps ?? [], cls);
  await requireAppOn(db, { ctx, schoolId: cls.school_id, capacity });
  if (!capacity) throw Object.assign(new Error("Only the class's teachers or a school admin can decide"), { status: 403, code: "forbidden" });
  const r = await settleJoin(db, { cls, personId, approve, by: ctx.sub });
  await audit(db, { actorAccount: ctx.acct, actorPerson: ctx.sub, capacity, via: ctx.aud, groupId: cls.group_id,
    action: approve ? "class.join_approve" : "class.join_reject", targetType: "person", targetId: personId, after: { class: classId } });
  return r;
}

/**
 * The change itself, once the caller may decide (teachers above; the site
 * admin through admin.class.decide_join, which writes its own audit row).
 */
export async function settleJoin(db, { cls, personId, approve, by = null }) {
  const classId = cls.id;
  const row = (await db.query(
    `select * from class_member where class_id = $1 and person_id = $2 and role = 'pupil' and status = 'pending' for update`, [classId, personId])).rows[0];
  if (!row) throw Object.assign(new Error("Nobody is waiting with that id"), { status: 404, code: "not_found" });
  if (approve) {
    await requirePupilData(db, cls.group_id);
    await db.query(`update class_member set status = 'active', joined_at = now(), added_by = $3 where class_id = $1 and person_id = $2 and role = 'pupil'`, [classId, personId, by]);
    await db.query(`update membership set status = 'active', started_at = coalesce(started_at, now())
                     where person_id = $1 and school_id = $2 and role = 'pupil' and status = 'pending'`, [personId, cls.school_id]);
  } else {
    await db.query(`update class_member set status = 'left', left_at = now() where class_id = $1 and person_id = $2 and role = 'pupil'`, [classId, personId]);
    // Leave the school membership pending only if they wait for another class there.
    await db.query(`update membership m set status = 'rejected', ended_at = now()
                     where m.person_id = $1 and m.school_id = $2 and m.role = 'pupil' and m.status = 'pending'
                       and not exists (select 1 from class_member cm join class c on c.id = cm.class_id
                                        where cm.person_id = $1 and c.school_id = $2 and cm.status in ('pending','active'))`, [personId, cls.school_id]);
  }
  return { class_id: classId, person_id: personId, status: approve ? "active" : "rejected" };
}

export function classRoutes({ keycloakAuth, contextAuth }) {
  const r = express.Router();

  r.post("/v1/classes", contextAuth, async (req, res) => {
    refuseNoSchoolWrites(req.ctx);
    const b = req.body ?? {};
    const cls = await tx((db) => createClass(db, { ctx: req.ctx, schoolId: b.school_id ?? null, name: b.name, subject: b.subject,
      yearGroup: b.year_group, academicYear: b.academic_year, code: b.code, joinPolicy: b.join_policy }));
    // The new class shows in the context token's caps from the next renewal.
    res.status(201).json({ class: { ...cls, join_url: joinUrl(cls.join_code) }, note: "Renew the context token to see this class in caps." });
  });

  r.post("/v1/classes/join", keycloakAuth, async (req, res) => {
    const out = await tx((db) => joinClass(db, { account: req.account, joinCode: req.body?.join_code, via: req.app_code }));
    res.status(out.status === "active" ? 201 : 202).json(out);
  });

  r.get("/v1/classes/:id/join-requests", contextAuth, async (req, res) => {
    const cls = (await query(`select * from class where id = $1`, [req.params.id])).rows[0];
    if (!cls || cls.group_id !== req.ctx.grp) throw Object.assign(new Error("No such class"), { status: 404, code: "not_found" });
    await requireAppOn(pool, { ctx: req.ctx, schoolId: cls.school_id, capacity: capacityForClass(req.ctx.caps ?? [], cls) });
    if (!capacityForClass(req.ctx.caps ?? [], cls)) throw Object.assign(new Error("Only the class's teachers or a school admin can see this"), { status: 403, code: "forbidden" });
    // As the person asking (row level security), then through the school's access rules (rule 3).
    const r = await asViewer(req.ctx.sub, async (db) => waitingThroughRules(db, { ctx: req.ctx, cls, rows: (await db.query(
      `select p.id as person_id, p.given_name, p.family_name, cm.joined_at as asked_at
         from class_member cm join person p on p.id = cm.person_id
        where cm.class_id = $1 and cm.role = 'pupil' and cm.status = 'pending' order by cm.joined_at`, [cls.id])).rows }));
    res.set("Cache-Control", "no-store").json({ access_rules: r.mode, requests: r.rows });
  });

  for (const [verb, approve] of [["approve", true], ["reject", false]]) {
    r.post(`/v1/classes/:id/join-requests/:person_id/${verb}`, contextAuth, async (req, res) => {
      res.json(await tx((db) => decideJoin(db, { ctx: req.ctx, classId: req.params.id, personId: req.params.person_id, approve })));
    });
  }
  return r;
}

