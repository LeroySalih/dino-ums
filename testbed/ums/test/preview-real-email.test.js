// deploy/preview/real-email.sh: puts one address and a Resend key on the preview server, and takes them away
// again, without printing either. With a pretend docker, in a made-up folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../deploy/preview/real-email.sh", import.meta.url));

test("the preview's real emails: set, changed, tested and taken away; nothing else in the file changes and the key is never printed", { skip: !existsSync(script) || spawnSync("bash", ["-c", "true"]).status !== 0 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "real-email-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "deploy/preview"), { recursive: true }); mkdirSync(join(dir, "bin"));
  copyFileSync(script, join(dir, "deploy/preview/real-email.sh"));
  writeFileSync(join(dir, "bin/docker"), `#!/bin/sh\necho "$*" >>"${dir}/calls"\n`, { mode: 0o755 });
  const file = join(dir, ".env.preview"), kept = "PREVIEW_DB_PASSWORD=keep\nPREVIEW_URL=https://preview.test\n", read = () => readFileSync(file, "utf8");
  const run = (input, ...args) => spawnSync("bash", [join(dir, "deploy/preview/real-email.sh"), ...args], { input, encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
  assert.notEqual(run("me@home.test\n\nre_madeup_12345678\n").status, 0, "not in another folder");
  writeFileSync(file, kept, { mode: 0o600 });

  const said = [];
  for (const [typed, domain, want] of [["Me@Home.test", "", "mr-salih.uk"], ["me@home.test", "school.test", "school.test"]]) {
    const r = run(`${typed}\n${domain}\nre_madeup_12345678\n`); said.push(r.stdout + r.stderr);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(), `${kept}PREVIEW_REAL_EMAIL_TO=me@home.test\nPREVIEW_REAL_EMAIL_FROM=no-reply@${want}\nPREVIEW_REAL_EMAIL_KEY=re_madeup_12345678\n`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const before = read();
  for (const bad of ["a@b.test,c@d.test\n\nre_madeup_12345678\n", "a@b.test\n\nwrong\n", "a@b.test\nx y\nre_madeup_12345678\n"]) assert.notEqual(run(bad).status, 0);
  assert.equal(read(), before, "a mistake changes nothing");
  assert.equal(run("", "--test").status, 0);
  assert.equal(run("", "--off").status, 0);
  assert.equal(read(), kept);
  assert.notEqual(run("", "--test").status, 0);
  assert.doesNotMatch(said.join() + readFileSync(join(dir, "calls"), "utf8"), /re_madeup/);
  assert.match(readFileSync(join(dir, "calls"), "utf8"), /up -d --no-deps --no-build/, "only UMS restarts");
  assert.deepEqual(readdirSync(dir, { withFileTypes: true }).filter((f) => f.name.startsWith(".env")).map((f) => f.name), [".env.preview"], "no copy of the key is left");
});
