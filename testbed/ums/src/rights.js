// One person's rights requests (GDPR rule 21, Leroy, Dec 20 2026;
// docs/design/17-retention-and-rights.md). A school pupil asks through their
// school; anyone else writes to privacy@mr-salih.org. The site admin then:
//
//   find     /admin/people (first name, email or username, id)
//   see      rightsSummary: what UMS holds about them, as counts, and which
//            apps may hold a copy (they are told through the apps' feed)
//   export   sendDataLink: emails the person's own address a link to sign in
//            and download their data (/account/my-data.json); the email holds
//            no data. Pupils without an email get it from their school admin.
//   correct  admin.person.update (names), admin.membership.change (roles);
//            details the school keeps are corrected at the school
//   delete   admin.person.remove with reason rights_request: everything goes,
//            and the feed tells every app that may hold a copy to delete it
//
// Admin views keep to id + first name + family initial (rule 24): nothing here
// returns a name, email or username.
import { config } from "./config.js";
import { send } from "./mailer.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Counts of what UMS holds about one person, and the apps that may hold a copy. */
export async function rightsSummary(db, personId) {
  const p = (await db.query(
    `select p.id as person_id, short_name(p.given_name, p.family_name) as name, p.group_id, p.account_id, p.status, p.no_anonymous_totals,
            (a.email is not null) as has_email, (select count(*) from person o where o.account_id = p.account_id and o.id <> p.id)::int as other_people,
            person_apps(p.group_id, p.account_id) as apps
       from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  if (!p) throw fail(404, "not_found", "No such person");
  const holds = (await db.query(
    `select (select count(*) from membership where person_id = $1)::int as memberships,
            (select count(*) from class_member where person_id = $1)::int as class_places,
            (select count(*) from guardianship where $1 in (guardian_person_id, pupil_person_id))::int as guardian_links,
            (select count(*) from activity_event where person_id = $1)::int as activity_events,
            (select count(*) from pupil_detail where person_id = $1)::int as pupil_fields,
            (select count(*) from parent_contact where pupil_person_id = $1)::int as parent_emails,
            (select count(*) from account_notice where person_id = $1)::int as notices,
            (select count(*) from legal_acceptance where account_id = $2)::int as accepted_terms,
            (select count(*) from audit_log where target_id = $1 or actor_person_id = $1)::int as audit_rows`,
    [personId, p.account_id])).rows[0];
  return {
    person: { person_id: p.person_id, name: p.name, group_id: p.group_id, status: p.status },
    holds,
    apps_that_may_hold_a_copy: p.apps,
    no_anonymous_totals: p.no_anonymous_totals,
    login: { has_email: p.has_email, shared_with_other_people: p.other_people },
    how: {
      export: p.has_email ? "send_data_link emails them a link to sign in and download their data."
        : "They have no email login: their school admin exports it from the school page.",
      export_all_details: "A pupil's own download has only the details their school lets pupils see. The school export has every detail, by person id.",
      correct: "Change names on their page in site admin; change roles with change_membership. Details the school keeps (pupil_fields) are corrected by the school, by a role it lets change them.",
      delete: "remove_person with reason rights_request: preview first. Every app in apps_that_may_hold_a_copy is told through the feed.",
      audit: "Audit rows keep ids and counts only and stay for 6 years.",
    },
  };
}

/** Emails the person's own login address a link to download their data. */
export async function sendDataLink(db, personId, { mail = send } = {}) {
  const r = (await db.query(
    `select a.email, a.status from person p join account a on a.id = p.account_id where p.id = $1`, [personId])).rows[0];
  if (!r) throw fail(404, "not_found", "No such person");
  if (!r.email) throw fail(409, "no_email", "This login has no email address. Their school admin can export their data from the school page.");
  if (r.status !== "active") throw fail(409, "account_not_active", "The login is switched off, so they can't sign in to download. Switch it on first, or export it another way.");
  const sent = await mail({
    to: r.email,
    subject: "Your data from mr-salih.org",
    text: `You asked for a copy of the data your mr-salih.org account holds.\n\n`
      + `Sign in, then choose "Download my data":\n${config.publicUrl}/account\n\n`
      + `Work you made in an app (for example DINO) is downloaded from that app.\n`
      + `If you did not ask for this, you can ignore this email, or tell us at ${config.privacyEmail}.\n`,
  });
  return { sent: Boolean(sent), ...(sent ? {} : { note: "Email is not set up on this server (UMS_SMTP_HOST), so nothing was sent." }) };
}
