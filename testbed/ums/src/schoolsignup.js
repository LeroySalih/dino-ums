// A teacher signs up a new school (Leroy, Dec 21 2026; GDPR design rules 11
// and 25; docs/design/18-gdpr-sign-up.md).
//
// /signup/school asks for the school's name, website and town, the teacher's
// full name and role, a tick that they are authorised to sign the school data
// agreement for the school, and the Terms and Privacy tick. They then sign up
// (or sign in) with their school email address, which Keycloak verifies. UMS
// makes the school with the teacher as its school admin, and records the data
// agreement at once: who signed, the version, the time and the IP address
// (school_agreement, which the database won't let anyone edit, migration 032).
//
// The school starts UNVERIFIED. Until Leroy checks it by hand (website and the
// school's own email domain; site admin or set_school_verification), its admin
// can set it up on UMS's pages but can't invite teachers, make classes or take
// pupils (src/pilot.js isSchoolOpen, src/invitations.js, src/classes.js).
import { randomBytes } from "node:crypto";
import { audit, ensureMembership, ensurePerson } from "./people.js";
import { installation } from "./installation.js";
import { currentAgreementVersion, signAgreement } from "./agreements.js";
import { recordAcceptance } from "./legal.js";
import { isPupilAccount } from "./parents.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Email providers anyone can use: not a school's own domain, so no school sign-up from them. */
const FREE_MAIL = /^(gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|yandex|mail|zoho|hey|fastmail)\.[a-z.]+$/i;
export const isFreeMail = (domain) => FREE_MAIL.test(String(domain ?? ""));

const URL_OK = /^https?:\/\/[^\s/]+\.[^\s]+$/i;

/** The school form, cleaned, or { error }. */
export function checkSchoolForm(b = {}) {
  const f = {
    school_name: String(b.school_name ?? "").trim().slice(0, 120),
    website: String(b.website ?? "").trim().slice(0, 200),
    town: String(b.town ?? "").trim().slice(0, 80),
    signer_name: String(b.signer_name ?? "").trim().slice(0, 120),
    signer_role: String(b.signer_role ?? "").trim().slice(0, 80),
    authorised: b.authorised === "yes" || b.authorised === true,
    version: String(b.version ?? ""),
  };
  if (f.website && !/^https?:\/\//i.test(f.website)) f.website = `https://${f.website}`;
  if (f.school_name.length < 3) return { form: f, error: "Type the school's full name." };
  if (!URL_OK.test(f.website)) return { form: f, error: "Type the school's website address, for example https://www.westfield-high.example." };
  if (f.signer_name.length < 3) return { form: f, error: "Type your full name, as it goes on the data agreement." };
  if (!f.signer_role) return { form: f, error: "Type your role at the school, for example Headteacher or Head of Computing." };
  if (!f.authorised) return { form: f, error: "Tick the box to confirm you are authorised to sign the data agreement for the school." };
  if (f.version !== currentAgreementVersion()) return { form: f, error: "The data agreement has changed. Read the new version and tick the box again." };
  return { form: f, error: null };
}

/** A short code for the school from its name, made unique. */
async function shortCodeFor(db, name) {
  const base = String(name).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20) || "school";
  for (let i = 0; i < 20; i++) {
    const code = i === 0 && base.length >= 3 ? base : `${base.slice(0, 20)}-${randomBytes(2).toString("hex")}`;
    if (!(await db.query(`select 1 from school where short_code = $1`, [code])).rowCount) return code;
  }
  throw fail(500, "no_code", "Couldn't make a school code");
}

/**
 * Makes the school, its group and the teacher's school admin place, and signs
 * the data agreement. `account` is the teacher's UMS account (email verified by
 * Keycloak), `form` from checkSchoolForm, `versions` the Terms and Privacy ticked.
 */
export async function createSignedUpSchool(db, { account, form, versions, ip = null }) {
  const inst = installation();
  if (!account?.email) throw fail(400, "no_email", "Sign up with your school email address");
  if (await isPupilAccount(db, account.id)) throw fail(403, "adult_account_required", "A pupil's account can't sign up a school");
  const domain = String(account.email).split("@")[1]?.toLowerCase();
  if (!domain || isFreeMail(domain)) throw fail(400, "school_email_required", "Use your school email address (one on the school's own domain), not a personal one");
  const again = checkSchoolForm(form);
  if (again.error) throw fail(400, "bad_request", again.error);
  const f = again.form;
  const group = (await db.query(`insert into "group" (kind, name, country_code, created_by_account) values ('school', $1, $2, $3) returning id`,
    [f.school_name, inst.dataRegion, account.id])).rows[0];
  await db.query(`insert into subscription (group_id, plan_code, status, created_by, source)
                  select $1, code, 'active', $2, 'default' from plan where is_default and active limit 1`, [group.id, account.id]);
  const s = (await db.query(
    `insert into school (group_id, name, short_code, website, email_domain, country_code, city, contact_email, contact_email_confirmed_at, signed_up_by_account, signed_up_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9, now()) returning id, group_id, name, short_code, verification, access_rules`,
    [group.id, f.school_name, await shortCodeFor(db, f.school_name), f.website, domain, inst.dataRegion, f.town || null, account.email, account.id])).rows[0];
  for (const m of ["email_password", "pupil_pin"]) {
    await db.query(`insert into school_sign_in_method (school_id, method, enabled) values ($1, $2, true)`, [s.id, m]);
  }
  const [first, ...rest] = f.signer_name.split(/\s+/);
  const person = await ensurePerson(db, { accountId: account.id, groupId: group.id, given: first, family: rest.join(" ") || null });
  await ensureMembership(db, { personId: person.id, schoolId: s.id, role: "school_admin" });
  await recordAcceptance(db, { accountId: account.id, versions, via: "ums", context: "school_signup", ip });
  await audit(db, { actorAccount: account.id, actorPerson: person.id, capacity: "self", via: "ums", groupId: group.id,
    action: "signup.school", targetType: "school", targetId: s.id, after: { verification: s.verification, access_rules: s.access_rules, domain } });
  // Takes effect at once (rule 25): signer, version, time and IP, locked once written.
  const agreement = await signAgreement(db, { groupId: group.id, accountId: account.id, personId: person.id, name: f.signer_name, role: f.signer_role,
    version: f.version, authorised: true, capacity: `school_admin:school:${s.id}`, via: "ums", ip });
  return { school: s, group_id: group.id, person_id: person.id, agreement };
}
