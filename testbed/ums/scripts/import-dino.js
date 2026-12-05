// Imports a DINO-shaped database into UMS + Keycloak.
// Follows docs/design/04-migration-from-dino.md. Reads DINO read-only.
// Re-runnable: matches on DINO's user_id (= person.id) and group_id (= class.code),
// updates what changed and never resets a password or PIN it already set.
//
//   npm run import:dino                     import
//   npm run import:dino -- --dry-run        do it all in a transaction, roll back, touch nothing in Keycloak
//   npm run import:dino -- --leavers=import also bring in DINO's inactive accounts, as 'left'.
//        Default (--leavers=skip): inactive accounts are left out, except people
//        already in UMS, who are still marked 'left' when they leave DINO.
//   npm run import:dino -- --activate-guardians
//        testbed only: also make parent logins from father_email/mother_email
//        (password GUARDIAN_TEST_PASSWORD) and active guardianships, so parent
//        sign-in can be tried. Without it, parents become unsent invitations.
//
// Env: DINO_DATABASE_URL, UMS_DATABASE_URL, KC_* (see src/config.js),
//      IMPORT_SCHOOL_NAME, IMPORT_SCHOOL_CODE, IMPORT_SCHOOL_DOMAIN, IMPORT_COUNTRY,
//      IMPORT_PLATFORM_ADMIN_EMAILS (comma separated), GUARDIAN_TEST_PASSWORD,
//      IMPORT_OUT_DIR (where PIN cards go; default ./out)
//
// With NODE_ENV=production the testbed defaults are refused: DINO_DATABASE_URL,
// the IMPORT_SCHOOL_* values, IMPORT_PLATFORM_ADMIN_EMAILS and IMPORT_OUT_DIR
// must all be set, and IMPORT_OUT_DIR must already exist (a host folder mounted
// into the container, so PIN cards survive `docker compose run --rm`).
//
// Output names people only as user_id plus first name and family initial, and
// never prints emails, so it can be shared safely. PIN cards hold full names
// and PINs and only ever go to the file in IMPORT_OUT_DIR.
import pg from "pg";
import { mkdir, writeFile, rm, access, constants } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import { pool } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import * as realKeycloak from "../src/keycloak.js";
import { audit, newPin, newPupilCode, ensureMembership, ensureClassMember } from "../src/people.js";

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const ACTIVATE_GUARDIANS = args.has("--activate-guardians");
const LEAVERS = [...args].find((a) => a.startsWith("--leavers="))?.split("=")[1] ?? "skip";
if (!["import", "skip"].includes(LEAVERS)) {
  console.error("--leavers must be import or skip");
  process.exit(1);
}
const env = (k, d) => process.env[k] ?? d;
const PRODUCTION = env("NODE_ENV", "") === "production";
if (PRODUCTION) {
  const missing = ["DINO_DATABASE_URL", "IMPORT_SCHOOL_NAME", "IMPORT_SCHOOL_CODE", "IMPORT_SCHOOL_DOMAIN",
    "IMPORT_PLATFORM_ADMIN_EMAILS", "IMPORT_OUT_DIR"].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`NODE_ENV=production: set ${missing.join(", ")} (the testbed defaults are refused). See docs/runbooks/dino-migration.md.`);
    process.exit(1);
  }
}
const OUT_DIR = env("IMPORT_OUT_DIR", "out");
if (ACTIVATE_GUARDIANS && env("NODE_ENV", "") === "production") {
  console.error("--activate-guardians gives parents a known test password; it will not run when NODE_ENV=production.");
  process.exit(1);
}
const SCHOOL = {
  name: env("IMPORT_SCHOOL_NAME", "Westfield International School"),
  code: env("IMPORT_SCHOOL_CODE", "westfield"),
  domain: env("IMPORT_SCHOOL_DOMAIN", "westfield.test"),
  country: env("IMPORT_COUNTRY", "SA"),
};
for (const [k, v, ok, want] of [
  ["IMPORT_COUNTRY", SCHOOL.country, /^[A-Z]{2}$/, "two capital letters, e.g. SA"],
  ["IMPORT_SCHOOL_CODE", SCHOOL.code, /^[a-z0-9][a-z0-9-]{0,31}$/, "lower-case letters, digits and dashes"],
  ["IMPORT_SCHOOL_DOMAIN", SCHOOL.domain, /^[a-z0-9.-]+\.[a-z]{2,}$/i, "a domain like school.edu.sa"],
]) {
  if (!ok.test(v)) {
    console.error(`${k} is ${JSON.stringify(v)}; it must be ${want}. Check .env for stray spaces, quotes or comments.`);
    process.exit(1);
  }
}
const PLATFORM_ADMINS = env("IMPORT_PLATFORM_ADMIN_EMAILS", "leroy@westfield.test").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const GUARDIAN_PASSWORD = env("GUARDIAN_TEST_PASSWORD", "Parent-test-1");

