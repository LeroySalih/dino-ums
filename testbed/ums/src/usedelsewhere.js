// A login that opens more than one school group's things (Dec 30 2026): the same account also has a home
// side, an account the pupil made alone, a parent's link, a class without a school or another school. A new
// password or PIN opens all of it, so whoever runs one part can't make one: the owner resets it by their own
// email, or their parent does for a home account. A pupil in one or more schools of one group isn't affected.
//
// Nobody is left without a way in. Where neither works (no email address, say), the refusal says to write to
// us, and a site admin can still do it on UMS's own pages after ticking that they checked (src/admin.js).

const CODE = "used_elsewhere";
export const CONTACT = "privacy@mr-salih.org";

/**
 * Null, or who can reset the login of this person: "own_email" | "parent" | "mr_salih".
 * "parent" only while the parent can really do it (src/pupilemail.js: not a paused or ended home account).
 */
export async function usedElsewhere(db, personId) {
  const r = (await db.query(
    `select a.email is not null as email,
            a.self_signed_up_at is not null or a.parent_signed_up_at is not null or g.kind = 'home'
              or exists (select 1 from person o join "group" og on og.id = o.group_id where o.account_id = a.id and o.group_id <> p.group_id and og.status <> 'deleted')
              or exists (select 1 from guardianship l join person o on o.id = l.guardian_person_id where o.account_id = a.id and l.status <> 'revoked') as elsewhere,
            exists (select 1 from account pa where pa.id = a.home_parent_account_id and pa.status = 'active' and pa.email is not null)
              and exists (select 1 from person o join "group" og on og.id = o.group_id
                           where o.account_id = a.id and og.kind = 'home' and og.status = 'active' and og.home_paused_at is null) as parent
       from person p join account a on a.id = p.account_id join "group" g on g.id = p.group_id where p.id = $1`, [personId])).rows[0];
  if (!r?.elsewhere) return null;
  return r.email ? "own_email" : r.parent ? "parent" : "mr_salih";
}

const HOW = {
  own_email: `They can do it themselves: on the sign-in page, choose "Forgot your password?" and type the email address of their account.`,
  parent: `Their parent can do it: on the sign-in page, choose "Forgot your password?", then "Did a parent make your account?".`,
  mr_salih: `Write to ${CONTACT} and we will check who it is and help them. Don't put a pupil's name in the email.`,
};
export const howToReset = (by) => HOW[by];

/** Refuses a new password or PIN (`what`) for such a login. */
export async function requireOnlyHere(db, personId, what) {
  const by = await usedElsewhere(db, personId);
  if (!by) return;
  throw Object.assign(new Error(`This login is also used outside your school or class, so its ${what} can't be reset here. ${HOW[by]}`),
    { status: 409, code: CODE, details: { reset_by: by } });
}
