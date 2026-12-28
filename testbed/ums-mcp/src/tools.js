// The admin tools. Each one is a thin call to the UMS admin API; UMS does the
// permission check, the audit row and the redaction.
import { z } from "zod";

const id = (what) => z.string().uuid().describe(`${what} id (uuid)`);
const ROLEKEY = z.string().regex(/^(school_admin|teacher|year_leader|technician|librarian|pupil|custom_[a-z0-9_]{1,40})$/).describe("A role key: a standard role, or a school's own (custom_...) from list_school_roles");
const page = {
  limit: z.number().int().min(1).max(200).optional().describe("Max rows, default 50"),
  offset: z.number().int().min(0).optional().describe("Rows to skip, for paging"),
};
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const err = (e) => ({ content: [{ type: "text", text: e.message }], isError: true });

export function registerTools(server, ums) {
  const tool = (name, title, description, inputSchema, annotations, run) =>
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations } }, async (args) => {
      try {
        return ok(await run(args ?? {}));
      } catch (e) {
        return err(e);
      }
    });

  // --- overview, groups, schools ---------------------------------------------

  tool("ums_overview", "UMS overview",
    "Counts across UMS: groups by kind, schools by verification, active people and memberships by role, pending approvals, classes, subscriptions by plan, activity in the last 7 days.",
    {}, READ, () => ums("GET", "/overview"));

  tool("list_groups", "List groups",
    "Tenant groups (organisation, school, solo_teacher, personal) with counts and current plan. Solo teacher and personal groups are leftovers from before Dec 5, 2026 (schools only; removed by scripts/cleanup-unverified.js) and are shown by label and owner's short name.",
    { kind: z.enum(["organisation", "school", "solo_teacher", "personal"]).optional(),
      status: z.enum(["active", "cancelled", "pending_deletion", "deleted"]).optional(),
      search: z.string().max(100).optional().describe("Part of an organisation or school group name"), ...page },
    READ, (a) => ums("GET", "/groups", { query: { kind: a.kind, status: a.status, q: a.search, limit: a.limit, offset: a.offset } }));

  tool("get_group", "Get a group", "One group: its schools with member counts, group admins (short names) and recent subscriptions.",
    { group_id: id("Group") }, READ, (a) => ums("GET", `/groups/${a.group_id}`));

  tool("list_schools", "List schools",
    "Schools (not solo teachers' personal ones) with verification state, pilot, data agreement state, website, email domain and member counts. Use verification=unverified to see schools waiting for approval. Archived schools are left out unless status is archived or all.",
    { verification: z.enum(["unverified", "verified", "rejected"]).optional(), group_id: id("Group").optional(),
      status: z.enum(["active", "archived", "all"]).optional().describe("Default active: archived schools are hidden"),
      search: z.string().max(100).optional().describe("Part of the school name, or the start of its short code"), ...page },
    READ, (a) => ums("GET", "/schools", { query: { verification: a.verification, group_id: a.group_id, status: a.status, q: a.search, limit: a.limit, offset: a.offset } }));

  tool("get_school", "Get a school",
    "One school: verification details, pilot, data agreement state and history, switched-on apps, staff invitations (masked emails) and its school admins (short names).",
    { school_id: id("School") }, READ, (a) => ums("GET", `/schools/${a.school_id}`));

  tool("create_school", "Create a school",
    "Creates a school, unverified, with email and pupil PIN sign-in on. Without group_id it is a standalone school in a new group of its own on the free plan; with group_id it joins that organisation.",
    { name: z.string().min(2).max(200), short_code: z.string().regex(/^[a-z0-9-]{3,30}$/).describe("Lowercase code used in pupil logins, e.g. alnoor-riyadh"),
      country_code: z.string().length(2).describe("ISO country, e.g. SA"), website: z.string().max(300).optional(),
      email_domain: z.string().max(200).optional().describe("The school's own email domain, e.g. alnoor.edu.sa"),
      city: z.string().max(100).optional(), group_id: id("Existing organisation group").optional() },
    WRITE, (a) => ums("POST", "/schools", { body: a }));

  tool("set_school_verification", "Verify or reject a school",
    "Records the manual school check. 'verified' needs a website, the school's email domain and a confirmed address on it (update_school, send_school_email_check). decision: verified, rejected, or unverified to undo. The note is kept in UMS.",
    { school_id: id("School"), decision: z.enum(["verified", "rejected", "unverified"]), note: z.string().max(500).optional() },
    WRITE, (a) => ums("POST", `/schools/${a.school_id}/verification`, { body: { decision: a.decision, note: a.note } }));

  tool("update_school", "Set a school's website and email domain",
    "Sets the website and the school's own email domain, which the verification check needs. Changing the domain clears an earlier email confirmation.",
    { school_id: id("School"), website: z.string().max(300).optional().describe("Full URL, e.g. https://alnoor.edu.sa"),
      email_domain: z.string().max(200).optional().describe("e.g. alnoor.edu.sa") },
    WRITE, ({ school_id, ...body }) => ums("PATCH", `/schools/${school_id}`, { body }));

  tool("send_school_email_check", "Send the school email check",
    "Verification step: emails a confirm link to an address on the school's own email domain. When the school presses Confirm, the school shows school_email_confirmed. set_school_verification 'verified' needs a website, the email domain and this confirmation. Without UMS email settings the result has confirm_url to send yourself. The address is shown masked.",
    { school_id: id("School"), email: z.string().email().max(254).describe("An address on the school's own domain") },
    WRITE, ({ school_id, email }) => ums("POST", `/schools/${school_id}/email-check`, { body: { email } }));

  tool("set_school_rollout", "Set a school to pilot or school-wide",
    "pilot: the whole school (all classes) works as normal while the pilot runs (up to and including pilot_until), even if the school is not verified yet and no data agreement is recorded. After pilot_until the school needs verification and a data agreement, as school_wide does. school_wide: needs verification and a data agreement.",
    { school_id: id("School"), rollout: z.enum(["pilot", "school_wide"]),
      pilot_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last day of the pilot, e.g. 2027-06-30. Leave out for a pilot with no end date.") },
    WRITE, ({ school_id, ...body }) => ums("PUT", `/schools/${school_id}/rollout`, { body }));

  tool("archive_school", "Archive a school",
    "For a school that has left, or a test school no longer needed. Disables its classes, suspends its staff and pupil memberships (nobody can use or join it; apps refuse its people with school_archived) and hides it from list_schools. "
    + "People also in another school keep that school. Nothing is deleted, logins are not switched off, and the data agreement is not changed (end it separately to start the 12 months read-only then deletion). "
    + "Without confirm it only previews (classes, members by role, logins left with no other school) and changes nothing: always preview, show the user, and get their yes before sending confirm: true. Undo with unarchive_school.",
    { school_id: id("School"), confirm: z.boolean().optional().describe("true to archive; leave out to preview"),
      note: z.string().max(300).optional().describe("Why, shown on the school's site admin page") },
    DESTRUCTIVE, (a) => a.confirm === true
      ? ums("POST", `/schools/${a.school_id}/archive`, { body: { confirm: true, note: a.note } })
      : ums("GET", `/schools/${a.school_id}/archive`));

  tool("unarchive_school", "Unarchive a school",
    "Puts an archived school back: the classes and memberships the archive switched off come back (ones disabled, suspended or ended for another reason stay as they are). Confirm with the user first.",
    { school_id: id("School") }, WRITE, (a) => ums("POST", `/schools/${a.school_id}/unarchive`));

  // --- school data agreements ------------------------------------------------------

  tool("list_school_agreements", "School data agreements",
    "A school group's data agreements: state (active, none, read_only, expired), read-only end date, and each agreement's version, interim flag, signer role and short name, signed and ended dates. Without an active agreement, pupils can't use the apps.",
    { group_id: id("School group") }, READ, (a) => ums("GET", `/groups/${a.group_id}/agreements`));

  tool("record_school_agreement", "Record a school data agreement",
    "Records a data agreement the school signed elsewhere (on paper, or an interim one while the real text is not written). signer_person_id is a person in the group (e.g. its school admin); no names are sent. Version defaults to the current one; a placeholder version is marked interim. A new agreement replaces the one in force and restores a read-only school.",
    { group_id: id("School group"), signer_person_id: id("Signer person"), signer_role: z.string().min(1).max(80).describe("e.g. Principal"),
      version: z.string().max(60).optional(), signed_at: z.string().optional().describe("ISO date; default now"),
      interim: z.boolean().optional(), note: z.string().max(500).optional() },
    WRITE, ({ group_id, ...body }) => ums("POST", `/groups/${group_id}/agreements`, { body }));

  tool("end_school_agreement", "End a school data agreement",
    "Ends the school's agreement now. Its data becomes read-only for 12 months (sign-in and exports only), then is deleted. A new agreement in that time restores everything. Confirm with the user first.",
    { group_id: id("School group"), reason: z.string().min(3).max(300) },
    DESTRUCTIVE, ({ group_id, reason }) => ums("POST", `/groups/${group_id}/agreements/end`, { body: { reason } }));

  // --- approved apps ----------------------------------------------------------------

  tool("list_apps", "List apps", "Every app: data mode, approved for schools, purpose, data used, and how many schools have it on.",
    {}, READ, () => ums("GET", "/apps"));

  tool("set_app_approval", "Approve an app for schools",
    "Puts an app on (or takes it off) the approved list schools choose from, with its purpose and the data it uses (shown on the school's downloadable list). Can also change its name, Keycloak client id and return URL prefixes, whether pupil sign-up is free or paid, and (only where this installation has Pupil or Pupil + Parent on) whether it takes accounts made at home, and whether it takes the classes of teachers without a school (made-up names, no school).",
    { app_code: z.string().max(50), approved: z.boolean().optional(), self_signup: z.boolean().optional(), no_school_classes: z.boolean().optional(), purpose: z.string().max(500).optional(), data_used: z.string().max(1000).optional(),
      name: z.string().max(80).optional(), keycloak_client_id: z.string().max(80).optional(), return_urls: z.array(z.string().url().max(200)).max(10).optional(),
      pupil_signup: z.enum(["free", "paid"]).optional().describe("Whether pupils sign up free, or it is paid for by a parent or the school (never by a pupil)") },
    WRITE, ({ app_code, ...body }) => ums("PUT", `/apps/${encodeURIComponent(app_code)}`, { body }));

  tool("add_app", "Add an app",
    "Adds an app that signs people in through UMS with its own Keycloak client (made first in the mrsalih realm). keycloak_client_id defaults to the app code; return_url is the app's address that UMS may send people back to after sign-up. Not approved unless approved is true (then purpose and data_used are needed). Schools then switch it on.",
    { code: z.string().min(2).max(40), name: z.string().max(80), keycloak_client_id: z.string().max(80).optional(), return_url: z.string().url().max(200).optional(),
      purpose: z.string().max(500).optional(), data_used: z.string().max(1000).optional(), approved: z.boolean().optional(),
      pupil_signup: z.enum(["free", "paid"]).optional().describe("free (default) or paid: paid is bought by a parent or the school, never by a pupil") },
    WRITE, (body) => ums("POST", "/apps", { body }));

  tool("list_school_apps", "A school's apps", "The approved apps and whether each is switched on at this school.",
    { school_id: id("School") }, READ, (a) => ums("GET", `/schools/${a.school_id}/apps`));

  tool("set_school_app", "Switch an app on or off at a school",
    "Normally the school admin does this. Teachers and pupils of the school only get into apps that are switched on.",
    { school_id: id("School"), app_code: z.string().max(50), enabled: z.boolean() },
    WRITE, ({ school_id, app_code, enabled }) => ums("PUT", `/schools/${school_id}/apps/${encodeURIComponent(app_code)}`, { body: { enabled } }));

  tool("list_licensed_classes", "Classes each app licence covers at a school",
    "For every app switched on at the school: the class limit (null = no cap; e.g. Materials Shop School Licence: 20), whether the school has chosen, the chosen class ids, and the school's active classes (id, name, code). Not chosen = the app's own default (usually every class).",
    { school_id: id("School") }, READ, (a) => ums("GET", `/schools/${a.school_id}/licensed-classes`));

  tool("set_licensed_classes", "Choose the classes an app licence covers",
    "Normally the school admin does this on UMS's school page. Sets exactly which classes the app covers at the school (at most the plan's limit, when it has one). class_ids null clears the choice, and the app goes back to its own default.",
    { school_id: id("School"), app_code: z.string().max(50), class_ids: z.array(z.string().uuid()).max(500).nullable() },
    WRITE, ({ school_id, app_code, class_ids }) => ums("PUT", `/schools/${school_id}/licensed-classes/${encodeURIComponent(app_code)}`, { body: { class_ids } }));

  // --- roles per school (Leroy, Dec 14-15 2026) ------------------------------------

  tool("list_school_roles", "Roles a school has",
    "Every role at the school: the standard ones (school_admin, teacher, technician, librarian, pupil) and any the school added (key custom_...), each with the school's name for it (label), whether it is archived, and how many active people have it. Only roles in use (not archived) can be given there: by add_membership, invite_to_school, class joins and apps. school_admin is never archived.",
    { school_id: id("School") }, READ, (a) => ums("GET", `/schools/${a.school_id}/roles`));

  tool("add_school_role", "Add a role at a school",
    "Adds a role of the school's own, e.g. 'Exams officer'. It is a staff role with no classes (like technician) with a new key custom_<name>; apps see it in the token as { r: key, school, name } and decide what it may do. The name must not match another role's name at the school. Confirm with the user first.",
    { school_id: id("School"), label: z.string().min(1).max(60).describe("The role's name, as people at the school will see it") },
    WRITE, (a) => ums("POST", `/schools/${a.school_id}/roles`, { body: { label: a.label } }));

  tool("rename_school_role", "Rename a role at a school",
    "Changes the name a school shows for one of its roles. The key, and so what apps see in the token, never changes. An empty label puts a standard role back to its standard name. Confirm with the user first.",
    { school_id: id("School"), role: ROLEKEY, label: z.string().max(60) },
    WRITE, (a) => ums("PATCH", `/schools/${a.school_id}/roles/${encodeURIComponent(a.role)}`, { body: { label: a.label } }));

  tool("archive_school_role", "Archive a role at a school",
    "Archives one role: everyone at the school who has it loses it (membership ends, they leave the classes it gave them; login and other roles stay) and open invitations for it are withdrawn. "
    + "Without confirm it only previews (memberships ended, invitations withdrawn) and changes nothing: always preview, show the user, and get their yes before sending confirm: true. school_admin can't be archived. Undo with restore_school_role (which gives the role back to no one).",
    { school_id: id("School"), role: ROLEKEY, confirm: z.boolean().optional().describe("true to archive; leave out to preview") },
    DESTRUCTIVE, (a) => ums("POST", `/schools/${a.school_id}/roles/${encodeURIComponent(a.role)}/archive`, { body: { confirm: a.confirm === true } }));

  tool("restore_school_role", "Restore an archived role at a school",
    "Puts an archived role back in use at the school. Nobody gets it back automatically. Confirm with the user first.",
    { school_id: id("School"), role: ROLEKEY }, WRITE, (a) => ums("POST", `/schools/${a.school_id}/roles/${encodeURIComponent(a.role)}/restore`));

  tool("set_school_roles", "Set which roles a school uses",
    "Sets the full list of the school's roles in use (school_admin is always kept): roles left out are archived (as archive_school_role: everyone loses them), archived roles listed are restored. "
    + "Without confirm it only previews when a role would be archived and changes nothing: always preview, show the user, and get their yes before sending confirm: true.",
    { school_id: id("School"), roles: z.array(ROLEKEY).max(60),
      confirm: z.boolean().optional().describe("true to save a list that archives roles; leave out to preview") },
    DESTRUCTIVE, (a) => ums("PUT", `/schools/${a.school_id}/roles`, { body: { roles: a.roles, confirm: a.confirm === true } }));

  // --- pupil data access rules (Leroy, Dec 17 2026) ----------------------------------

  const ACTIONS = z.array(z.enum(["create", "read", "update", "delete"])).min(1).max(4);
  const GROUP = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).describe("A field group key, e.g. basic, academic, sensitive. additional stands for the school's own additional fields: use it only in app scopes, not in rules or set_field_group");
  const SCOPES = z.array(z.object({ field_group: GROUP, actions: ACTIONS })).max(40);

  tool("get_access_rules", "A school's pupil data access rules",
    "The school's access rules switch (off = today's behaviour, shadow = UMS logs where the rules would differ but answers as today, on = rules apply), the pupil fields UMS holds, the school's field groups and their fields, its rules (role + reach own_classes/year_group/school + field group + actions; deny by default), and for each app the scopes it asked for, what the school approved, and whether a request is waiting. A school's additional fields, and who may see and change them, are managed by its school admin on the school page, not here.",
    { school_id: id("School") }, READ, (a) => ums("GET", `/schools/${a.school_id}/access`));

  tool("set_access_mode", "Switch a school's access rules off, shadow or on",
    "off = today's behaviour; shadow = UMS works out the new answer and logs only ids and field names where it differs, still answering as today; on = apps get only what the rules and the school's approval for the app allow, other fields come back as \"restricted\". Confirm with the user first.",
    { school_id: id("School"), mode: z.enum(["off", "shadow", "on"]) },
    WRITE, (a) => ums("PUT", `/schools/${a.school_id}/access/mode`, { body: { mode: a.mode } }));

  tool("set_access_rules", "Replace a school's access rules",
    "Replaces ALL the school's rules with the list given (read get_access_rules first and send the whole list back with your change). Each rule: a role the school has, reach (own_classes = pupils in classes the person is in; year_group = pupils in the years the person leads, for the year_leader role only; school = every pupil there), a field group, and actions. Several rules for one person add together. An empty list means nobody gets any pupil fields once the school is on. Confirm with the user first.",
    { school_id: id("School"), rules: z.array(z.object({ role: ROLEKEY, reach: z.enum(["own_classes", "year_group", "school"]), field_group: GROUP, actions: ACTIONS })).max(200) },
    WRITE, (a) => ums("PUT", `/schools/${a.school_id}/access/rules`, { body: { rules: a.rules } }));

  tool("set_field_group", "Create or change a school's field group",
    "Sets which pupil fields are in one of the school's field groups (creates it if new, label needed then). A field in no group can't be reached by any rule. Confirm with the user first.",
    { school_id: id("School"), key: GROUP, label: z.string().max(60).optional(), fields: z.array(z.string()).max(100).describe("Pupil field keys from get_access_rules") },
    WRITE, (a) => ums("PUT", `/schools/${a.school_id}/access/field-groups/${a.key}`, { body: { label: a.label, fields: a.fields } }));

  tool("remove_field_group", "Remove a school's own field group",
    "Removes a field group the school added, with the rules and app approvals that name it. The standard groups (basic, academic, sign_in, identity, sensitive, additional) can't be removed. Confirm with the user first.",
    { school_id: id("School"), key: GROUP }, DESTRUCTIVE, (a) => ums("DELETE", `/schools/${a.school_id}/access/field-groups/${a.key}`));

  tool("set_app_scopes", "Set the scopes an app asks for",
    "Replaces what an app asks schools for: field groups and actions. Approvals already given stay as they were; anything new waits for each school's approval (approve_app_scopes). Confirm with the user first.",
    { app: z.string().min(1).max(60).describe("App code from list_apps"), scopes: SCOPES },
    WRITE, (a) => ums("PUT", `/apps/${encodeURIComponent(a.app)}/scopes`, { body: { scopes: a.scopes } }));

  tool("approve_app_scopes", "Approve an app's scopes for a school",
    "Replaces what the school has approved for an app (never more than the app asked for). Once the school is on, the app gets only the overlap of the signed-in person's rules and this approval. The school admin normally decides this; confirm with the user first.",
    { school_id: id("School"), app: z.string().min(1).max(60), scopes: SCOPES },
    WRITE, (a) => ums("PUT", `/schools/${a.school_id}/access/apps/${encodeURIComponent(a.app)}`, { body: { scopes: a.scopes } }));

  // --- staff invitations ----------------------------------------------------------

  tool("invite_to_school", "Invite staff to a school",
    "Invites someone by email to join a VERIFIED school as a teacher (default), school_admin, technician, librarian or one of the school's own staff roles: only a role the school uses (list_school_roles). This is the only way new staff accounts are made (no public teacher sign-up). They follow the link, sign up or sign in with that email, and become active staff at the school. UMS emails the link when it has email settings; otherwise the result has invite_url for you to send. The email is shown masked in results.",
    { school_id: id("School"), email: z.string().email().max(254), role: ROLEKEY.optional() },
    WRITE, (a) => ums("POST", "/invitations", { body: a }));

  tool("list_school_invitations", "List a school's staff invitations",
    "Staff invitations for one school, newest first, with masked emails and status (open, accepted, expired, revoked).",
    { school_id: id("School") }, READ, (a) => ums("GET", "/invitations", { query: a }));

  tool("revoke_invitation", "Withdraw an invitation", "Stops an open invitation link from working.",
    { invitation_id: id("Invitation") }, DESTRUCTIVE, (a) => ums("POST", `/invitations/${a.invitation_id}/revoke`));

  // --- classes ---------------------------------------------------------------

  tool("list_classes", "List classes", "Classes in a school or group, with teacher and pupil counts. Send school_id or group_id.",
    { school_id: id("School").optional(), group_id: id("Group").optional(), status: z.enum(["active", "archived"]).optional(), ...page },
    READ, (a) => ums("GET", "/classes", { query: a }));

  tool("create_class", "Create a class", "Creates a class in a verified school.",
    { school_id: id("School"), name: z.string().min(1).max(200), code: z.string().max(50).optional(), subject: z.string().max(100).optional(),
      year_group: z.number().int().min(0).max(14).optional(), academic_year: z.number().int().min(2000).max(2100).optional() },
    WRITE, (a) => ums("POST", "/classes", { body: a }));

  tool("update_class", "Update a class", "Renames, recodes, or archives/unarchives a class. Only the fields sent change.",
    { class_id: id("Class"), name: z.string().min(1).max(200).optional(), code: z.string().max(50).optional(), subject: z.string().max(100).optional(),
      year_group: z.number().int().min(0).max(14).optional(), academic_year: z.number().int().min(2000).max(2100).optional(),
      status: z.enum(["active", "archived"]).optional() },
    WRITE, ({ class_id, ...body }) => ums("PATCH", `/classes/${class_id}`, { body }));

  tool("add_class_member", "Add a person to a class",
    "Puts a person in a class as teacher or pupil. They must already be an active teacher or pupil at the class's school.",
    { class_id: id("Class"), person_id: id("Person"), role: z.enum(["teacher", "pupil"]) },
    WRITE, (a) => ums("POST", `/classes/${a.class_id}/members`, { body: { person_id: a.person_id, role: a.role } }));

  tool("import_class_members", "Import pupils from another class",
    "Copies the pupils (and, if asked, teachers) of one class into another class of the same school. With preview true (the default) it only shows who would be added and how many are skipped; confirm with the user, then call again with preview false. Skips people already in the class and people no longer at the school in that role.",
    { class_id: id("Class to import into"), from_class_id: id("Class to import from"),
      roles: z.array(z.enum(["pupil", "teacher"])).optional().describe("Default [\"pupil\"]"),
      preview: z.boolean().optional().describe("Default true: show who would be added, change nothing") },
    WRITE, (a) => a.preview === false
      ? ums("POST", `/classes/${a.class_id}/import`, { body: { from_class_id: a.from_class_id, roles: a.roles ?? ["pupil"] } })
      : ums("GET", `/classes/${a.class_id}/import`, { query: { from_class_id: a.from_class_id, roles: (a.roles ?? ["pupil"]).join(",") } }));

  tool("remove_class_member", "Remove a person from a class", "Marks a person as having left a class. Their history is kept.",
    { class_id: id("Class"), person_id: id("Person"), role: z.enum(["teacher", "pupil"]) },
    DESTRUCTIVE, (a) => ums("DELETE", `/classes/${a.class_id}/members/${a.person_id}`, { query: { role: a.role } }));

  // --- people, memberships, accounts -----------------------------------------

  tool("list_people", "List people",
    "People in a group, school or class, or across UMS by 2+ letters of a first name, as person_id + short name, with memberships, sign-in kind (email or pin) and guardian counts.",
    { group_id: id("Group").optional(), school_id: id("School").optional(), class_id: id("Class").optional(),
      role: z.union([ROLEKEY, z.literal("guardian")]).optional(),
      status: z.enum(["active", "left", "pending_deletion"]).optional(),
      first_name: z.string().max(60).optional().describe("Start of a first name"), ...page },
    READ, (a) => ums("GET", "/people", { query: a }));

  tool("get_person", "Get a person",
    "One person: short name, status, account id and status, memberships (with membership ids), classes, guardians and children.",
    { person_id: id("Person") }, READ, (a) => ums("GET", `/people/${a.person_id}`));

  tool("list_memberships", "List memberships",
    "School memberships by status, default pending: teachers and others waiting for approval.",
    { status: z.enum(["pending", "invited", "active", "suspended", "left", "rejected"]).optional(), school_id: id("School").optional(),
      role: ROLEKEY.optional(), ...page },
    READ, (a) => ums("GET", "/memberships", { query: a }));

  tool("change_membership", "Approve, reject, suspend or end a membership",
    "approve (pending -> active), reject, suspend, reinstate (suspended -> active), or end (leaves the school and its classes).",
    { membership_id: id("Membership"), action: z.enum(["approve", "reject", "suspend", "reinstate", "end"]) },
    DESTRUCTIVE, (a) => ums("POST", `/memberships/${a.membership_id}/status`, { body: { action: a.action } }));

  tool("add_membership", "Add a person to a school",
    "Gives an existing person in the school's group an active role at the school. The school must be verified, and use that role (list_school_roles).",
    { person_id: id("Person"), school_id: id("School"), role: ROLEKEY },
    WRITE, (a) => ums("POST", "/memberships", { body: a }));

  tool("set_account_status", "Suspend or reactivate a login",
    "Suspends (or reactivates) an account in UMS and Keycloak, which blocks sign-in to every app and group. Get account_id from get_person.",
    { account_id: id("Account"), status: z.enum(["active", "suspended"]) },
    DESTRUCTIVE, (a) => ums("POST", `/accounts/${a.account_id}/status`, { body: { status: a.status } }));

  tool("remove_person", "Remove a person (duplicates and mistakes)",
    "Removes one person (pupil, teacher or any role): their memberships, class places, group roles, guardian links and activity. "
    + "Their solo teacher or personal group goes too if nobody else is in it. Their login is deleted only if it has no other person; "
    + "otherwise it is left alone. Refuses if their group has billing history or a licence, if they are the only owner of a group with other people, "
    + "or if the login is a platform admin's. Without confirm it only previews and changes nothing: always preview, show the user, and get their yes "
    + "before sending confirm: true. For real people who leave, end their membership instead (they get the 90-day retention). "
    + "For a rights request to delete (GDPR rule 21) send reason rights_request: apps that may hold a copy are told to delete it through the archived and removed feed.",
    { person_id: id("Person"), confirm: z.boolean().optional().describe("true to remove; leave out to preview"),
      reason: z.enum(["mistake", "rights_request"]).optional().describe("mistake (default): a duplicate or test; rights_request: the person or their school asked for deletion") },
    DESTRUCTIVE, (a) => a.confirm === true
      ? ums("POST", `/people/${a.person_id}/remove`, { body: { confirm: true, reason: a.reason ?? "mistake" } })
      : ums("GET", `/people/${a.person_id}/removal`));

  tool("person_rights", "What UMS holds about one person (rights requests)",
    "For a rights request (GDPR rule 21): counts of what UMS holds about one person (school roles, class places, guardian links, activity, "
    + "pupil fields, accepted terms, audit rows), the apps that may hold a copy, and how to export, correct or delete. No names, emails or usernames.",
    { person_id: id("Person") }, READ, (a) => ums("GET", `/people/${a.person_id}/rights`));

  tool("send_data_link", "Email a person a link to their data",
    "For a rights request to see one's data: emails the person's own login address a link to sign in and download their data. The email holds no data. "
    + "Refuses a login with no email (pupils with a username or card: their school admin exports it) or one that is switched off. Confirm with the user first.",
    { person_id: id("Person") }, WRITE, (a) => ums("POST", `/people/${a.person_id}/data-link`, { body: {} }));

  tool("retention_status", "Retention jobs: what is due",
    "GDPR rule 13: what each retention job (activity 2 years, audit 6 years, leavers 90 days, inactive logins 2 years + 90 days, billing and agreements 6 years) "
    + "would delete now, whether the jobs only preview or delete, and the last runs. Counts only.",
    {}, READ, () => ums("GET", "/retention"));

  tool("reset_password", "Reset a person's password",
    "Password help for one person's login. method email: UMS's sign-in service emails them a link to choose a new password (logins with an email only); "
    + "their old password works until they do. method set: sets the password you give (8 to 128 characters, not the login itself); "
    + "temporary (default true) makes them choose their own at their next sign-in. Pupil-card PINs can't be reset here (site admin pages only). "
    + "Refuses the caller's own login, a login that is not active, and setting a site admin's password. "
    + "The result names the person as id and short name only; it never shows the login or the password. Confirm the person with the user first.",
    { person_id: id("Person"), method: z.enum(["email", "set"]),
      password: z.string().min(8).max(128).optional().describe("The new password, for method set"),
      temporary: z.boolean().optional().describe("For method set: true (default) makes them choose a new one at next sign-in") },
    DESTRUCTIVE, ({ person_id, ...body }) => ums("POST", `/people/${person_id}/password`, { body }));

  // --- guardians -------------------------------------------------------------

  tool("list_guardianships", "List guardianships", "Guardian-pupil links in a group or for one person, as ids and short names.",
    { group_id: id("Group").optional(), person_id: id("Guardian or pupil person").optional(),
      status: z.enum(["pending", "active", "revoked"]).optional(), ...page },
    READ, (a) => ums("GET", "/guardianships", { query: a }));

  tool("link_guardian", "Link a guardian to a pupil",
    "Makes an existing person the guardian of a pupil in the same group, active at once.",
    { guardian_person_id: id("Guardian person"), pupil_person_id: id("Pupil person"), relationship: z.enum(["mother", "father", "guardian", "other"]) },
    WRITE, (a) => ums("POST", "/guardianships", { body: a }));

  tool("set_guardianship_status", "Confirm or revoke a guardianship", "status active confirms it; revoked ends the guardian's access to the pupil.",
    { guardianship_id: id("Guardianship"), status: z.enum(["active", "revoked"]) },
    DESTRUCTIVE, (a) => ums("POST", `/guardianships/${a.guardianship_id}/status`, { body: { status: a.status } }));

  // --- plans -----------------------------------------------------------------

  tool("list_plans", "List plans", "Plans and their per-app features.", {}, READ, () => ums("GET", "/plans"));

  tool("set_group_plan", "Change a group's plan",
    "Ends the group's current subscription for the same app as the plan (or its base plan, for an all-apps plan like free) and starts one on the given plan. Entitlements are per group and app.",
    { group_id: id("Group"), plan_code: z.string().max(50), ends_at: z.string().optional().describe("ISO date, optional end"),
      billing_ref: z.string().max(200).optional(),
      force: z.boolean().optional().describe("Needed to replace a plan the group pays for in Paddle. Does not cancel Paddle billing.") },
    WRITE, ({ group_id, ...body }) => ums("PUT", `/groups/${group_id}/subscription`, { body }));

  tool("list_billing_prices", "List Paddle prices",
    "Which Paddle price ids buy which UMS plan, for this server's Paddle environment (sandbox or production).",
    {}, READ, () => ums("GET", "/billing/prices"));

  tool("set_billing_price", "Map a Paddle price to a plan",
    "Says which paid UMS plan a Paddle price (pri_...) buys, so checkout can offer it and webhooks can apply it. active: false stops offering it.",
    { price_id: z.string().regex(/^pri_[a-z0-9]+$/).describe("Paddle price id"), plan_code: z.string().max(50),
      label: z.string().max(100).optional().describe("e.g. Annual"), active: z.boolean().optional() },
    WRITE, ({ price_id, ...body }) => ums("PUT", `/billing/prices/${price_id}`, { body }));

  tool("billing_events", "Billing events",
    "Trial and paid-plan counts, and recent Paddle webhooks with what UMS did with each (applied, ignored, stale, unmatched, error). Ids and statuses only.",
    { group_id: id("Group").optional(), outcome: z.enum(["applied", "ignored", "stale", "unmatched", "error"]).optional(), ...page },
    READ, (a) => ums("GET", "/billing/events", { query: a }));

  // --- activity, audit, migrations -------------------------------------------

  tool("activity_summary", "Activity summary",
    "Counts of app activity (logins, starts, completions, scores) for all of UMS or one group, school or class: totals, by type, by app, by day, distinct people, average score. Default: last 30 days.",
    { group_id: id("Group").optional(), school_id: id("School").optional(), class_id: id("Class").optional(),
      from: z.string().optional().describe("ISO date"), to: z.string().optional().describe("ISO date") },
    READ, (a) => ums("GET", "/activity/summary", { query: a }));

  tool("audit_log", "Audit log",
    "Recent audit entries (newest first): when, actor ids, capacity, app, action, target, outcome, and any warning sign (flag warn, or high = alerted at once, with the reason). Admin reads are hidden unless include_reads is true or they are flagged. flag=any lists only warning signs. Change details stay in UMS.",
    { group_id: id("Group").optional(), action: z.string().max(100).optional().describe("Action prefix, e.g. admin.school"),
      actor_account_id: id("Actor account").optional(), target_id: z.string().uuid().optional(), since: z.string().optional(),
      outcome: z.enum(["ok", "refused", "error"]).optional(), include_reads: z.boolean().optional(),
      flag: z.enum(["any", "warn", "high"]).optional().describe("Only warning signs: any, warn or high"), ...page },
    READ, (a) => ums("GET", "/audit", { query: a }));

  tool("migration_status", "Migration status",
    "Applied UMS schema migrations and recent DINO import runs (counts and warning counts). Running an import is done on the server, not from here.",
    {}, READ, () => ums("GET", "/migrations"));
}
