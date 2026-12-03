// Shadow check (migration phase 2): compares DINO's people and class rosters
// with UMS and lists every difference. Exit code 1 if any.
//   npm run compare:dino
//   npm run compare:dino -- --leavers=import   when the import brought DINO's inactive accounts in
//   (default --leavers=skip: inactive accounts not in UMS are expected to be missing)
// Output names people only as user_id plus first name and family initial, and
// never prints emails, so it can be shared safely.
import pg from "pg";
import { pool } from "../src/db.js";

if (process.env.NODE_ENV === "production" && (!process.env.IMPORT_SCHOOL_CODE || !process.env.DINO_DATABASE_URL)) {
  console.error("NODE_ENV=production: set IMPORT_SCHOOL_CODE and DINO_DATABASE_URL (the testbed defaults are refused).");
  process.exit(1);
}
const SKIP_LEAVERS = !process.argv.includes("--leavers=import");
const SCHOOL_CODE = process.env.IMPORT_SCHOOL_CODE ?? "westfield";
const short = (p) => `${p.user_id} (${[p.first_name, p.last_name ? `${p.last_name[0]}.` : null].filter(Boolean).join(" ") || "no name"})`;
const dino = new pg.Client({ connectionString: process.env.DINO_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/dino" });
await dino.connect();
await dino.query("begin read only");

const diffs = [];
const diff = (m) => diffs.push(m);

const school = (await pool.query(`select * from school where short_code = $1`, [SCHOOL_CODE])).rows[0];
if (!school) { console.error(`No school ${SCHOOL_CODE} in UMS. Run the import first.`); process.exit(1); }

// People: every DINO profile is a person with the same id, names and status.
// Roles are gathered in a subquery: the snapshot has no primary keys
// (dino-snapshot.sh loads tables and rows only), so "group by p.user_id" with p.* fails there.
let profiles = (await dino.query(`select p.*, coalesce((select array_agg(lower(r.role_id)) from user_roles r where r.user_id = p.user_id), '{}') as roles
  from profiles p`)).rows;
if (SKIP_LEAVERS) {
  const inUms = new Set((await pool.query(`select id::text from person where id::text = any($1)`,
    [profiles.filter((p) => p.active === false).map((p) => p.user_id)])).rows.map((r) => r.id));
  profiles = profiles.filter((p) => p.active !== false || inUms.has(p.user_id));
}
const persons = new Map((await pool.query(
  `select p.*, a.email from person p join account a on a.id = p.account_id where p.group_id = $1`, [school.group_id])).rows.map((r) => [r.id, r]));
const roleOf = new Map();
for (const p of profiles) {
  const roles = [...p.roles];
  if (p.is_teacher && !roles.includes("teacher")) roles.push("teacher");
  if (!roles.length) roles.push("pupil");
  roleOf.set(p.user_id, roles);
  const u = persons.get(p.user_id);
  const name = short(p);
  if (!u) { diff(`person missing in UMS: ${name}`); continue; }
  if ((u.given_name ?? null) !== (p.first_name ?? null) || (u.family_name ?? null) !== (p.last_name ?? null)) diff(`name differs for ${name}`);
  if ((p.email ?? "").toLowerCase() !== (u.email ?? "")) diff(`email differs for ${name}`);
  const want = p.active === false ? "left" : "active";
  if (u.status !== want) diff(`status differs for ${name}: DINO ${want}, UMS ${u.status}`);
}

// People UMS has in this school's group with no DINO profile behind them
// (deleted in DINO, or added in UMS directly). Guardians have no DINO profile, so skip them.
const dinoIds = new Set(profiles.map((p) => p.user_id));
const guardians = new Set((await pool.query(
  `select distinct guardian_person_id as id from guardianship`)).rows.map((r) => r.id));
for (const [id, u] of persons) {
  if (dinoIds.has(id) || guardians.has(id) || u.status !== "active") continue;
  diff(`person in UMS only: ${short({ user_id: id, first_name: u.given_name, last_name: u.family_name })}`);
}

// Rosters: DINO's group_membership (and timetabled teachers) vs UMS active class places.
const isStaff = (id) => (roleOf.get(id) ?? []).some((r) => r === "teacher" || r === "admin");
const isPupil = (id) => { const r = roleOf.get(id) ?? []; return r.includes("pupil") && !r.some((x) => ["teacher", "admin", "technician"].includes(x)); };
const active = new Set(profiles.filter((p) => p.active !== false).map((p) => p.user_id));
const expected = new Map();
const put = (code, id, role) => { if (!expected.has(code)) expected.set(code, new Set()); expected.get(code).add(`${role}:${id}`); };
for (const m of (await dino.query(`select * from group_membership`)).rows) {
  if (!active.has(m.user_id)) continue;
  if (isPupil(m.user_id)) put(m.group_id, m.user_id, "pupil"); else if (isStaff(m.user_id)) put(m.group_id, m.user_id, "teacher");
}
for (const t of (await dino.query(`select distinct teacher_id, group_id from timetable_slot_groups where group_id is not null`)).rows) {
  if (active.has(t.teacher_id) && (roleOf.get(t.teacher_id) ?? []).includes("teacher")) put(t.group_id, t.teacher_id, "teacher");
}
const groups = (await dino.query(`select group_id from groups`)).rows.map((r) => r.group_id);
const name = (id) => { const p = profiles.find((x) => x.user_id === id); return p ? short(p) : id; };
for (const code of groups) {
  const cls = (await pool.query(`select id from class where school_id = $1 and code = $2`, [school.id, code])).rows[0];
  if (!cls) { diff(`class missing in UMS: ${code}`); continue; }
  const got = new Set((await pool.query(`select role || ':' || person_id as k from class_member where class_id = $1 and status = 'active'`, [cls.id])).rows.map((r) => r.k));
  const want = expected.get(code) ?? new Set();
  for (const k of want) if (!got.has(k)) diff(`${code}: ${k.split(":")[0]} ${name(k.split(":")[1])} is in DINO, not in UMS`);
  for (const k of got) if (!want.has(k)) diff(`${code}: ${k.split(":")[0]} ${name(k.split(":")[1])} is in UMS, not in DINO`);
}

await dino.end();
await pool.end();
console.log(`Compared ${profiles.length} people and ${groups.length} classes.`);
if (diffs.length) {
  console.log(`${diffs.length} difference(s):`);
  for (const d of diffs) console.log(`  - ${d}`);
  process.exit(1);
}
console.log("No differences.");
