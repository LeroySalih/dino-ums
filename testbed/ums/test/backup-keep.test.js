// Deleted data has left the backups within 14 days (GDPR rules 9 and 13), so no
// backup may get older than that, except the last good one while new ones fail (Leroy, 30 December 2026).
// Runs the clean-up of deploy/backup/common.sh on made-up backups of different ages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const common = fileURLToPath(new URL("../../../deploy/backup/common.sh", import.meta.url));
const FILES = ["keycloak.dump.age", "ums.dump.age", "ums-data.tgz.age"];

/** A folder of made-up backups, { nights ago: what is wrong with it, or null }; `clean` returns the ages still there. */
function folder(t, made) {
  const dir = mkdtempSync(join(tmpdir(), "backups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = {}, run = (script, now) => execFileSync("sh", ["-euc", `. "${common}"; ${script}`], { env: { ...process.env, BACKUPS: dir, ...(now ? { PRUNE_NOW: String(now) } : {}) }, stdio: "pipe" });
  for (const [nights, wrong] of Object.entries(made)) {
    const at = new Date(Date.now() - nights * 86400_000 + (Number(nights) ? 30_000 : 0)); // that night's run ended half a minute later in the day
    const name = `${wrong === "partial" ? ".partial-" : ""}${at.toISOString().replace(/[-:]|\.\d+/g, "")}`, b = join(dir, name);
    names[name] = Number(nights);
    mkdirSync(b);
    const sums = FILES.map((f) => { writeFileSync(join(b, f), `made up ${f}`); return `${createHash("sha256").update(`made up ${f}`).digest("hex")}  ${f}`; });
    if (wrong === "no list") sums.length = 0;
    if (wrong === "not listed") sums.pop();
    if (wrong !== "no list") writeFileSync(join(b, "SHA256SUMS"), `${sums.join("\n")}\n`);
    if (wrong === "cut short") writeFileSync(join(b, FILES[1]), "made");
    if (wrong === "empty") writeFileSync(join(b, FILES[2]), "");
    if (wrong === "missing") rmSync(join(b, FILES[0]));
    utimesSync(b, at, at);
  }
  const left = () => readdirSync(dir).filter((n) => !n.startsWith(".") || names[n] !== undefined).map((n) => names[n]).sort((a, b) => a - b);
  return { dir, run, left, clean: (now) => { run("prune", now); return left(); } };
}

test("made at any time of day, a backup is gone before it is 14 days old, and not hours too early", (t) => {
  const made = [0, 13, 13.3, 13.6, 13.9], b = folder(t, Object.fromEntries(made.map((d) => [d, null]))), start = Math.floor(Date.now() / 1000);
  for (let hour = 0; hour <= 24; hour++) {   // the hourly check, for a day; ages are half a minute less than named
    const left = b.clean(start + hour * 3600);
    for (const d of made.slice(1)) {
      const age = d * 24 + hour;
      if (age >= 13 * 24 + 22) assert.ok(!left.includes(d), `made ${d} days before: still there after ${age} hours`);
      if (age <= 13 * 24 + 20) assert.ok(left.includes(d), `made ${d} days before: gone after only ${age} hours`);
    }
    assert.ok(left.includes(0));
  }
});

test("its age is when it was made, also after its folder was copied or changed", (t) => {
  const b = folder(t, { 0: null, 13: null, 20: null });
  for (const n of readdirSync(b.dir)) utimesSync(join(b.dir, n), new Date(), new Date());
  assert.deepEqual(b.clean(), [0, 13]);
});

test("a backup being restored or tested is not deleted under way, but the next time", (t) => {
  const b = folder(t, { 0: null, 20: null });
  b.run("in_use; (exec 8>&-; prune); :");   // ":" or Alpine's sh runs the last ( ) in the same process, which lets go of the lock
  assert.deepEqual(b.left(), [0, 20]);
  assert.deepEqual(b.clean(), [0]);
});

test("a second copy that can't be reached is tried again every hour, until the old backup is gone there too", (t) => {
  const b = folder(t, { 0: null, 20: null }), bin = mkdtempSync(join(tmpdir(), "bin-")), said = join(bin, "said");
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "rsync"), `#!/bin/sh\necho "$*" >> ${said}\n[ ! -e ${bin}/down ]\n`, { mode: 0o755 });
  const hourly = readFileSync(new URL("../../../deploy/backup/prune.sh", import.meta.url), "utf8").replace(". /usr/local/bin/common.sh", "");
  const run = (target) => { try { b.run(`export PATH="${bin}:$PATH" BACKUP_RSYNC_TARGET=${target}; ${hourly}`); return true; } catch { return false; } };
  const tries = () => (existsSync(said) ? readFileSync(said, "utf8").trim().split("\n").length : 0);
  writeFileSync(join(bin, "down"), "");
  assert.equal(run("x@made-up:/copy"), false);
  assert.deepEqual([b.left(), tries()], [[0], 1], "gone here, not there");
  assert.equal(run("x@made-up:/copy"), false);
  assert.equal(tries(), 2, "tried again, though nothing changed here");
  rmSync(join(bin, "down"));
  assert.equal(run("x@made-up:/copy"), true);
  assert.equal(run("x@made-up:/copy"), true);
  assert.equal(tries(), 3, "and not again once it worked");
  assert.match(readFileSync(said, "utf8"), /--delete .*--exclude \.copy-to-do/);
  // All backups here gone: the second copy is not touched, however often this runs.
  const empty = folder(t, {});
  writeFileSync(join(empty.dir, ".copy-to-do"), "");
  empty.run(`export PATH="${bin}:$PATH" BACKUP_RSYNC_TARGET=x@made-up:/copy; ${hourly}`);
  assert.equal(tries(), 3);
  const alone = folder(t, { 0: null, 20: null });
  alone.run(`BACKUP_RSYNC_TARGET=; ${hourly}`);
  assert.ok(!readdirSync(alone.dir).includes(".copy-to-do"), "no second copy, nothing to do");
});

test("the nightly run deletes the backup from 14 nights ago, and keeps the one from 13", (t) => {
  assert.deepEqual(folder(t, { 0: null, 1: null, 13: null, 14: null, 15: null }).clean(), [0, 1, 13]);
});

test("while backups fail, only the newest good one stays past 14 days", (t) => {
  assert.deepEqual(folder(t, { 13: null, 14: null, 20: null }).clean(), [13]);
  assert.deepEqual(folder(t, { 20: null, 21: null, 40: null }).clean(), [20]);
});

for (const wrong of ["cut short", "empty", "missing", "no list", "not listed"]) {
  test(`a newer backup that is ${wrong === "missing" ? "missing a file" : wrong} never counts as the one to keep`, (t) => {
    assert.deepEqual(folder(t, { 16: wrong, 20: null, 21: null }).clean(), [20], "too old and broken: deleted");
    assert.deepEqual(folder(t, { 2: wrong, 20: null, 21: null }).clean(), [2, 20], "broken but recent: not deleted, and the good one stays too");
  });
}

test("one that was never finished goes after a day, and is never the one to keep", (t) => {
  assert.deepEqual(folder(t, { 0: "partial", 3: "partial", 20: null }).clean(), [0, 20]);
});

test("with no good backup at all, nothing is deleted", (t) => {
  assert.deepEqual(folder(t, { 16: "empty", 20: "cut short" }).clean(), [16, 20]);
});
