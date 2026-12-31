// The test restore tries the server's UMS_FIELD_KEYS on the encrypted fields in a backup
// (scripts/check-field-key.js, sealed_fields in deploy/backup/common.sh). It never prints a key or a value.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pool } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { newKey, seal, _setFieldKeys } from "../src/fieldcrypt.js";

const ums = fileURLToPath(new URL("..", import.meta.url));
const key = newKey("k1"), SECRET = "made-up-parent@example.invalid";
const row = (k, field = "parent_email:mother", id = randomUUID()) => { _setFieldKeys(k); return [id, field, seal(SECRET, { personId: id, field })]; };
const check = (keys, rows) => {
  const r = spawnSync(process.execPath, ["scripts/check-field-key.js"], { cwd: ums, input: rows.map((x) => x.join("\t")).join("\n"), encoding: "utf8", env: { ...process.env, UMS_FIELD_KEYS: keys } });
  const said = r.stdout + r.stderr;
  for (const k of [key, keys]) for (const part of k.split(",")) if (part) assert.ok(!said.includes(part.slice(part.indexOf(":") + 1)), "prints a key");
  assert.ok(!said.includes(SECRET), "prints a value");
  for (const [id, , sealed] of rows) assert.ok(!said.includes(id) && !said.includes(sealed || "?"), "prints whose it is or the encrypted value");
  return { code: r.status, said };
};
after(() => pool.end());

test("the right key opens every field, also after a change of key", () => {
  const next = newKey("k2"), rows = [row(key), row(key, "allergies"), row(next)];
  assert.deepEqual(check(`${next},${key}`, rows), { code: 0, said: "Encrypted fields: OK, UMS_FIELD_KEYS opens all 3.\n" });
});

test("a wrong, missing or badly typed key fails and says which one", () => {
  const rows = [row(key), row(key)];
  const wrong = check(newKey("k1"), rows);
  assert.equal(wrong.code, 1);
  assert.match(wrong.said, /opens 0 of the 2 encrypted fields/);
  assert.match(wrong.said, /2 can't be opened with the key named k1/);
  const gone = check(newKey("k2"), rows);
  assert.equal(gone.code, 1);
  assert.match(gone.said, /2 need the key named k1, which is not in UMS_FIELD_KEYS/);
  const none = check("", rows);
  assert.equal(none.code, 1);
  assert.match(none.said, /UMS_FIELD_KEYS is not set/);
  const typed = check(key.replace("k1:", ""), rows);
  assert.equal(typed.code, 1);
  assert.match(typed.said, /not written as name:key/);
});

test("one field that can't be opened is enough to fail", () => {
  const moved = row(key); moved[0] = randomUUID();
  const r = check(key, [row(key), moved, [randomUUID(), "allergies", "in the clear"]]);
  assert.equal(r.code, 1);
  assert.match(r.said, /opens 1 of the 3/);
  assert.match(r.said, /1 is not in the form UMS saves/);
});

test("a backup without encrypted fields passes and says that nothing could be checked", () => {
  for (const keys of [key, ""]) {
    const r = check(keys, []);
    assert.equal(r.code, 0);
    assert.match(r.said, /none in this backup, so UMS_FIELD_KEYS could not be checked/);
  }
});

test("the test restore sends every kind of field UMS encrypts, as UMS saves it", async () => {
  // A new file that seals fields must be added to sealed_fields, and here.
  const seals = readdirSync(`${ums}/src`).filter((f) => /import \{[^}]*\bseal\b[^}]*\} from "\.\/fieldcrypt\.js"/.test(readFileSync(`${ums}/src/${f}`, "utf8")));
  assert.deepEqual(seals.sort(), ["access.js", "parentcontacts.js"]);
  const common = readFileSync(`${ums}/../../deploy/backup/common.sh`, "utf8");
  const queries = [...common.slice(common.indexOf("\nsealed_fields()"), common.indexOf("\nsave_deleted()")).matchAll(/copy \((.*)\) to stdout/g)].map((m) => m[1]);
  assert.equal(queries.length, 2);
  await migrate({ log: () => {} });
  const db = await pool.connect();
  try {
    await db.query("begin");
    const one = async (sql, args = []) => (await db.query(sql, args)).rows[0].id;
    const group = await one(`insert into "group" (kind, name, country_code) values ('school', 'Key check', 'GB') returning id`);
    const school = await one(`insert into school (group_id, name, short_code, country_code) values ($1, 'Key check', 'KEYCHECK', 'GB') returning id`, [group]);
    const pupil = await one(`insert into person (group_id, account_id) values ($1, $2) returning id`,
      [group, await one(`insert into account (keycloak_sub, username) values (gen_random_uuid(), 'key-check') returning id`)]);
    const detail = row(key, "learning_support_plan", pupil), email = row(key, "parent_email:father", pupil);
    await db.query(`insert into pupil_detail (person_id, field_key, value) values ($1, $2, $3)`, detail);
    await db.query(`insert into parent_contact (pupil_person_id, box, relation, school_id, email_sealed, email_fingerprint) values ($1, 'father', 'father', $2, $3, 'k1:x')`, [pupil, school, email[2]]);
    const got = [];
    for (const q of queries) got.push(...(await db.query({ text: q, rowMode: "array" })).rows.filter((r) => r[0] === pupil));
    assert.deepEqual(got, [detail, email]);
    assert.equal(check(key, got).code, 0);
  } finally { await db.query("rollback"); db.release(); }
});
