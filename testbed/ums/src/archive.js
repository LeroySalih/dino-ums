// Archive a school (Leroy, Dec 11 2026). See docs/design/11-archive-school.md.
//
// Archiving a school:
//   - sets school.status = 'archived' (hidden from the default school lists),
//   - disables its active classes (class.status = 'archived'),
//   - suspends its active memberships (staff and pupils).
// It marks each class and membership it changed, so unarchiving puts back
// exactly those and leaves alone anything disabled or suspended for another
// reason. Nothing is deleted, and logins are not switched off: a person whose
// only school was this one simply gets no school to sign in to (apps get
// 403 school_archived); a person who is also in another school keeps that.
// The data agreement and its 12-month read-only-then-delete clock are not
// touched: ending the agreement is a separate step.
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * SQL: person `p` is cut off by an archive: their memberships were suspended
 * with an archived school, they have no other active membership in an active
 * school and no group role. (Guardians with no membership are not affected.)
 */
export const cutOffByArchive = (p = "p") => `(
  exists (select 1 from membership xm where xm.person_id = ${p}.id and xm.suspended_with_school)
  and not exists (select 1 from membership xm join school xs on xs.id = xm.school_id
                   where xm.person_id = ${p}.id and xm.status = 'active' and xs.status = 'active')
  and not exists (select 1 from group_role xg where xg.person_id = ${p}.id))`;

/**
 * For an account with no school to sign in to (in groupId, if given): true
 * when that is because a school it was in was archived, so /v1/context can
 * answer 403 school_archived rather than no_school.
 */
export async function archivedOnly(db, accountId, groupId = null) {
  const gid = /^[0-9a-f-]{36}$/i.test(String(groupId ?? "")) ? groupId : null;
  return (await db.query(
    `select 1 from person p join membership m on m.person_id = p.id and m.suspended_with_school
      where p.account_id = $1 and p.status = 'active' and ($2::uuid is null or p.group_id = $2) limit 1`, [accountId, gid])).rowCount > 0;
}

async function lockSchool(db, schoolId) {
  const s = (await db.query(
    `select id, group_id, name, short_code, status, archived_at, archived_by, archive_note
       from school where id = $1 and not is_personal for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  return s;
}

/**
 * What archiving would change, without changing anything: classes, members by
 * role, and how many logins would be left with no school at all.
 */
export async function archivePreview(db, schoolId) {
  const s = (await db.query(`select id, group_id, name, short_code, status, archived_at from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const classes = (await db.query(`select count(*)::int n from class where school_id = $1 and status = 'active'`, [schoolId])).rows[0].n;
  const members = Object.fromEntries((await db.query(
    `select role, count(*)::int n from membership where school_id = $1 and status = 'active' group by role order by role`, [schoolId])).rows.map((r) => [r.role, r.n]));
  // Logins with an active membership here and none in any other active school.
  const people = (await db.query(
    `select count(distinct p.account_id)::int as accounts,
            count(distinct p.account_id) filter (where not exists (
              select 1 from person op join membership om on om.person_id = op.id and om.status = 'active'
                join school os on os.id = om.school_id and os.status = 'active' and not os.is_personal
               where op.account_id = p.account_id and om.school_id <> $1))::int as only_here
       from membership m join person p on p.id = m.person_id
      where m.school_id = $1 and m.status = 'active'`, [schoolId])).rows[0];
  const otherSchools = (await db.query(
    `select count(*)::int n from school where group_id = $1 and id <> $2 and status = 'active' and not is_personal`, [s.group_id, schoolId])).rows[0].n;
  return { school: { id: s.id, group_id: s.group_id, name: s.name, short_code: s.short_code, status: s.status, archived_at: s.archived_at },
    classes, members, accounts: people.accounts, accounts_with_no_other_school: people.only_here, other_schools_in_group: otherSchools };
}

/** Archives the school. Returns what changed. */
export async function archiveSchool(db, { schoolId, note = null, accountId = null }) {
  const s = await lockSchool(db, schoolId);
  if (s.status === "archived") throw fail(409, "already_archived", "This school is already archived");
  const preview = await archivePreview(db, schoolId);
  await db.query(`update school set status = 'archived', archived_at = now(), archived_by = $2, archive_note = $3 where id = $1`,
    [schoolId, accountId, note ? String(note).trim().slice(0, 300) || null : null]);
  const classes = (await db.query(
    `update class set status = 'archived', archived_with_school = true where school_id = $1 and status = 'active'`, [schoolId])).rowCount;
  const memberships = (await db.query(
    `update membership set status = 'suspended', suspended_with_school = true where school_id = $1 and status = 'active'`, [schoolId])).rowCount;
  return { school_id: schoolId, group_id: s.group_id, status: "archived", classes_disabled: classes, memberships_suspended: memberships,
    members: preview.members, accounts_with_no_other_school: preview.accounts_with_no_other_school };
}

/** Unarchives the school: puts back the classes and memberships the archive changed. */
export async function unarchiveSchool(db, { schoolId }) {
  const s = await lockSchool(db, schoolId);
  if (s.status !== "archived") throw fail(409, "not_archived", "This school is not archived");
  const classes = (await db.query(
    `update class set status = 'active', archived_with_school = false where school_id = $1 and archived_with_school`, [schoolId])).rowCount;
  // A membership ended while archived stays ended (its flag is cleared below).
  const memberships = (await db.query(
    `update membership set status = 'active', suspended_with_school = false
      where school_id = $1 and suspended_with_school and status = 'suspended'`, [schoolId])).rowCount;
  await db.query(`update membership set suspended_with_school = false where school_id = $1 and suspended_with_school`, [schoolId]);
  await db.query(`update school set status = 'active', archived_at = null, archived_by = null, archive_note = null where id = $1`, [schoolId]);
  return { school_id: schoolId, group_id: s.group_id, status: "active", classes_enabled: classes, memberships_restored: memberships,
    was_archived_at: s.archived_at };
}

/** Refuses a change that would bring part of an archived school back on its own. */
export async function refuseIfArchived(db, schoolId, what = "change this") {
  const s = (await db.query(`select status from school where id = $1`, [schoolId])).rows[0];
  if (s?.status === "archived") throw fail(409, "school_archived", `The school is archived. Unarchive it before you ${what}.`);
}
