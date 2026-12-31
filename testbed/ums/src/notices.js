// Teacher resets of a pupil's password or PIN (Leroy, Dec 5 2026): logged in
// the audit log, and the pupil is told the next time they sign in.
import { randomInt } from "node:crypto";
import { audit, resetPin } from "./people.js";
import * as keycloak from "./keycloak.js";
import { requireOnlyHere } from "./usedelsewhere.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// No 0/O, 1/l/I: read off a screen and typed by a child.
const CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
export const tempPassword = () => Array.from({ length: 10 }, () => CHARS[randomInt(CHARS.length)]).join("").replace(/^(.{5})/, "$1-");

/**
 * A teacher (or school admin) gives a pupil a new temporary password. Keycloak
 * makes the pupil choose their own at the next sign-in, so the teacher never
 * knows the password the pupil goes on to use. Returns the temporary one, once.
 */
export async function resetPupilPassword(db, { personId, actor, kc = keycloak }) {
  const row = (await db.query(
    `select a.id as account_id, a.keycloak_sub, a.username, a.email from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  if (!row) throw fail(404, "not_found", "No such pupil");
  const staff = (await db.query(`select 1 from membership m join person p on p.id = m.person_id
                                   where p.account_id = $1 and m.role <> 'pupil' and m.status in ('active','pending','invited')`, [row.account_id])).rowCount;
  if (staff) throw fail(409, "not_a_pupil", "Staff reset their own password from the sign-in page");
  await requireOnlyHere(db, personId, "password");
  const password = tempPassword();
  await kc.setPassword(row.keycloak_sub, password, { temporary: true });
  await notify(db, { accountId: row.account_id, personId, kind: "password_reset", actor });
  return { username: row.username ?? row.email, temporary_password: password, note: "Shown once. The pupil chooses a new password when they next sign in." };
}

/** PIN pupils: new PIN (people.js), now also logged as a notice. */
export async function resetPupilPin(db, { personId, actor, kc = keycloak }) {
  await requireOnlyHere(db, personId, "PIN");
  const r = await resetPin(db, personId, kc);
  const acc = (await db.query(`select account_id from person where id = $1`, [personId])).rows[0];
  await notify(db, { accountId: acc.account_id, personId, kind: "pin_reset", actor });
  return r;
}

async function notify(db, { accountId, personId, kind, actor }) {
  const role = String(actor.capacity ?? "").split(":")[0] || null;
  const n = (await db.query(
    `insert into account_notice (account_id, person_id, kind, actor_person_id, actor_role) values ($1,$2,$3,$4,$5) returning id`,
    [accountId, personId, kind, actor.personId ?? null, role])).rows[0];
  await audit(db, { actorAccount: actor.accountId ?? null, actorPerson: actor.personId ?? null, capacity: actor.capacity ?? null, via: actor.via ?? null,
    groupId: actor.groupId ?? null, action: kind === "password_reset" ? "pupil.reset_password" : "pupil.reset_pin",
    targetType: "person", targetId: personId, after: { notice: n.id } });
}

/** Unseen notices for an account, as text a pupil can read. */
export async function unseenNotices(db, accountId) {
  const rows = (await db.query(
    `select n.id, n.kind, n.actor_role, n.created_at, short_name(p.given_name, p.family_name) as actor
       from account_notice n left join person p on p.id = n.actor_person_id
      where n.account_id = $1 and n.seen_at is null order by n.created_at`, [accountId])).rows;
  return rows.map((r) => {
    const who = `${r.actor_role === "school_admin" ? "Your school admin" : r.actor_role === "year_leader" ? "Your year leader" : "Your teacher"}${r.actor ? ` (${r.actor})` : ""}`;
    const what = r.kind === "password_reset" ? "reset your password" : "gave you a new PIN";
    return { id: r.id, kind: r.kind, created_at: r.created_at,
      text: `${who} ${what} on ${new Date(r.created_at).toISOString().slice(0, 10)}. If you didn't ask for this, tell your teacher.` };
  });
}

export async function markNoticesSeen(db, accountId, ids = null) {
  const r = await db.query(`update account_notice set seen_at = now() where account_id = $1 and seen_at is null and ($2::uuid[] is null or id = any($2::uuid[]))`,
    [accountId, ids]);
  return r.rowCount;
}
