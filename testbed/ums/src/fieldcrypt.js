// Column encryption for sensitive pupil fields (Leroy, Dec 17 2026: sensitive
// fields are encrypted in the database by UMS). A value is sealed with
// AES-256-GCM before it is saved, so a copy of the database or a backup alone
// does not show it. The keys live outside the database (UMS_FIELD_KEYS).
//
// Stored form: "v1:<kid>:<iv>:<tag>:<ciphertext>" (base64url parts). The kid
// says which key sealed it, so keys can be rotated: new values use the first
// key, old ones still open with theirs until a migration re-seals them.
// The pupil id and field key are bound in as associated data, so a sealed
// value copied to another pupil or field does not open.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { config } from "./config.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const b64 = (b) => Buffer.from(b).toString("base64url");
const unb64 = (s) => Buffer.from(s, "base64url");

/** Parses "kid:base64key,kid2:base64key" into [{ kid, key }], newest first. */
export function parseKeys(spec) {
  const out = [];
  for (const part of String(spec ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    const kid = part.slice(0, i), key = Buffer.from(part.slice(i + 1), "base64");
    if (i < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(kid)) throw new Error("UMS_FIELD_KEYS: each key is kid:base64, kid letters, digits, _ or -");
    if (key.length !== 32) throw new Error(`UMS_FIELD_KEYS: key ${kid} must be 32 bytes`);
    if (out.some((k) => k.kid === kid)) throw new Error(`UMS_FIELD_KEYS: key ${kid} appears twice`);
    out.push({ kid, key });
  }
  return out;
}

let keys;
const loaded = () => (keys ??= parseKeys(config.fieldKeys));
/** Is there a key to seal with? */
export const hasFieldKey = () => loaded().length > 0;
/** Tests swap keys in; null goes back to UMS_FIELD_KEYS. */
export const _setFieldKeys = (spec) => { keys = spec == null ? undefined : parseKeys(spec); };

const aad = (personId, field) => Buffer.from(`${personId}|${field}`);

/** Seals one value (null stays null). Refuses with no key: never saves it in the clear. */
export function seal(value, { personId, field }) {
  if (value == null) return null;
  const k = loaded()[0];
  if (!k) throw fail(503, "field_key_missing", "No key for encrypted fields is set, so UMS can't save this field");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(aad(personId, field));
  const ct = Buffer.concat([c.update(String(value), "utf8"), c.final()]);
  return `v1:${k.kid}:${b64(iv)}:${b64(c.getAuthTag())}:${b64(ct)}`;
}

/** Opens a sealed value (null stays null). Refuses if the key is gone or the value was tampered with or moved. */
export function open(sealed, { personId, field }) {
  if (sealed == null) return null;
  const [v, kid, iv, tag, ct] = String(sealed).split(":");
  if (v !== "v1" || ct === undefined) throw fail(500, "field_bad_format", "Not a sealed field value");
  const k = loaded().find((x) => x.kid === kid);
  if (!k) throw fail(503, "field_key_missing", `The key that sealed this field (${kid}) is not set`);
  try {
    const d = createDecipheriv("aes-256-gcm", k.key, unb64(iv));
    d.setAAD(aad(personId, field));
    d.setAuthTag(unb64(tag));
    return Buffer.concat([d.update(unb64(ct)), d.final()]).toString("utf8");
  } catch {
    throw fail(500, "field_unreadable", "A sealed field could not be opened");
  }
}

/** True when the value was sealed with an older key than the newest (rotation re-seals these). */
export const needsReseal = (sealed) => sealed != null && String(sealed).split(":")[1] !== loaded()[0]?.kid;

/** A new random key line for UMS_FIELD_KEYS. */
export const newKey = (kid) => `${kid}:${randomBytes(32).toString("base64")}`;

/**
 * Keyed fingerprints of a value, "<kid>:<hmac>", newest key first: the same value always gives the
 * same ones, so a sealed value can be found without opening every row. Save the first, and look for
 * any of them. Without the key they can't be made, so nobody can try out guesses on a copied database.
 */
export function fingerprints(value, purpose) {
  if (!loaded().length) throw fail(503, "field_key_missing", "No key for encrypted fields is set, so UMS can't save this field");
  return loaded().map(({ kid, key }) => {
    const own = Buffer.from(hkdfSync("sha256", key, "", `ums-fingerprint:${purpose}`, 32));
    return `${kid}:${createHmac("sha256", own).update(String(value), "utf8").digest("base64url")}`;
  });
}
