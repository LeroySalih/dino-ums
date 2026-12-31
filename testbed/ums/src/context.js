// Who gets a context token (POST /v1/context), kept apart from the HTTP route
// so the checks can be tested without Keycloak.
//
// The checks, in order: the app signs people in at all, the person's sign-in flow is
// on for all apps and in this one (/admin/sign-in-flows), the account has an
// active person in a verified (or pilot) school group, the school's data
// agreement allows it, and the school has switched the app on. Which classes
// an app's licence covers (GET /v1/me/classes `licensed`) is NOT one of the
// checks: the app reads it after sign-in, so staff and pupils whose classes are
// all uncovered still get a token (docs/integration).
import { schoolOpen } from "./pilot.js";
import { agreementState, appEnabledFor, requirePupilData } from "./agreements.js";
import { audit } from "./people.js";
import { capsFor } from "./caps.js";
import { archivedOnly, cutOffByArchive } from "./archive.js";
import { homeAppAllowed, homeFlow, homeGroups } from "./selfsignup.js";
import { appFlows } from "./installation.js";
import { parentAccessBlocked } from "./schoolsettings.js";
import { NO_SCHOOL, noSchoolAppAllowed, noSchoolGroups, requireOpenClass } from "./noschool.js";

const fail = (status, code, message, details) => Object.assign(new Error(message), { status, code }, details ? { details } : {});

/** SQL: group g is a school in use. Read at each call: whether a pilot counts is a setting. */
export const schoolGroup = () => `g.kind in ('school','organisation') and exists (select 1 from school vs where vs.group_id = g.id
  and ${schoolOpen("vs")} and not vs.is_personal and vs.status = 'active')`;

/** Someone whose place at a school hasn't been decided yet. */
const waiting = async (db, personId) => (await db.query(`select 1 from membership where person_id = $1 and status in ('pending','invited') limit 1`, [personId])).rowCount > 0;

/**
 * The person, group, data state and flow an account signs in to `appCode` as
 * (the flow picks the function switches, src/functions.js);
 * throws a refusal otherwise. `account` is the UMS account row.
 */
