// Test schools (Leroy, Dec 11 2026; migration 022, scripts/test-school.js).
//
// mirrorTestSchool() makes, or brings back in step, a school such as
// "BISAK (Test)" that has the same shape as a real school (its "source"):
//   - the same classes (name, code, subject, year group, year, status),
//   - one made-up person for each active staff member and pupil, with the same
//     roles, in the same classes, so every class has the same size and mix,
//   - the same apps switched on, licensed classes, plans and pilot dates.
// No real person's data is copied: names come from a made-up list (and a name
// any real person in UMS has is skipped), logins are new usernames with no
// email, and there are no parents. Class names and codes are copied as they are.
//
// Safety: it writes only to a school marked is_test (or one it creates), never
// to a real school, and the source must be a real school.
//
// Re-runnable. A test person's id is derived from the source person's id
// (a v5-style UUID keyed on the test school), so the same pupil maps to the
// same test pupil every run without storing a link table. Logins made on an
// earlier run keep their passwords; new ones are returned in `logins` once.
import { schoolRoles, setSchoolRoles } from "./schoolroles.js";
import { createHash, randomInt } from "node:crypto";
import { audit } from "./people.js";
import { newJoinCode } from "./classes.js";

export const GIVEN = [
  "Aiden", "Amira", "Aria", "Bilal", "Bodhi", "Cara", "Dalia", "Dario", "Eitan", "Elif", "Emre", "Esme", "Farah", "Felix",
  "Ghada", "Hana", "Hugo", "Idris", "Ilya", "Imani", "Isla", "Jago", "Jana", "Kai", "Kenji", "Laila", "Leon", "Lina", "Luca",
  "Maali", "Malik", "Mira", "Nadia", "Nico", "Noor", "Omar", "Orla", "Priya", "Rami", "Rania", "Reza", "Rhea", "Sami", "Sana",
  "Selin", "Tariq", "Tess", "Uma", "Vera", "Wren", "Yara", "Yusuf", "Zain", "Zara", "Zeno", "Ines", "Owen", "Petra", "Quinn", "Ravi",
];
// Made-up family names, chosen to be unusual so they read as test data.
export const FAMILY = [
  "Ashgrove", "Bellwether", "Brackenridge", "Calloway", "Copperfield", "Dunmore", "Elderfield", "Fairweather", "Fenwick",
  "Galloway", "Glenhaven", "Hawthorne", "Hollowell", "Ironwood", "Juniper", "Kestrel", "Kingsmere", "Larkspur", "Lindqvist",
  "Marchbank", "Meadowcroft", "Nightingale", "Northcott", "Oakhurst", "Pemberton", "Quillfeather", "Ravenscroft", "Redfern",
  "Rookwood", "Saltmarsh", "Silverdale", "Stonebridge", "Thistlewood", "Thornbury", "Underhill", "Vantongeren", "Waverley",
  "Whitlock", "Wildermuth", "Winterbourne", "Yardley", "Zephyrine", "Amberley", "Birchall", "Cloudsley", "Drummond-Vale",
  "Emberton", "Foxley", "Greywater", "Harrowgate", "Ivybridge", "Jessamine", "Kettleby", "Lowestoft", "Moonfield", "Nettlebed",
  "Orchardson", "Pennywhistle", "Quarrington", "Rosemoor",
];

const fail = (message, code = "test_school") => Object.assign(new Error(message), { code });

