// Agreement records (GDPR rule 25, Leroy Dec 20 2026; migration 032).
//
// school_agreement (with the signer's "I am authorised" tick), legal_acceptance
// (teachers' and parents' Terms and Privacy) and parent_acceptance (a parent,
// their child, the versions, how the link was confirmed) and class_agreement (a
// teacher without a school, src/noschool.js). The database refuses
// any change to a record except filling in its end once, and any delete until
// RECORD_YEARS after that end. Deleting an account, group or parent link ends
// its records (triggers in migration 032). This sweep deletes what is past it.
import { audit } from "./people.js";

export const RECORD_YEARS = 6;
export const RECORD_TABLES = ["school_agreement", "legal_acceptance", "parent_acceptance", "class_agreement"];

/** Deletes records that ended over 6 years ago. Returns the count per table (ids only in the audit). */
export async function purgeOldRecords(db) {
  const out = {};
  for (const t of RECORD_TABLES) {
    out[t] = (await db.query(`delete from ${t} where ended_at is not null and ended_at < now() - make_interval(years => $1)`, [RECORD_YEARS])).rowCount;
  }
  if (Object.values(out).some(Boolean)) await audit(db, { capacity: "system", via: "retention", action: "records.purge", after: out });
  return out;
}