// In a dry run nothing goes to Keycloak; fake ids stand in.
const keycloak = DRY ? {
  findUserByUsername: async () => null,
  findUserByEmail: async () => null,
  createUser: async () => crypto.randomUUID(),
  setPin: async () => {},
  setEnabled: async () => {},
} : realKeycloak;

const counts = {};
const bump = (k, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };
const warnings = [];
const warn = (m) => { warnings.push(m); console.warn(`  ! ${m}`); };
const pinCards = [];
const createdKeycloakUsers = []; // removed again if the import fails, so a re-run starts clean

// Safe to print or share: id, first name, family initial. Never emails.
const who = (p) => `${p.user_id} (${[p.first_name, p.last_name ? `${p.last_name[0]}.` : null].filter(Boolean).join(" ") || "no name"})`;

// DINO's rule (src/lib/roles.ts effectiveRoles).
function effectiveRoles(rows, isTeacher) {
  const roles = [...new Set(rows.map((r) => r.toLowerCase()))];
  if (isTeacher && !roles.includes("teacher")) roles.push("teacher");
  if (roles.length === 0) roles.push("pupil");
  return roles;
}

async function readDino() {
  const dino = new pg.Client({ connectionString: env("DINO_DATABASE_URL", "postgres://postgres:postgres@localhost:5432/dino") });
  await dino.connect();
  await dino.query("set default_transaction_read_only = on");
  await dino.query("begin read only");
  const cols = new Set((await dino.query(
    `select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'profiles'`)).rows.map((r) => r.column_name));
  const opt = (c, d) => (cols.has(c) ? c : `${d} as ${c}`);
  const data = {
    sharedHashes: new Set((await dino.query(
      `select password_hash from profiles where password_hash is not null group by password_hash having count(*) > 1`)).rows.map((r) => r.password_hash)),
    profiles: (await dino.query(
      `select user_id, first_name, last_name, is_teacher, email, password_hash,
              ${opt("father_email", "null")}, ${opt("mother_email", "null")},
              ${opt("must_change_password", "false")}, ${opt("active", "true")}
         from profiles order by user_id`)).rows,
    userRoles: (await dino.query(`select user_id, role_id from user_roles`)).rows,
    groups: (await dino.query(`select * from groups order by group_id`)).rows,
    membership: (await dino.query(`select group_id, user_id from group_membership`)).rows,
    timetable: (await dino.query(`select distinct teacher_id, group_id from timetable_slot_groups where group_id is not null`)).rows,
    signIns: (await dino.query(`select pupil_sign_in_history_id, pupil_id, signed_in_at from pupil_sign_in_history`)).rows,
  };
  await dino.query("rollback");
  await dino.end();
  return data;
}

async function ensureSchool(db) {
  const found = await db.query(`select * from school where short_code = $1`, [SCHOOL.code]);
  if (found.rowCount) return found.rows[0];
  const group = (await db.query(
    `insert into "group" (kind, name, country_code) values ('school', $1, $2) returning *`, [SCHOOL.name, SCHOOL.country])).rows[0];
  const school = (await db.query(
    `insert into school (group_id, name, short_code, email_domain, country_code, verification, verified_at)
     values ($1, $2, $3, $4, $5, 'verified', now()) returning *`,
    [group.id, SCHOOL.name, SCHOOL.code, SCHOOL.domain, SCHOOL.country])).rows[0];
  await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1,'email_password',true), ($1,'pupil_pin',true)`, [school.id]);
  // DINO's school has every feature today, so it gets the paid plan.
  await db.query(`insert into subscription (group_id, plan_code, status, billing_ref) values ($1, 'school', 'active', 'dino-import')`, [group.id]);
  // DINO's own school uses DINO (docs/design/10-school-agreements.md). The
  // school still needs a data agreement before pupils can sign in.
  await db.query(`insert into school_app (school_id, app_code) select $1, 'dino' where exists (select 1 from app where code = 'dino' and approved)
                  on conflict do nothing`, [school.id]);
  bump("schools_created");
  return school;
}

const short = who;

// Keycloak's person-name-prohibited-characters validator (realm user profile)
// refuses these in firstName/lastName. Keycloak's copy of a name is only for
// display; UMS keeps the name exactly as DINO has it.
const KC_NAME_BAD = /[<>&"$%!#?§;*~/\\|^=[\]{}()\x00-\x1F\x7F]/g;
function keycloakName(p, field) {
  const v = p[field];
  if (v == null) return undefined;
  const clean = v.replace(KC_NAME_BAD, " ").replace(/\s+/g, " ").trim();
  if (clean !== v.trim()) {
    bump("keycloak_names_cleaned");
    warn(`${p.user_id}: ${field === "first_name" ? "first" : "last"} name has characters Keycloak refuses; Keycloak gets a cleaned copy, UMS keeps it as it is`);
  }
  return clean || undefined;
}
const csv = (v) => (/[",\n]/.test(v ?? "") ? `"${String(v).replace(/"/g, '""')}"` : (v ?? ""));

