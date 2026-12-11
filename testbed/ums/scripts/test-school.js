// Makes or re-syncs a test school: the same classes, class sizes, staff
// roles, apps and licensed classes as a real school, with made-up people
// (src/testschool.js, docs/runbooks/test-school.md).
//
//   node scripts/test-school.js --dry-run     everything in a transaction, rolled back; Keycloak untouched
//   node scripts/test-school.js               make or re-sync it
//   node scripts/test-school.js --compare     list any difference in shape from the real school
//
// Settings (environment): TEST_SCHOOL_FROM (real school's code or id, default bisak-s),
// TEST_SCHOOL_NAME (default "BISAK (Test)"), TEST_SCHOOL_CODE (default bisak-test),
// TEST_SCHOOL_OUT_DIR (where new logins go; default ./out; in production it must
// already exist, a host folder mounted into the container).
//
// Output shows counts only. New logins (made-up names, usernames, passwords)
// go only to a CSV in TEST_SCHOOL_OUT_DIR, mode 600.
import { access, constants, mkdir, rm, writeFile } from "node:fs/promises";
import { pool } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import * as realKeycloak from "../src/keycloak.js";
import { mirrorTestSchool, compareTestSchool } from "../src/testschool.js";

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const COMPARE = args.has("--compare");
const env = (k, d) => process.env[k] || d;
const PRODUCTION = env("NODE_ENV", "") === "production";
const FROM = env("TEST_SCHOOL_FROM", "bisak-s");
const NAME = env("TEST_SCHOOL_NAME", "BISAK (Test)");
const CODE = env("TEST_SCHOOL_CODE", "bisak-test");
const OUT_DIR = env("TEST_SCHOOL_OUT_DIR", "out");

const keycloak = DRY ? {
  findUserByUsername: async () => null,
  createUser: async () => crypto.randomUUID(),
  setEnabled: async () => {},
} : realKeycloak;

const csv = (v) => (/[",\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ""));

async function main() {
  await migrate({ log: (m) => console.log(`  migrate: ${m}`) });
  if (COMPARE) {
    const r = await compareTestSchool(pool, CODE);
    console.log(`${r.school.name} (${r.school.short_code}): ${r.classes} classes, ${JSON.stringify(r.roles)}`);
    if (r.differences.length) {
      console.log(`${r.differences.length} difference(s) from the real school:`);
      for (const d of r.differences) console.log(`  - ${d}`);
      process.exitCode = 1;
    } else console.log("Same shape as the real school: no differences.");
    return;
  }
  console.log(`Test school ${NAME} (${CODE}) from ${FROM}${DRY ? " (dry run: rolled back, Keycloak untouched)" : ""}`);
  if (!DRY) {
    if (!PRODUCTION) await mkdir(OUT_DIR, { recursive: true });
    await access(OUT_DIR, constants.W_OK).catch(() => {
      throw new Error(`TEST_SCHOOL_OUT_DIR ${OUT_DIR} is missing or not writable; mount a host folder there (see the runbook)`);
    });
  }
  const file = `${OUT_DIR}/test-school-logins-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  let written = false;
  const made = [];
  const client = await pool.connect();
  try {
    await client.query("begin");
    const r = await mirrorTestSchool(client, { from: FROM, name: NAME, code: CODE, kc: keycloak, onKeycloakUser: (id) => made.push(id) });
    console.log(`  school ${r.school.id} copied from ${r.source.short_code}`);
    for (const [k, v] of Object.entries(r.counts).sort()) console.log(`    ${k.padEnd(28)} ${v}`);
    if (r.logins.length && !DRY) {
      const rows = r.logins.sort((a, b) => a.role.localeCompare(b.role) || a.username.localeCompare(b.username));
      await writeFile(file, ["role,name,username,school_id_login,password,classes",
        ...rows.map((l) => [l.role, l.name, l.username, l.school_id_login, l.password, l.classes.join(" ")].map(csv).join(","))].join("\n") + "\n",
      { mode: 0o600, flag: "wx" });
      written = true;
    }
    await client.query(DRY ? "rollback" : "commit");
    if (written) console.log(`  ${r.logins.length} new login(s) written to ${file}`);
    if (DRY) console.log(`  dry run: nothing was saved (${r.logins.length} login(s) would be made)`);
  } catch (e) {
    await client.query("rollback").catch(() => {});
    if (written) await rm(file, { force: true });
    if (made.length) {
      console.error(`  failed; removing the ${made.length} Keycloak user(s) this run made`);
      for (const id of made) await realKeycloak.deleteUser(id).catch((err) => console.error(`  ! could not remove Keycloak user ${id}: ${err.message}`));
    }
    throw e;
  } finally {
    client.release();
  }
}

main().then(() => pool.end()).catch((e) => { console.error(e.message ?? e); process.exit(1); });
