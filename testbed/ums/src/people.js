// Writes shared by the API, the DINO import and the extra seed.
import { randomInt } from "node:crypto";
import * as keycloak from "./keycloak.js";
import { flagFor } from "./alerts.js";

export function newPin() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** e.g. Yousef Amin -> "ya" + 2 digits; unique within the school. */
export async function newPupilCode(db, schoolId, given, family) {
  const initials = `${(given || "p")[0]}${(family || "x")[0]}`.toLowerCase().replace(/[^a-z]/g, "p");
  for (let i = 0; i < 50; i++) {
    const code = `${initials}${randomInt(10, 100)}`;
    const taken = await db.query(`select 1 from membership where school_id = $1 and pupil_code = $2`, [schoolId, code]);
    if (!taken.rowCount) return code;
  }
  throw new Error("could not find a free pupil code");
}

/**
 * Writes one audit row. Warning signs are flagged as the row is written
 * (src/alerts.js flagFor); a high flag is sent as an alert within a minute,
 * unless `alerted` says the caller has already sent one (canaries).
 * Returns the flag ({ flag, reason }) or null.
 */
export async function audit(db, entry) {
  const f = await flagFor(db, { ...entry, outcome: entry.outcome ?? "ok" });
  await db.query(
    `insert into audit_log (actor_account_id, actor_person_id, capacity, via_app, group_id, action, target_type, target_id, before, after, outcome, ip, flag, flag_reason, alerted_at, occurred_at, source_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, case when $15 and $13::text is not null then now() end, coalesce($16::timestamptz, now()), $17)`,
    [entry.actorAccount ?? null, entry.actorPerson ?? null, entry.capacity ?? null, entry.via ?? null, entry.groupId ?? null,
     entry.action, entry.targetType ?? null, entry.targetId ?? null,
     entry.before ? JSON.stringify(entry.before) : null, entry.after ? JSON.stringify(entry.after) : null, entry.outcome ?? "ok",
     entry.ip ?? null, f?.flag ?? null, f?.reason ?? null, Boolean(entry.alerted), entry.occurredAt ?? null, entry.sourceId ?? null]);
  return f;
}

/** Finds or creates the account for an email login (and its Keycloak user). */
export async function ensureEmailAccount(db, { email, firstName, lastName, password }) {
  const existing = await db.query(`select * from account where email = $1`, [email]);
  if (existing.rowCount) return { account: existing.rows[0], created: false };
  let kcUser = await keycloak.findUserByEmail(email);
  const kcId = kcUser?.id ?? await keycloak.createUser({ username: email, email, firstName, lastName, password });
  const account = (await db.query(
    `insert into account (keycloak_sub, email, display_name) values ($1, $2, $3) returning *`,
    [kcId, email, [firstName, lastName].filter(Boolean).join(" ")])).rows[0];
  return { account, created: !kcUser };
}

/** Finds or creates a person for an account in a group. */
export async function ensurePerson(db, { id, accountId, groupId, given, family }) {
  const found = await db.query(`select * from person where account_id = $1 and group_id = $2`, [accountId, groupId]);
  if (found.rowCount) return found.rows[0];
  return (await db.query(
    `insert into person (id, account_id, group_id, given_name, family_name) values (coalesce($1, gen_random_uuid()), $2, $3, $4, $5) returning *`,
    [id ?? null, accountId, groupId, given, family])).rows[0];
}

export async function ensureMembership(db, { personId, schoolId, role, pupilCode = null }) {
  const found = await db.query(
    `select * from membership where person_id = $1 and school_id = $2 and role = $3 and status in ('pending','invited','active','suspended')`,
    [personId, schoolId, role]);
  if (found.rowCount) return found.rows[0];
  return (await db.query(
    `insert into membership (person_id, school_id, role, status, pupil_code, started_at) values ($1,$2,$3,'active',$4, now()) returning *`,
    [personId, schoolId, role, pupilCode])).rows[0];
}

export async function ensureClassMember(db, { classId, personId, role, addedBy = null }) {
  await db.query(
    `insert into class_member (class_id, person_id, role, status, added_by) values ($1,$2,$3,'active',$4)
     on conflict (class_id, person_id, role) do update set status = 'active', left_at = null`,
    [classId, personId, role, addedBy]);
}

/**
 * Creates a pupil with a PIN login: Keycloak user <school>.<pupil code> with a
 * PIN credential, then account, person, pupil membership and class place.
 * Returns the code and PIN; the PIN is not stored anywhere readable.
 */
export async function createPinPupil(db, { school, classId, given, family, pupilCode, personId, addedBy }) {
  const code = (pupilCode || await newPupilCode(db, school.id, given, family)).toLowerCase();
  if (!/^[a-z0-9-]{2,20}$/.test(code)) throw Object.assign(new Error("pupil_id must be 2-20 letters, digits or -"), { status: 400, code: "pupil_id_format" });
  const username = `${school.short_code}.${code}`;
  if (await keycloak.findUserByUsername(username)) throw Object.assign(new Error(`${username} already exists`), { status: 409, code: "pupil_id_taken" });

  const pin = newPin();
  const kcId = await keycloak.createUser({ username, firstName: given ?? undefined, lastName: family ?? undefined });
  try {
    await keycloak.setPin(kcId, pin);
    const account = (await db.query(
      `insert into account (keycloak_sub, username, display_name, country_code) values ($1, $2, $3, $4) returning *`,
      [kcId, username, [given, family].filter(Boolean).join(" ") || null, school.country_code ?? null])).rows[0];
    const person = await ensurePerson(db, { id: personId, accountId: account.id, groupId: school.group_id, given: given ?? null, family: family ?? null });
    await ensureMembership(db, { personId: person.id, schoolId: school.id, role: "pupil", pupilCode: code });
    if (classId) await ensureClassMember(db, { classId, personId: person.id, role: "pupil", addedBy });
    return { person_id: person.id, school_code: school.short_code, pupil_id: code, username, pin };
  } catch (e) {
    await keycloak.deleteUser(kcId).catch(() => {});
    throw e;
  }
}

/** New PIN for an existing PIN pupil. */
export async function resetPin(db, personId, kc = keycloak) {
  const row = (await db.query(
    `select a.keycloak_sub, a.username from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  if (!row?.username) throw Object.assign(new Error("this pupil signs in with email, not a PIN"), { status: 409, code: "not_pin_pupil" });
  const pin = newPin();
  await kc.setPin(row.keycloak_sub, pin);
  return { username: row.username, pin };
}

/**
 * Changes a person's name. The login's own name (Keycloak, display name)
 * follows when this is its only person.
 */
export async function renamePerson(db, { personId, given, family, kc = keycloak }) {
  const p = (await db.query(
    `update person p set given_name = $2, family_name = $3 from account a where p.id = $1 and a.id = p.account_id
     returning p.account_id, a.keycloak_sub, short_name(p.given_name, p.family_name) as name,
               (select count(*) from person o where o.account_id = p.account_id)::int as people`, [personId, given, family])).rows[0];
  if (p.people === 1) {
    await db.query(`update account set display_name = $2 where id = $1`, [p.account_id, [given, family].filter(Boolean).join(" ") || null]);
    if (p.keycloak_sub) await kc.setNames(p.keycloak_sub, { firstName: given ?? "", lastName: family ?? "" });
  }
  return { person_id: personId, name: p.name };
}
