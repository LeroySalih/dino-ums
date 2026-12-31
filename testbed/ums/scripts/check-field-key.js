// Can this server's UMS_FIELD_KEYS open the encrypted fields in a backup? Run by the test restore,
// deploy/scripts/verify-backup.sh, which sends them on standard input: "person id, field, encrypted
// value" with tabs between (sealed_fields in deploy/backup/common.sh). Prints only how many, and the
// names of keys (the k1 in front of a key): never a key, a value or whose it is. Ends with 1 if any can't be opened.
import { text } from "node:stream/consumers";
import { config } from "../src/config.js";
import { open, parseKeys } from "../src/fieldcrypt.js";

const no = (message) => { console.error(`FAILED: ${message}`); process.exitCode = 1; };
const fields = (n) => `${n} encrypted field${n === 1 ? "" : "s"}`;
const rows = (await text(process.stdin)).split("\n").filter(Boolean).map((l) => l.split("\t"));
let keys = null;
try { keys = parseKeys(config.fieldKeys); } catch { /* its message could quote what was typed */ }

if (keys === null) no("UMS_FIELD_KEYS in .env is not written as name:key, so UMS would not start with it.");
else if (!rows.length) console.log("Encrypted fields: none in this backup, so UMS_FIELD_KEYS could not be checked.");
else if (!keys.length) no(`UMS_FIELD_KEYS is not set in .env, and this backup has ${fields(rows.length)}. Without the key they are lost.`);
else {
  let opened = 0, damaged = 0;
  const missing = new Map(), wrong = new Map(), add = (m, kid) => m.set(kid, (m.get(kid) ?? 0) + 1);
  for (const [personId, field, sealed] of rows) {
    const kid = /^v1:([A-Za-z0-9_-]{1,32}):/.exec(sealed ?? "")?.[1];
    try { open(sealed ?? "", { personId, field }); opened++; } catch (e) {
      if (!kid) damaged++;
      else add(e.code === "field_key_missing" ? missing : wrong, kid);
    }
  }
  if (opened === rows.length) console.log(`Encrypted fields: OK, UMS_FIELD_KEYS opens all ${opened}.`);
  else {
    no(`UMS_FIELD_KEYS opens ${opened} of the ${fields(rows.length)} in this backup.`);
    for (const [kid, n] of missing) console.error(`  ${n} need${n === 1 ? "s" : ""} the key named ${kid}, which is not in UMS_FIELD_KEYS.`);
    for (const [kid, n] of wrong) console.error(`  ${n} can't be opened with the key named ${kid}: it is not the key that was used, or the field was changed.`);
    if (damaged) console.error(`  ${damaged} ${damaged === 1 ? "is" : "are"} not in the form UMS saves.`);
    if (missing.size || wrong.size) console.error("  Put the right key back in .env from your own copy (deploy/README.md, Checking a backup).");
  }
}