export async function contextFor(db, { account, appCode, groupId }) {
  // An app that handles no personal data never gets a person from UMS.
  const appRow = (await db.query(`select data_mode from app where code = $1`, [appCode])).rows[0];
  if (appRow?.data_mode === "no_personal_data") throw fail(403, "app_holds_no_personal_data", "This app does not sign people in through UMS");
  let persons = (await db.query(
    `select p.*, g.kind as group_kind from person p join "group" g on g.id = p.group_id
      where p.account_id = $1 and p.status = 'active' and g.status = 'active' and (${schoolGroup()}${homeGroups()}${noSchoolGroups()}) and not ${cutOffByArchive("p")}`,
    [account.id])).rows;
  // A teacher's own classes without a school count only for apps that take them;
  // with nothing else to sign in to, the refusal below says so.
  const takesNoSchool = await noSchoolAppAllowed(db, appCode);
  if (!takesNoSchool && !groupId && persons.some((p) => p.group_kind !== NO_SCHOOL)) persons = persons.filter((p) => p.group_kind !== NO_SCHOOL);
  // Archived school (Leroy, Dec 11 2026): its people have nothing to sign in to,
  // unless they are also in another school.
  if (!persons.length || (groupId && !persons.some((p) => p.group_id === groupId))) {
    const archived = await archivedOnly(db, account.id, groupId);
    if (archived) throw fail(403, "school_archived", "This account's school has been archived, so it can't sign in to apps. Ask the school.");
  }
  if (!groupId) {
    if (!persons.length) throw fail(403, "no_school", "This account is not in a verified school. Teachers join through their school's invitation.");
    if (persons.length !== 1) throw fail(409, "group_required", `This account is in ${persons.length} groups; send group_id`);
    groupId = persons[0].group_id;
  }
  const person = persons.find((p) => p.group_id === groupId);
  if (!person) throw fail(403, "not_in_group", "This account has no active person in that group");
  const refuse = (e) => Object.assign(e, { person, groupId });

  // The school's data agreement (docs/design/10-school-agreements.md). Staff
  // can sign in without one (to set up and sign); pupils and parents can't.
  // Read-only after it ends: everyone signs in, apps must not write.
  // A self-signed-up pupil (GDPR day 7, src/selfsignup.js): no school, so no
  // school agreement; only apps that take pupils who signed up alone.
  const home = person.group_kind === "home";
  const flow = home ? await homeFlow(db, groupId) : person.group_kind === NO_SCHOOL ? "teacher_no_school" : "school";
  if (home && !(await homeAppAllowed(db, appCode, flow))) throw refuse(fail(403, "app_not_for_self_signup", "This app doesn't take accounts made at home"));
  // Classes without a school (src/noschool.js): the teacher accepted the class agreement instead.
  const noSchool = person.group_kind === NO_SCHOOL;
  if (noSchool && !takesNoSchool) throw refuse(fail(403, "app_not_for_no_school", "This app doesn't take classes without a school"));
  if (noSchool) { try { await requireOpenClass(db, person.id); } catch (e) { throw refuse(e); } }
  // Everyone else comes from a school: refused while School is off (Leroy, Dec 29 2026).
  if (!home && !noSchool && !(await appFlows(db, appCode))?.school) throw refuse(fail(403, "school_flow_off", `Signing in with a school account is switched off for this app (${appCode})`, { app: appCode }));
  const dataState = home ? { state: "home" } : noSchool ? { state: NO_SCHOOL } : await agreementState(db, groupId);
  if (dataState.state === "expired") throw refuse(fail(403, "school_data_expired", "This school's data agreement ended over a year ago"));
  const staff = (await db.query(
    `select 1 from membership where person_id = $1 and status = 'active' and role <> 'pupil'
     union all select 1 from group_role where person_id = $1 limit 1`, [person.id])).rowCount > 0;
  if (!staff && dataState.state === "none") {
    try { await requirePupilData(db, groupId); } catch (e) { throw refuse(e); }
  }
  // A parent whose children's schools have all switched parent access off
  // (GDPR rule 11, src/schoolsettings.js) has nothing to sign in to.
  if (!staff && await parentAccessBlocked(db, person.id)) throw refuse(fail(403, "parent_access_off", "Your child's school has switched parent access off"));
  // Nothing left to do here: a parent whose last link has ended, or whose child has left the school,
  // or someone with no role any more. A pupil still waiting to be let into a class does get in.
  if (!staff && !(await capsFor(db, person.id)).some((c) => c.r !== "guardian" || c.pupils?.length) && !(await waiting(db, person.id))) {
    throw refuse(fail(403, "no_role", "This account has no role at a school and no linked child, so there is nothing to sign in to"));
  }
  // Only apps the school has switched on (Leroy, Dec 5 2026). The app code is
  // in the message so a refusal says which app UMS took the client to be.
  if (!home && !noSchool && !(await appEnabledFor(db, person.id, appCode))) {
    throw refuse(fail(403, "app_not_enabled", `Your school has not switched this app (${appCode}) on`, { app: appCode }));
  }
  return { person, groupId, dataState, flow };
}

/**
 * Audits a refused POST /v1/context: ids and the error code only (no names,
 * emails or tokens). action = context.refused.<code>, via_app = the app code
 * UMS resolved, or the Keycloak client id when it resolved none.
 */
export async function auditContextRefusal(db, { err, accountId, appCode, clientId, person, groupId }) {
  const code = String(err?.code ?? "error").replace(/[^a-z0-9_]/gi, "").slice(0, 60) || "error";
  await audit(db, {
    actorAccount: accountId ?? null, actorPerson: person?.id ?? null, capacity: null,
    via: String(appCode ?? clientId ?? "").slice(0, 80) || null, groupId: groupId ?? person?.group_id ?? null,
    action: `context.refused.${code}`, targetType: "app",
    after: { code, status: err?.status ?? null, app: appCode ?? null, client: clientId ?? null },
    outcome: "refused",
  });
}
