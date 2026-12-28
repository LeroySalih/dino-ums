// Deleted data has left the backups within 14 days (GDPR rules 9 and 13), so no
// backup may get older than that. Runs the clean-up lines of deploy/backup/backup.sh
// on empty folders of different ages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the nightly run deletes the backup from 14 nights ago, and keeps the one from 13", () => {
  const script = readFileSync(new URL("../../../deploy/backup/backup.sh", import.meta.url), "utf8");
  const clean = /^keep_minutes=[\s\S]*?\{\} \\;$/m.exec(script)[0];
  const dir = mkdtempSync(join(tmpdir(), "backups-"));
  try {
    for (const nights of [0, 1, 13, 14, 15]) {
      const at = Date.now() / 1000 - nights * 86400 + (nights ? 30 : 0); // that night's run ended half a minute later in the day
      mkdirSync(join(dir, `20261201T0000${String(nights).padStart(2, "0")}Z`));
      utimesSync(join(dir, `20261201T0000${String(nights).padStart(2, "0")}Z`), at, at);
    }
    execFileSync("sh", ["-euc", clean.replace("find /backups ", 'find "$DIR" ')], { env: { ...process.env, DIR: dir } });
    assert.deepEqual(readdirSync(dir).sort(), ["20261201T000000Z", "20261201T000001Z", "20261201T000013Z"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