function academicYear(code) {
  const m = /^(\d{2})-/.exec(code);
  return m ? 2000 + Number(m[1]) : null;
}

async function upsertClass(db, school, g) {
  const status = g.active === false ? "archived" : "active";
  const yearGroup = g.year_group ?? (Number(/^\d{2}-(\d{1,2})/.exec(g.group_id)?.[1]) || null);
  const r = await db.query(
    `insert into class (school_id, group_id, name, code, subject, year_group, academic_year, join_code, status)
     values ($1, $2, $3, $3, $4, $5, $6, $7, $8)
     on conflict (school_id, code) do update set subject = excluded.subject, year_group = excluded.year_group,
       join_code = excluded.join_code, status = excluded.status
     returning *, (xmax = 0) as inserted`,
    [school.id, school.group_id, g.group_id, g.subject, yearGroup, academicYear(g.group_id), g.join_code, status]);
  bump(r.rows[0].inserted ? "classes_created" : "classes_updated");
  return r.rows[0];
}

async function upsertPerson(db, school, p, roles, sharedHashes) {
  const isPupilOnly = roles.length === 1 && roles[0] === "pupil";
  const status = p.active === false ? "left" : "active";
  const existing = (await db.query(`select p.*, a.keycloak_sub, a.username from person p join account a on a.id = p.account_id where p.id = $1`, [p.user_id])).rows[0];

  if (existing) {
    await db.query(
      `update person set given_name = $2, family_name = $3, status = $4,
              left_at = case when $4 = 'left' then coalesce(left_at, now()) else null end
        where id = $1`, [p.user_id, p.first_name, p.last_name, status]);
    if (p.email) await db.query(`update account set email = $2 where id = $1 and email is distinct from $2`, [existing.account_id, p.email.toLowerCase()]);
    if (existing.status !== status) {
      await keycloak.setEnabled(existing.keycloak_sub, status === "active");
      bump(status === "left" ? "persons_marked_left" : "persons_reactivated");
    }
    bump("persons_updated");
    return { person: { ...existing, status }, pupilCode: null };
  }

  const email = p.email?.toLowerCase() ?? null;
  let account = email ? (await db.query(`select * from account where email = $1`, [email])).rows[0] : null;
  let pupilCode = null;
  if (!account) {
    let username = email;
    if (!email) {
      if (!isPupilOnly) warn(`${who(p)} is staff with no email; given a PIN login like a pupil`);
      pupilCode = await newPupilCode(db, school.id, p.first_name, p.last_name);
      username = `${school.short_code}.${pupilCode}`;
    }
    const existingKc = await keycloak.findUserByUsername(username);
    let kcId = existingKc?.id;
    if (!kcId) {
      // A bcrypt hash that several accounts share can only be a default or
      // bulk-reset password (each real hash has its own salt): make them change it.
      const sharedHash = !!email && sharedHashes.has(p.password_hash);
      if (sharedHash) bump("shared_password_hash_must_change");
      const kcUser = {
        username, email, firstName: keycloakName(p, "first_name"), lastName: keycloakName(p, "last_name"),
        enabled: status === "active",
        password: email ? { bcrypt: p.password_hash } : undefined,
        requiredActions: email && (p.must_change_password || sharedHash) ? ["UPDATE_PASSWORD"] : [],
      };
      try {
        kcId = await keycloak.createUser(kcUser);
      } catch (e) {
        // Belt and braces, in case this Keycloak refuses more than KC_NAME_BAD:
        // retry once with letters, marks, digits, spaces, apostrophes, dots and dashes only.
        if (!/person-name-invalid-character/.test(e.message)) throw e;
        const strict = (v) => v?.replace(/[^\p{L}\p{M}\p{N} .'\-]/gu, " ").replace(/\s+/g, " ").trim() || undefined;
        warn(`${p.user_id}: Keycloak refused this name; retried with a plainer copy (UMS keeps it as it is)`);
        bump("keycloak_names_cleaned_strict");
        kcId = await keycloak.createUser({ ...kcUser, firstName: strict(kcUser.firstName), lastName: strict(kcUser.lastName) });
      }
      createdKeycloakUsers.push(kcId);
      bump(email ? "keycloak_users_bcrypt" : "keycloak_users_pin");
      if (!email) {
        const pin = newPin();
        await keycloak.setPin(kcId, pin);
        pinCards.push({ user_id: p.user_id, name: `${p.first_name} ${p.last_name}`, school_code: school.short_code, pupil_id: pupilCode, pin });
      }
    } else {
      bump("keycloak_users_reused");
    }
    account = (await db.query(
      `insert into account (keycloak_sub, email, username, display_name, is_platform_admin) values ($1,$2,$3,$4,$5) returning *`,
      [kcId, email, email ? null : username, `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim(), !!email && PLATFORM_ADMINS.includes(email)])).rows[0];
    bump("accounts_created");
  }
  const person = (await db.query(
    `insert into person (id, account_id, group_id, given_name, family_name, status, left_at)
     values ($1,$2,$3,$4,$5,$6, case when $6 = 'left' then now() end) returning *`,
    [p.user_id, account.id, school.group_id, p.first_name, p.last_name, status])).rows[0];
  bump("persons_created");
  return { person, pupilCode };
}

async function syncMemberships(db, school, person, roles, pupilCode) {
  const want = new Set();
  if (roles.includes("teacher")) want.add("teacher");
  if (roles.includes("technician")) want.add("technician");
  if (roles.includes("admin")) want.add("school_admin");
  const staff = want.size > 0;
  if (roles.includes("pupil")) {
    if (staff) bump("staff_pupil_role_dropped"); // DINO's "preview as pupil" stays an app feature
    else want.add("pupil");
  }
  const live = person.status === "active";
  for (const role of want) {
    const m = await ensureMembership(db, { personId: person.id, schoolId: school.id, role, pupilCode: role === "pupil" ? pupilCode : null });
    const status = live ? "active" : "left";
    if (m.status !== status) await db.query(`update membership set status = $2, ended_at = case when $2 = 'left' then now() end where id = $1`, [m.id, status]);
  }
  // Roles DINO no longer has end here.
  const ended = await db.query(
    `update membership set status = 'left', ended_at = now()
      where person_id = $1 and school_id = $2 and status = 'active' and not (role = any($3)) returning id`, [person.id, school.id, [...want]]);
  bump("memberships_ended", ended.rowCount);

  if (roles.includes("admin")) {
    await db.query(`insert into group_role (person_id, role) values ($1, 'admin') on conflict do nothing`, [person.id]);
  } else {
    await db.query(`delete from group_role where person_id = $1 and role = 'admin'`, [person.id]);
  }
  return want;
}

async function main() {
  console.log(`DINO import${DRY ? " (dry run: rolled back, Keycloak untouched)" : ""}`);
  await migrate({ log: (m) => console.log(`  migrate: ${m}`) });
  const dino = await readDino();
  console.log(`  read DINO: ${dino.profiles.length} profiles, ${dino.groups.length} classes, ${dino.membership.length} class memberships`);
  if (LEAVERS === "skip") {
    const before = dino.profiles.length;
    // Someone already in UMS who has since left DINO is kept, so they become 'left'.
    const inactive = dino.profiles.filter((p) => p.active === false).map((p) => p.user_id);
    const known = new Set((await pool.query(`select id::text from person where id::text = any($1)`, [inactive])).rows.map((r) => r.id));
    dino.profiles = dino.profiles.filter((p) => p.active !== false || known.has(p.user_id));
    bump("leavers_skipped", before - dino.profiles.length);
  }
  if (!DRY) {
    // Fail now, before anything is written, if PIN cards would have nowhere to go.
    // In production the folder must already be there (a mounted host folder);
    // creating it here would put the cards inside a throwaway container.
    if (!PRODUCTION) await mkdir(OUT_DIR, { recursive: true });
    await access(OUT_DIR, constants.W_OK).catch(() => {
      throw new Error(`IMPORT_OUT_DIR ${OUT_DIR} is missing or not writable; mount a host folder there (see the runbook)`);
    });
  }
  const pinFile = `${OUT_DIR}/pupil-pin-cards-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  let pinFileWritten = false;

  const client = await pool.connect();
  try {
    await client.query("begin");
    const run = (await client.query(`insert into import_run (source, dry_run) values ('dino', $1) returning id`, [DRY])).rows[0];
    const school = await ensureSchool(client);

    const rolesBy = new Map();
    for (const r of dino.userRoles) rolesBy.set(r.user_id, [...(rolesBy.get(r.user_id) ?? []), r.role_id]);

    const people = new Map(); // user_id -> { person, want:Set }
    for (const p of dino.profiles) {
      const roles = effectiveRoles(rolesBy.get(p.user_id) ?? [], !!p.is_teacher);
      const { person, pupilCode } = await upsertPerson(client, school, p, roles, dino.sharedHashes);
      const want = await syncMemberships(client, school, person, roles, pupilCode);
      people.set(p.user_id, { person, want, profile: p });
    }

    // Classes and who is in them.
    const classes = new Map();
    for (const g of dino.groups) classes.set(g.group_id, await upsertClass(client, school, g));

    const wanted = new Map(); // class code -> Set("person|role")
    const add = (code, userId, role) => {
      if (!wanted.has(code)) wanted.set(code, new Set());
      wanted.get(code).add(`${userId}|${role}`);
    };
    for (const m of dino.membership) {
      const who = people.get(m.user_id);
      if (!who) {
        if (LEAVERS === "skip") bump("leaver_class_places_skipped");
        else warn(`group_membership ${m.group_id}/${m.user_id}: no such profile`);
        continue;
      }
      if (who.want.has("pupil")) add(m.group_id, m.user_id, "pupil");
      else if (who.want.has("teacher") || who.want.has("school_admin")) add(m.group_id, m.user_id, "teacher");
      else warn(`${short(who.profile)} is in class ${m.group_id} but is neither teacher nor pupil (roles: ${[...who.want].join(",")}); skipped`);
    }
    for (const t of dino.timetable) {
      const who = people.get(t.teacher_id);
      if (who?.want.has("teacher")) add(t.group_id, t.teacher_id, "teacher");
      else if (who) warn(`${short(who.profile)} is timetabled to ${t.group_id} but is not a teacher; skipped`);
    }
    for (const [code, set] of wanted) {
      const cls = classes.get(code);
      if (!cls) { warn(`membership for unknown class ${code}`); continue; }
      for (const key of set) {
        const [userId, role] = key.split("|");
        const live = people.get(userId).person.status === "active";
        if (live) {
          await ensureClassMember(client, { classId: cls.id, personId: userId, role });
          bump(`class_${role}s`);
        } else {
          await client.query(
            `insert into class_member (class_id, person_id, role, status, left_at) values ($1,$2,$3,'left',now())
             on conflict (class_id, person_id, role) do update set status = 'left', left_at = coalesce(class_member.left_at, now())`,
            [cls.id, userId, role]);
          bump("class_places_left");
        }
      }
    }
    // Anyone in an imported class whom DINO no longer lists there has left it.
    for (const [code, cls] of classes) {
      const set = wanted.get(code) ?? new Set();
      const rows = (await client.query(`select person_id, role from class_member where class_id = $1 and status = 'active'`, [cls.id])).rows;
      for (const r of rows) {
        if (!set.has(`${r.person_id}|${r.role}`)) {
          await client.query(`update class_member set status = 'left', left_at = now() where class_id = $1 and person_id = $2 and role = $3`, [cls.id, r.person_id, r.role]);
          bump("class_places_ended");
        }
      }
    }

    // Parents.
    for (const { person, profile, want } of people.values()) {
      if (!want.has("pupil") || person.status !== "active") continue;
      for (const [relationship, email] of [["father", profile.father_email], ["mother", profile.mother_email]]) {
        if (!email) continue;
        const e = email.trim().toLowerCase();
        const token = randomBytes(24).toString("base64url");
        const inv = await client.query(
          `insert into invitation (group_id, school_id, pupil_person_id, role, relationship, email, token_hash, source, expires_at)
           values ($1,$2,$3,'guardian',$4,$5,$6,'dino-import', now() + interval '7 days')
           on conflict (pupil_person_id, email) where role = 'guardian' and revoked_at is null do nothing returning id`,
          [school.group_id, school.id, person.id, relationship, e, createHash("sha256").update(token).digest("hex")]);
        bump(inv.rowCount ? "guardian_invitations_created" : "guardian_invitations_existing");

        if (ACTIVATE_GUARDIANS) {
          let account = (await client.query(`select * from account where email = $1`, [e])).rows[0];
          if (!account) {
            const existingKc = await keycloak.findUserByEmail(e);
            const kcId = existingKc?.id ?? await keycloak.createUser({ username: e, email: e, password: { value: GUARDIAN_PASSWORD } });
            account = (await client.query(`insert into account (keycloak_sub, email, display_name) values ($1,$2,$3) returning *`, [kcId, e, e])).rows[0];
            bump("guardian_accounts_created");
          }
          let gp = (await client.query(`select * from person where account_id = $1 and group_id = $2`, [account.id, school.group_id])).rows[0];
          if (!gp) {
            gp = (await client.query(`insert into person (account_id, group_id) values ($1,$2) returning *`, [account.id, school.group_id])).rows[0];
            bump("guardian_persons_created");
          }
          const gs = await client.query(
            `insert into guardianship (guardian_person_id, pupil_person_id, relationship, status, confirmed_at)
             values ($1,$2,$3,'active',now()) on conflict (guardian_person_id, pupil_person_id) do nothing returning id`,
            [gp.id, person.id, relationship]);
          if (gs.rowCount) bump("guardianships_activated");
          await client.query(
            `update invitation set accepted_at = coalesce(accepted_at, now()), accepted_person_id = $3
              where pupil_person_id = $1 and email = $2 and role = 'guardian'`, [person.id, e, gp.id]);
        }
      }
    }

    // Sign-in history becomes login events.
    for (const s of dino.signIns) {
      if (!people.has(s.pupil_id)) continue;
      const r = await client.query(
        `insert into activity_event (app_code, idempotency_key, group_id, school_id, person_id, event_type, occurred_at)
         values ('dino', $1, $2, $3, $4, 'login', $5) on conflict do nothing`,
        [`dino:signin:${s.pupil_sign_in_history_id}`, school.group_id, school.id, s.pupil_id, s.signed_in_at]);
      bump(r.rowCount ? "login_events_imported" : "login_events_existing");
    }

    await audit(client, { via: "dino-import", groupId: school.group_id, action: "import.dino", after: { counts, dry_run: DRY } });
    await client.query(`update import_run set finished_at = now(), counts = $2, warnings = $3 where id = $1`,
      [run.id, JSON.stringify(counts), JSON.stringify(warnings)]);
    // Cards go to disk before the commit: if they cannot be written, nothing is
    // saved and the new logins are removed, so no pupil is left without a PIN.
    if (pinCards.length && !DRY) {
      await writeFile(pinFile, ["user_id,name,school_code,pupil_id,pin", ...pinCards.map((c) => [c.user_id, csv(c.name), c.school_code, c.pupil_id, c.pin].join(","))].join("\n") + "\n", { mode: 0o600, flag: "wx" });
      pinFileWritten = true;
    }
    await client.query(DRY ? "rollback" : "commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    if (pinFileWritten) await rm(pinFile, { force: true });
    if (createdKeycloakUsers.length) {
      console.error(`  import failed; removing the ${createdKeycloakUsers.length} Keycloak user(s) this run created`);
      for (const id of createdKeycloakUsers) {
        await realKeycloak.deleteUser(id).catch((err) => console.error(`  ! could not remove Keycloak user ${id}: ${err.message}`));
      }
    }
    throw e;
  } finally {
    client.release();
  }

  console.log("  counts:");
  for (const [k, v] of Object.entries(counts).sort()) console.log(`    ${k.padEnd(32)} ${v}`);
  if (warnings.length) console.log(`  ${warnings.length} warning(s) above`);
  if (pinCards.length && !DRY) console.log(`  ${pinCards.length} pupil(s) with no email got a PIN login. Cards: ${pinFile}`);
  if (pinCards.length && DRY) console.log(`  ${pinCards.length} pupil(s) with no email would get a PIN login`);
  if (DRY) console.log("  dry run: nothing was saved");
}

main().then(() => pool.end()).catch((e) => { console.error(e); process.exit(1); });