/** UUID (v5 layout) from the test school's id and the source person's id. */
export function testPersonId(testSchoolId, sourcePersonId) {
  const h = createHash("sha1").update(`ums-test-school:${testSchoolId}:${sourcePersonId}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** A readable random password, e.g. "maple-river-4821". Never stored by UMS. */
const WORDS = ["amber", "brook", "cedar", "delta", "ember", "fable", "grove", "harbor", "indigo", "jasper", "kite", "lunar",
  "maple", "north", "olive", "pebble", "quartz", "river", "solar", "tulip", "umber", "violet", "willow", "zephyr"];
export const newTestPassword = () => `${WORDS[randomInt(WORDS.length)]}-${WORDS[randomInt(WORDS.length)]}-${randomInt(1000, 10000)}`;

/** A made-up name for this test person that no real person in UMS has. */
async function fakeName(db, testId, testGroupId) {
  const h = createHash("sha1").update(`name:${testId}`).digest();
  const g0 = h.readUInt16BE(0) % GIVEN.length, f0 = h.readUInt16BE(2) % FAMILY.length;
  for (let i = 0; i < 50; i++) {
    const given = GIVEN[(g0 + i) % GIVEN.length], family = FAMILY[(f0 + i * 7) % FAMILY.length];
    const real = await db.query(
      `select 1 from person p join school s on s.group_id = p.group_id and not s.is_test
        where lower(p.given_name) = lower($1) and lower(p.family_name) = lower($2) and p.group_id <> $3 limit 1`,
      [given, family, testGroupId]);
    if (!real.rowCount) return { given, family };
  }
  throw fail("could not find a made-up name that no real person has");
}

async function freeUsername(db, kc, schoolCode, given, family) {
  const initials = `${given[0]}${family[0]}`.toLowerCase();
  for (let i = 0; i < 200; i++) {
    const id = `${initials}${randomInt(10, i < 50 ? 100 : 1000)}`;
    const username = `${schoolCode}.${id}`;
    const taken = await db.query(`select 1 from account where lower(username::text) = $1 or lower(email::text) = $1`, [username]);
    if (!taken.rowCount && !(await kc.findUserByUsername(username))) return { id, username };
  }
  throw fail("could not find a free username");
}

/** Everything about the source school that the test school copies. No names, emails or logins. */
async function readSource(db, source) {
  const q = async (sql) => (await db.query(sql, [source.id])).rows;
  return {
    signIn: await q(`select method, enabled from school_sign_in_method where school_id = $1`),
    apps: await q(`select app_code, enabled from school_app where school_id = $1`),
    choices: await q(`select app_code from school_app_class_choice where school_id = $1`),
    licences: await q(`select c.code, l.app_code from class_app_licence l join class c on c.id = l.class_id where c.school_id = $1`),
    subs: (await db.query(`select plan_code, scope, is_trial, ends_at from subscription where group_id = $1 and status = 'active'`, [source.group_id])).rows,
    agreement: (await db.query(`select version, is_interim from school_agreement where group_id = $1 and ended_at is null
                                order by signed_at desc limit 1`, [source.group_id])).rows[0] ?? null,
    classes: await q(`select id, name, code, subject, year_group, academic_year, status, join_policy from class where school_id = $1 order by code, name`),
    // Active members of the school, with their roles. Only ids leave the database.
    members: await q(`select m.person_id, m.role, m.year_group from membership m join person p on p.id = m.person_id
                       where m.school_id = $1 and m.status = 'active' and p.status = 'active' order by m.person_id, m.role`),
    groupAdmins: (await db.query(`select gr.person_id from group_role gr join person p on p.id = gr.person_id
                                   where p.group_id = $1 and gr.role = 'admin'`, [source.group_id])).rows.map((r) => r.person_id),
    places: await q(`select cm.class_id, cm.person_id, cm.role from class_member cm join class c on c.id = cm.class_id
                      where c.school_id = $1 and cm.status = 'active'`),
  };
}

/**
 * Makes or re-syncs the test school. db must be a client inside a transaction;
 * kc is the Keycloak module (or a stand-in). Returns counts and the new logins
 * ({ role, name, username, school_id_login, password, classes }).
 * onKeycloakUser(id) is called for every Keycloak user made, so a caller can
 * remove them if the transaction fails.
 */
export async function mirrorTestSchool(db, { from, name, code, domain = null, kc, onKeycloakUser = () => {}, now = new Date() }) {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(code ?? "")) throw fail("the test school's code must be lower-case letters, digits and dashes");
  if (!name?.trim()) throw fail("the test school needs a name");
  const counts = {};
  const bump = (k, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };

  const source = (await db.query(`select * from school where (short_code = $1 or id::text = $1) and not is_personal`, [from])).rows[0];
  if (!source) throw fail(`no school ${from}`);
  if (source.is_test) throw fail(`${source.short_code} is itself a test school; copy from a real school`);
  if (source.short_code === code) throw fail("the test school's code must differ from the real school's");

  let test = (await db.query(`select * from school where short_code = $1`, [code])).rows[0];
  if (test && !test.is_test) throw fail(`school ${code} exists and is a real school (not is_test); refusing to touch it`);
  if (test && test.copied_from && test.copied_from !== source.id) throw fail(`${code} is a copy of another school; refusing to mix them`);
  if (!test) {
    const g = (await db.query(`insert into "group" (kind, name, country_code) values ('school', $1, $2) returning id`, [name, source.country_code])).rows[0];
    test = (await db.query(
      `insert into school (group_id, name, short_code, email_domain, country_code, city, week_days, verification, verified_at,
                           verification_note, join_policy, is_test, copied_from)
       values ($1,$2,$3,$4,$5,$6,$7,$8, case when $8 = 'verified' then now() end, 'Test school with made-up people', $9, true, $10) returning *`,
      [g.id, name, code, domain ?? `${code}.invalid`, source.country_code, source.city, source.week_days,
       source.verification, source.join_policy, source.id])).rows[0];
    bump("school_created");
  } else {
    test = (await db.query(
      `update school set name = $2, copied_from = $3, week_days = $4, verification = $5,
              verified_at = case when $5 = 'verified' then coalesce(verified_at, now()) end, join_policy = $6
        where id = $1 returning *`,
      [test.id, name, source.id, source.week_days, source.verification, source.join_policy])).rows[0];
    await db.query(`update "group" set name = $2 where id = $1`, [test.group_id, name]);
    bump("school_updated");
  }
  // Pilot settings follow the real school.
  await db.query(`update school set rollout = $2, pilot_until = $3 where id = $1`, [test.id, source.rollout, source.pilot_until]);
  // So do the roles it uses (Leroy, Dec 14 2026; src/schoolroles.js). Roles the
  // real school dropped end here too, as they would there.
  await setSchoolRoles(db, { schoolId: test.id, roles: await schoolRoles(db, source.id), actor: { via: "test-school" } });

  const src = await readSource(db, source);

  // Sign-in methods, apps, plans and the data agreement.
  for (const m of src.signIn) {
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,$2,$3)
                    on conflict (school_id, method) do update set enabled = excluded.enabled`, [test.id, m.method, m.enabled]);
  }
  await db.query(`delete from school_app where school_id = $1 and not (app_code = any($2))`, [test.id, src.apps.map((a) => a.app_code)]);
  for (const a of src.apps) {
    await db.query(`insert into school_app (school_id, app_code, enabled) values ($1,$2,$3)
                    on conflict (school_id, app_code) do update set enabled = excluded.enabled, changed_at = now()`, [test.id, a.app_code, a.enabled]);
  }
  bump("apps", src.apps.filter((a) => a.enabled).length);
  for (const s of src.subs) {
    const have = (await db.query(`select id, plan_code from subscription where group_id = $1 and scope = $2 and status = 'active'`, [test.group_id, s.scope])).rows[0];
    if (have?.plan_code === s.plan_code) continue;
    if (have) await db.query(`update subscription set status = 'cancelled', ends_at = now(), ended_reason = 'test school re-sync' where id = $1`, [have.id]);
    await db.query(`insert into subscription (group_id, plan_code, status, scope, source, is_trial, ends_at, billing_ref)
                    values ($1,$2,'active',$3,'admin',$4,$5,'test-school')`, [test.group_id, s.plan_code, s.scope, s.is_trial, s.ends_at]);
    bump("plans_set");
  }
  const hasAgreement = (await db.query(`select 1 from school_agreement where group_id = $1 and ended_at is null`, [test.group_id])).rowCount;
  if (src.agreement && !hasAgreement) {
    await db.query(`insert into school_agreement (group_id, version, is_interim, method, signer_name, signer_role, note)
                    values ($1,$2,$3,'recorded','Test school','Test','Test school with made-up people; mirrors the real school''s agreement')`,
      [test.group_id, src.agreement.version, src.agreement.is_interim]);
    bump("agreement_recorded");
  }

  // Classes, matched on code (or name when there is no code).
  const classMap = new Map(); // source class id -> test class
  for (const c of src.classes) {
    const found = (await db.query(
      `select * from class where school_id = $1 and (code = $2 or ($2 is null and code is null and name = $3))`, [test.id, c.code, c.name])).rows[0];
    let t;
    if (found) {
      t = (await db.query(`update class set name = $2, subject = $3, year_group = $4, academic_year = $5, status = $6, join_policy = $7
                            where id = $1 returning *`, [found.id, c.name, c.subject, c.year_group, c.academic_year, c.status, c.join_policy])).rows[0];
      bump("classes_updated");
    } else {
      for (let i = 0; !t; i++) {
        await db.query("savepoint test_class");
        try {
          t = (await db.query(
            `insert into class (school_id, group_id, name, code, subject, year_group, academic_year, status, join_policy, join_code)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
            [test.id, test.group_id, c.name, c.code, c.subject, c.year_group, c.academic_year, c.status, c.join_policy, newJoinCode()])).rows[0];
        } catch (e) {
          await db.query("rollback to savepoint test_class");
          if (!(e.code === "23505" && /join_code/.test(e.constraint ?? e.detail ?? "") && i < 5)) throw e;
        }
      }
      bump("classes_created");
    }
    classMap.set(c.id, t);
  }
  // Classes the real school no longer has are archived.
  const keep = [...classMap.values()].map((c) => c.id);
  bump("classes_archived", (await db.query(`update class set status = 'archived' where school_id = $1 and status = 'active' and not (id = any($2))`, [test.id, keep])).rowCount);

  // Apps' licensed classes.
  await db.query(`delete from class_app_licence l using class c where c.id = l.class_id and c.school_id = $1`, [test.id]);
  await db.query(`delete from school_app_class_choice where school_id = $1`, [test.id]);
  for (const ch of src.choices) await db.query(`insert into school_app_class_choice (school_id, app_code) values ($1,$2)`, [test.id, ch.app_code]);
  const byCode = new Map([...classMap.values()].map((c) => [c.code, c]));
  for (const l of src.licences) {
    const t = byCode.get(l.code);
    if (t) await db.query(`insert into class_app_licence (class_id, app_code) values ($1,$2) on conflict do nothing`, [t.id, l.app_code]);
  }
  bump("licensed_classes", src.licences.length);

  // People: one made-up person for each active member of the real school.
  const rolesBy = new Map();
  for (const m of src.members) rolesBy.set(m.person_id, [...(rolesBy.get(m.person_id) ?? []), m]);
  const personMap = new Map(); // source person id -> test person id
  const logins = [];
  const newLogins = new Map(); // test person id -> login row
  for (const [sourceId, roles] of rolesBy) {
    const id = testPersonId(test.id, sourceId);
    personMap.set(sourceId, id);
    const isPupil = roles.some((r) => r.role === "pupil");
    let person = (await db.query(`select p.*, a.keycloak_sub from person p join account a on a.id = p.account_id where p.id = $1`, [id])).rows[0];
    if (person && person.group_id !== test.group_id) throw fail(`person ${id} is not in the test school`);
    let pupilCode = null;
    if (!person) {
      const { given, family } = await fakeName(db, id, test.group_id);
      const { id: loginId, username } = await freeUsername(db, kc, test.short_code, given, family);
      const password = newTestPassword();
      const kcId = await kc.createUser({ username, firstName: given, lastName: family, password: { value: password } });
      onKeycloakUser(kcId);
      const account = (await db.query(
        `insert into account (keycloak_sub, username, display_name, country_code) values ($1,$2,$3,$4) returning id`,
        [kcId, username, `${given} ${family}`, test.country_code])).rows[0];
      person = (await db.query(`insert into person (id, account_id, group_id, given_name, family_name, external_ref)
                                values ($1,$2,$3,$4,$5,'test-school') returning *`, [id, account.id, test.group_id, given, family])).rows[0];
      if (isPupil) pupilCode = loginId;
      const row = { role: roles.map((r) => r.role).sort().join("+"), name: `${given} ${family}`, username,
        school_id_login: isPupil ? `${test.short_code} / ${loginId}` : "", password, classes: [] };
      logins.push(row);
      newLogins.set(id, row);
      bump("people_created");
    } else if (person.status !== "active") {
      await db.query(`update person set status = 'active', left_at = null where id = $1`, [id]);
      await kc.setEnabled(person.keycloak_sub, true);
      bump("people_back");
    }
    for (const r of roles) {
      const live = (await db.query(`select id from membership where person_id = $1 and school_id = $2 and role = $3
                                     and status in ('pending','invited','active','suspended')`, [id, test.id, r.role])).rows[0];
      if (live) {
        await db.query(`update membership set status = 'active', year_group = $2 where id = $1`, [live.id, r.year_group]);
      } else {
        await db.query(`insert into membership (person_id, school_id, role, status, year_group, pupil_code, started_at, decided_at)
                        values ($1,$2,$3,'active',$4,$5,now(),now())`, [id, test.id, r.role, r.year_group, r.role === "pupil" ? pupilCode : null]);
        bump(`memberships_${r.role}`);
      }
    }
    bump("memberships_ended", (await db.query(
      `update membership set status = 'left', ended_at = now() where person_id = $1 and school_id = $2 and status = 'active' and not (role = any($3))`,
      [id, test.id, roles.map((r) => r.role)])).rowCount);
  }
  // Test people whose real counterpart has left the real school leave too.
  const gone = (await db.query(
    `update person set status = 'left', left_at = now() where group_id = $1 and status = 'active' and not (id = any($2))
     returning id, account_id, (select keycloak_sub from account where id = person.account_id) as keycloak_sub`, [test.group_id, [...personMap.values()]])).rows;
  for (const g of gone) {
    await db.query(`update membership set status = 'left', ended_at = now() where person_id = $1 and school_id = $2 and status = 'active'`, [g.id, test.id]);
    // Switch the login off only when nothing else uses it (e.g. not a real member of staff added by a reset).
    const shared = (await db.query(`select 1 from account a where a.id = $1 and (a.is_platform_admin
                                      or exists (select 1 from person o where o.account_id = a.id and o.group_id <> $2))`, [g.account_id, test.group_id])).rowCount;
    if (!shared) await kc.setEnabled(g.keycloak_sub, false);
  }
  bump("people_left", gone.length);

  // Group admins.
  const admins = src.groupAdmins.map((p) => personMap.get(p)).filter(Boolean);
  await db.query(`delete from group_role where role = 'admin' and person_id in (select id from person where group_id = $1) and not (person_id = any($2))`, [test.group_id, admins]);
  for (const p of admins) await db.query(`insert into group_role (person_id, role) values ($1,'admin') on conflict do nothing`, [p]);

  // Class places: the same people (made-up copies) in the same classes.
  const want = new Set();
  for (const pl of src.places) {
    const cls = classMap.get(pl.class_id), pid = personMap.get(pl.person_id);
    if (!cls || !pid) { bump("places_skipped_inactive"); continue; }
    want.add(`${cls.id}|${pid}|${pl.role}`);
    await db.query(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')
                    on conflict (class_id, person_id, role) do update set status = 'active', left_at = null`, [cls.id, pid, pl.role]);
    bump(`places_${pl.role}`);
    newLogins.get(pid)?.classes.push(cls.code ?? cls.name);
  }
  const have = (await db.query(`select cm.class_id, cm.person_id, cm.role from class_member cm join class c on c.id = cm.class_id
                                 where c.school_id = $1 and cm.status = 'active'`, [test.id])).rows;
  for (const h of have) {
    if (want.has(`${h.class_id}|${h.person_id}|${h.role}`)) continue;
    await db.query(`update class_member set status = 'left', left_at = now() where class_id = $1 and person_id = $2 and role = $3`, [h.class_id, h.person_id, h.role]);
    bump("places_ended");
  }

  await audit(db, { via: "test-school", groupId: test.group_id, action: "test_school.mirror", targetType: "school", targetId: test.id,
    after: { from: source.id, counts } });
  return { school: test, source: { id: source.id, short_code: source.short_code }, counts, logins };
}

/** How the test school compares with its source: per-class sizes and role counts. Empty `differences` = same shape. */
export async function compareTestSchool(db, code) {
  const test = (await db.query(`select * from school where short_code = $1 and is_test`, [code])).rows[0];
  if (!test?.copied_from) throw fail(`no test school ${code}`);
  const shape = async (schoolId) => ({
    classes: Object.fromEntries((await db.query(
      `select coalesce(c.code, c.name) as k, c.status,
              count(*) filter (where cm.role = 'pupil' and cm.status = 'active')::int as pupils,
              count(*) filter (where cm.role = 'teacher' and cm.status = 'active')::int as teachers
         from class c left join class_member cm on cm.class_id = c.id where c.school_id = $1 group by c.id`, [schoolId])).rows
      .map((r) => [r.k, `${r.status} ${r.pupils} pupils ${r.teachers} teachers`])),
    roles: Object.fromEntries((await db.query(
      `select m.role, count(*)::int n from membership m join person p on p.id = m.person_id
        where m.school_id = $1 and m.status = 'active' and p.status = 'active' group by m.role`, [schoolId])).rows.map((r) => [r.role, r.n])),
    apps: (await db.query(`select app_code from school_app where school_id = $1 and enabled order by 1`, [schoolId])).rows.map((r) => r.app_code).join(","),
    licences: (await db.query(`select coalesce(c.code, c.name) || ':' || l.app_code k from class_app_licence l join class c on c.id = l.class_id
                               where c.school_id = $1 order by 1`, [schoolId])).rows.map((r) => r.k).join(","),
  });
  const a = await shape(test.copied_from), b = await shape(test.id);
  const differences = [];
  for (const k of new Set([...Object.keys(a.classes), ...Object.keys(b.classes)])) {
    // A class the real school no longer has is archived in the test school and empty.
    if (a.classes[k] !== b.classes[k] && !(a.classes[k] == null && /^archived 0 pupils 0 teachers$/.test(b.classes[k]))) {
      differences.push(`class ${k}: real ${a.classes[k] ?? "missing"}, test ${b.classes[k] ?? "missing"}`);
    }
  }
  for (const r of new Set([...Object.keys(a.roles), ...Object.keys(b.roles)])) {
    if ((a.roles[r] ?? 0) !== (b.roles[r] ?? 0)) differences.push(`${r}s: real ${a.roles[r] ?? 0}, test ${b.roles[r] ?? 0}`);
  }
  if (a.apps !== b.apps) differences.push(`apps: real ${a.apps || "none"}, test ${b.apps || "none"}`);
  if (a.licences !== b.licences) differences.push("licensed classes differ");
  return { school: { id: test.id, name: test.name, short_code: test.short_code }, classes: Object.keys(b.classes).length, roles: b.roles, differences };
}

/**
 * Empties a test school and fills it with a few named logins (Leroy, Dec 11 2026):
 * every class and every person in it goes, then the people given here are added
 * with their roles and put in one new class. The school itself, its apps, plan,
 * agreement and pilot dates stay.
 *
 *   people: [{ email, role: 'school_admin'|'teacher'|'technician'|'librarian'|'pupil' }]
 *   className: the one class to make (name and code); teachers and pupils go in it.
 *
 * Only a school marked is_test is touched. A login (account + Keycloak user) is
 * deleted only when the account has no person outside the test school and is not
 * a platform admin, so a real person's own login (e.g. a member of staff who is
 * also in the real school) is never lost. For an email that already has a UMS
 * account or a Keycloak user, that login is used as it is (no new password);
 * otherwise a new Keycloak user is made with that email and a random password,
 * returned once in `logins`.
 *
 * db must be a client inside a transaction. Returns the Keycloak ids to delete
 * (`deleteLogins`): delete them after the transaction commits.
 */
export async function resetTestSchool(db, { code, people, className, kc, onKeycloakUser = () => {} }) {
  const test = (await db.query(`select * from school where short_code = $1`, [code])).rows[0];
  if (!test) throw fail(`no school ${code}`);
  if (!test.is_test) throw fail(`school ${code} is a real school (not is_test); refusing to touch it`);
  const roles = ["school_admin", "teacher", "technician", "librarian", "pupil"];
  for (const p of people) {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email ?? "")) throw fail(`not an email address: ${p.email}`);
    if (!roles.includes(p.role)) throw fail(`unknown role ${p.role}`);
  }
  if (new Set(people.map((p) => p.email.toLowerCase())).size !== people.length) throw fail("each email may be given once");
  if (!className?.trim()) throw fail("the class needs a name");
  const counts = {};
  const q = (sql, params) => db.query(sql, params);

  // 1. Everything in the school's group except the school itself, its apps, plans and agreement.
  const G = test.group_id;
  const P = (await q(`select id from person where group_id = $1`, [G])).rows.map((r) => r.id);
  const A = (await q(
    `select a.id, a.keycloak_sub from account a
      where a.id in (select account_id from person where id = any($1::uuid[]))
        and not a.is_platform_admin
        and not exists (select 1 from person o where o.account_id = a.id and o.group_id <> $2)`, [P, G])).rows;
  counts.classes_deleted = (await q(`select count(*)::int n from class where school_id = $1 or group_id = $2`, [test.id, G])).rows[0].n;
  counts.people_deleted = P.length;
  counts.logins_deleted = A.length;

  const pq = (sql) => q(sql, [P]);
  await pq(`update membership set decided_by = null where decided_by = any($1::uuid[])`);
  await pq(`update class_member set added_by = null where added_by = any($1::uuid[])`);
  await pq(`update guardianship set confirmed_by = null where confirmed_by = any($1::uuid[])`);
  await pq(`update class set created_by = null where created_by = any($1::uuid[])`);
  await pq(`update invitation set invited_by = null where invited_by = any($1::uuid[])`);
  await pq(`update invitation set accepted_person_id = null where accepted_person_id = any($1::uuid[])`);
  await pq(`update person set previous_person_id = null where previous_person_id = any($1::uuid[])`);
  await pq(`update school_agreement set signer_person_id = null where signer_person_id = any($1::uuid[])`);
  await pq(`update account_notice set actor_person_id = null where actor_person_id = any($1::uuid[])`);
  await pq(`delete from account_notice where person_id = any($1::uuid[])`);
  await pq(`delete from guardianship where guardian_person_id = any($1::uuid[]) or pupil_person_id = any($1::uuid[])`);
  await q(`delete from class_member where class_id in (select id from class where group_id = $1)`, [G]);
  await pq(`delete from class_member where person_id = any($1::uuid[])`);
  await q(`delete from signup_session where invitation_id in (select id from invitation where group_id = $1 or pupil_person_id = any($2::uuid[]))`, [G, P]);
  await q(`delete from invitation where group_id = $1 or pupil_person_id = any($2::uuid[])`, [G, P]);
  await q(`delete from class where group_id = $1`, [G]);              // class_app_licence goes with it (cascade)
  await q(`delete from membership where school_id = $1`, [test.id]);
  await pq(`delete from membership where person_id = any($1::uuid[])`);
  await pq(`delete from group_role where person_id = any($1::uuid[])`);
  await q(`delete from activity_event where group_id = $1`, [G]);
  await pq(`delete from activity_event where person_id = any($1::uuid[])`);
  await q(`delete from data_export where group_id = $1`, [G]);
  await pq(`delete from data_export where person_id = any($1::uuid[])`);
  await pq(`delete from person where id = any($1::uuid[])`);

  const AI = A.map((a) => a.id);
  const aq = (sql) => q(sql, [AI]);
  await aq(`delete from licence_pause where account_id = any($1::uuid[])`);
  await aq(`update "group" set created_by_account = null where created_by_account = any($1::uuid[])`);
  await aq(`update school set verified_by = null where verified_by = any($1::uuid[])`);
  await aq(`update subscription set created_by = null where created_by = any($1::uuid[])`);
  await aq(`update country_consent_rule set updated_by = null where updated_by = any($1::uuid[])`);
  await aq(`update consent_record set guardian_account_id = null where guardian_account_id = any($1::uuid[])`);
  await aq(`delete from consent_record where subject_account_id = any($1::uuid[])`);
  await aq(`delete from app_access where account_id = any($1::uuid[])`);
  for (const col of ["signer_account_id", "ended_by", "recorded_by"]) await aq(`update school_agreement set ${col} = null where ${col} = any($1::uuid[])`);
  await aq(`update school_app set changed_by_account = null where changed_by_account = any($1::uuid[])`);
  await aq(`update school_email_check set created_by = null where created_by = any($1::uuid[])`);
  await aq(`update school set archived_by = null where archived_by = any($1::uuid[])`);
  await aq(`delete from web_session where account_id = any($1::uuid[])`);
  await aq(`delete from account_notice where account_id = any($1::uuid[])`);
  await aq(`delete from data_export where account_id = any($1::uuid[])`);
  await aq(`delete from legal_acceptance where account_id = any($1::uuid[])`);
  await aq(`delete from account where id = any($1::uuid[])`);
  // Keycloak users are deleted after the transaction commits, so one of them can still be
  // found by email below: a login being re-added (e.g. made in /admin before the reset) is kept.
  const deleteLogins = new Set(A.map((a) => a.keycloak_sub).filter(Boolean));

  // 2. The one class, covered by every app that chooses its classes.
  let cls;
  for (let i = 0; !cls; i++) {
    await q("savepoint test_class");
    try {
      cls = (await q(`insert into class (school_id, group_id, name, code, academic_year, status, join_policy, join_code)
                      values ($1,$2,$3,$3,$4,'active',$5,$6) returning *`,
        [test.id, G, className.trim(), new Date().getFullYear(), test.join_policy ?? "approval", newJoinCode()])).rows[0];
    } catch (e) {
      await q("rollback to savepoint test_class");
      if (!(e.code === "23505" && /join_code/.test(e.constraint ?? e.detail ?? "") && i < 5)) throw e;
    }
  }
  const choices = (await q(`select app_code from school_app_class_choice where school_id = $1`, [test.id])).rows.map((r) => r.app_code);
  for (const app of choices) await q(`insert into class_app_licence (class_id, app_code) values ($1,$2) on conflict do nothing`, [cls.id, app]);
  counts.class_licensed_apps = choices.length;

  // 3. The people.
  const logins = [];
  const added = [];
  for (const p of people) {
    const email = p.email.trim().toLowerCase();
    let account = (await q(`select * from account where lower(email::text) = $1 or lower(username::text) = $1`, [email])).rows[0];
    let given, family, password = null;
    const other = account && (await q(`select given_name, family_name from person where account_id = $1 and given_name is not null
                                        order by created_at limit 1`, [account.id])).rows[0];
    if (other) ({ given_name: given, family_name: family } = other);
    else ({ given, family } = await fakeName(db, `${test.id}:${email}`, G));
    if (!account) {
      const existing = await kc.findUserByEmail(email);
      let sub = existing?.id;
      if (sub && deleteLogins.has(sub)) {
        // Its old UMS account went in step 1: keep the Keycloak user and give it a new password.
        deleteLogins.delete(sub);
        password = newTestPassword();
        await kc.setPassword(sub, password);
      }
      if (!sub) {
        password = newTestPassword();
        sub = await kc.createUser({ username: email, email, firstName: given, lastName: family, password: { value: password } });
        onKeycloakUser(sub);
      }
      account = (await q(`insert into account (keycloak_sub, email, display_name, country_code) values ($1,$2,$3,$4) returning *`,
        [sub, email, `${given} ${family}`, test.country_code])).rows[0];
    }
    const person = (await q(`insert into person (account_id, group_id, given_name, family_name, external_ref)
                             values ($1,$2,$3,$4,'test-school') returning id`, [account.id, G, given, family])).rows[0];
    await q(`insert into membership (person_id, school_id, role, status, pupil_code, started_at, decided_at)
             values ($1,$2,$3,'active',$4,now(),now())`,
      [person.id, test.id, p.role, p.role === "pupil" ? email.split("@")[0] : null]);
    if (p.role === "school_admin") await q(`insert into group_role (person_id, role) values ($1,'admin') on conflict do nothing`, [person.id]);
    if (p.role === "teacher" || p.role === "pupil") {
      await q(`insert into class_member (class_id, person_id, role, status) values ($1,$2,$3,'active')`, [cls.id, person.id, p.role]);
    }
    added.push({ person_id: person.id, role: p.role, login: password ? "new" : "existing" });
    logins.push({ role: p.role, name: `${given} ${family}`, email, password: password ?? "(existing login, unchanged)",
      classes: p.role === "teacher" || p.role === "pupil" ? [cls.code] : [] });
  }
  counts.people_added = added.length;

  await audit(db, { via: "test-school", groupId: G, action: "test_school.reset", targetType: "school", targetId: test.id,
    after: { counts, class_id: cls.id, added } });
  return { school: test, class: cls, counts, added, logins, deleteLogins: [...deleteLogins] };
}

