// Column encryption for sensitive pupil fields (src/fieldcrypt.js).
import { test } from "node:test";
import assert from "node:assert/strict";

const { seal, open, parseKeys, needsReseal, newKey, fingerprints, _setFieldKeys } = await import("../src/fieldcrypt.js");
const at = { personId: "11111111-1111-1111-1111-111111111111", field: "medical_note" };

test("a sealed value opens again, and never contains the plain text", () => {
  _setFieldKeys(newKey("k1"));
  const s = seal("Asthma: inhaler in bag", at);
  assert.match(s, /^v1:k1:/);
  assert.ok(!s.includes("Asthma"));
  assert.notEqual(seal("Asthma: inhaler in bag", at), s, "a fresh IV each time");
  assert.equal(open(s, at), "Asthma: inhaler in bag");
  assert.equal(seal(null, at), null);
  assert.equal(open(null, at), null);
});

test("a value moved to another pupil or field, or changed, does not open", () => {
  _setFieldKeys(newKey("k1"));
  const s = seal("secret", at);
  assert.throws(() => open(s, { ...at, personId: "22222222-2222-2222-2222-222222222222" }), (e) => e.code === "field_unreadable");
  assert.throws(() => open(s, { ...at, field: "other" }), (e) => e.code === "field_unreadable");
  const parts = s.split(":");
  parts[4] = Buffer.from("tampered").toString("base64url");
  assert.throws(() => open(parts.join(":"), at), (e) => e.code === "field_unreadable");
});

test("with no key set, UMS refuses to save rather than save in the clear", () => {
  _setFieldKeys("");
  assert.throws(() => seal("x", at), (e) => e.status === 503 && e.code === "field_key_missing");
});

test("rotation: new values use the newest key, old ones still open, and are flagged for re-sealing", () => {
  const old = newKey("k1");
  _setFieldKeys(old);
  const s1 = seal("before", at);
  _setFieldKeys(`${newKey("k2")},${old}`);
  const s2 = seal("after", at);
  assert.match(s2, /^v1:k2:/);
  assert.equal(open(s1, at), "before");
  assert.equal(needsReseal(s1), true);
  assert.equal(needsReseal(s2), false);
  // Drop the old key: its values no longer open.
  _setFieldKeys(newKey("k2"));
  assert.throws(() => open(s1, at), (e) => e.code === "field_key_missing");
});

test("fingerprints: the same for the same value, different for another value, purpose or key, and none without a key", () => {
  const k1 = newKey("k1"), k2 = newKey("k2");
  _setFieldKeys(k1);
  const [f] = fingerprints("ann@home.test", "parent-email");
  assert.match(f, /^k1:[\w-]{43}$/);
  assert.deepEqual(fingerprints("ann@home.test", "parent-email"), [f]);
  assert.notEqual(fingerprints("bob@home.test", "parent-email")[0], f);
  assert.notEqual(fingerprints("ann@home.test", "other")[0], f);
  _setFieldKeys(`${k2},${k1}`);
  const both = fingerprints("ann@home.test", "parent-email");
  assert.equal(both.length, 2);
  assert.match(both[0], /^k2:/);
  assert.equal(both[1], f, "one made with the older key is still found");
  _setFieldKeys("");
  assert.throws(() => fingerprints("x", "parent-email"), (e) => e.code === "field_key_missing");
});

test("bad key settings are refused at start", () => {
  assert.throws(() => parseKeys("k1:short"), /32 bytes/);
  assert.throws(() => parseKeys("nokid"), /kid:base64/);
  const k = newKey("k1");
  assert.throws(() => parseKeys(`${k},${k}`), /twice/);
  assert.deepEqual(parseKeys(""), []);
  _setFieldKeys(null);
});
