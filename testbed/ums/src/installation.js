// Per-installation switches (Leroy, Dec 20 2026).
//
// UMS runs as several country-specific installations (Saudi Arabia today, the
// UK next). Where a company-wide GDPR design rule clashes with what one
// country's installation does, the rule gets an on/off switch here, set per
// installation in its environment (deploy/.env), never per school.
//
// UMS_INSTALLATION picks a preset ("sa" or "uk"); any single setting below
// can then be set on its own. Unset = the Saudi preset.
//
//   switch                     sa      uk     GDPR rule
//   admin connector            on      off    24 (MCP off on live data)
//   region checks              off     on     9 (hosting and backups in-region)
//     data region              SA      GB
//   school pilots              on      off    25 (a school is checked before it has pupils)
//
// The data region also gives the country (the default for new accounts, and what
// apps read as `country`) and the time zone of dates.
//
// The ways in are not in the environment at all (Leroy, Dec 27 2026): they
// start off in every country (PAGE_DEFAULTS), and only a site admin switches
// them on, at /admin/installation.
//
//   Guest                      no UMS account; apps read it from GET /v1/installation
//   Pupil                      GDPR rule 10 (pupils 13+ sign up alone)
//     youngest age             13 to 18
//   School pick-list           18 (self-signed-up pupils)
//   Pupil + Parent             7, 10 (under-13s via a parent)
//   Teacher                    pupils join by a teacher's class link, code or card
//   School                     schools sign up, invite staff and get accounts made
//   Teacher without a school   25: a teacher's own class of made-up names (src/noschool.js)
//
// Off stops new people coming in that way. Accounts already made keep working.
// Pupil (src/selfsignup.js) and Pupil + Parent (src/homeaccounts.js) open the
// sign-up wizard (src/wizard.js); Teacher and School are checked with
// requireFlow() where an account or a place is made.

const PRESETS = {
  sa: { adminConnector: true, regionChecks: false, dataRegion: "SA", schoolPilots: true },
  uk: { adminConnector: false, regionChecks: true, dataRegion: "GB", schoolPilots: false },
};

const TIME_ZONES = { SA: "Asia/Riyadh", GB: "Europe/London" };

/** Until a site admin saves the Installation page: nobody new comes in, any way. */
const PAGE_DEFAULTS = Object.freeze({ guest: false, selfSignup: false, minSignupAge: 13, parentHomeAccounts: false, schoolPickList: false, teacher: false, school: false, teacherNoSchool: false });

const fail = (msg) => { throw new Error(`Installation settings: ${msg}`); };

function onOff(env, key, fallback) {
  const v = env[key];
  if (v == null || v === "") return fallback;
  const s = String(v).trim().toLowerCase();
  if (["on", "true", "yes", "1"].includes(s)) return true;
  if (["off", "false", "no", "0"].includes(s)) return false;
  return fail(`${key} must be on or off (got "${v}")`);
}

function region(env, key, fallback) {
  const v = env[key];
  if (v == null || v === "") return fallback;
  const s = String(v).trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(s)) fail(`${key} must be a two-letter country code (got "${v}")`);
  return s;
}

/**
 * The settings for an environment (process.env by default). Throws on a
 * value it can't read, so a typo stops UMS starting instead of quietly
 * falling back to a preset.
 */
export function readInstallation(env = process.env) {
  const name = String(env.UMS_INSTALLATION || "sa").trim().toLowerCase();
  const p = PRESETS[name] ?? fail(`UMS_INSTALLATION must be one of ${Object.keys(PRESETS).join(", ")} (got "${env.UMS_INSTALLATION}")`);
  const dataRegion = region(env, "UMS_DATA_REGION", p.dataRegion);
  return Object.freeze({
    name,
    ...PAGE_DEFAULTS,
    adminConnector: onOff(env, "UMS_ADMIN_CONNECTOR", p.adminConnector),
    regionChecks: onOff(env, "UMS_REGION_CHECKS", p.regionChecks),
    dataRegion,
    timeZone: TIME_ZONES[dataRegion] ?? "UTC",
    schoolPilots: onOff(env, "UMS_SCHOOL_PILOTS", p.schoolPilots),
    // Nobody said which country this is: the Saudi preset runs, but apps are told
    // there is no country, so that a UK pupil never misses the notice (rule 35).
    countrySet: Boolean(env.UMS_INSTALLATION || env.UMS_DATA_REGION),
    // Where this installation's server and its backup copies are, as declared
    // by whoever set it up (deploy/.env). Checked against dataRegion below.
    hostingRegion: region(env, "UMS_HOSTING_REGION", ""),
    backupRegion: region(env, "UMS_BACKUP_REGION", ""),
    // The words at the left of every page's footer; "" = the default, which
    // names the data region (src/legal.js footerText()).
    footerText: String(env.UMS_FOOTER_TEXT ?? "").trim(),
  });
}

/**
 * Rule 9: with region checks on, the declared hosting and backup regions must
 * both be the data region. Returns the problems (empty = fine).
 */
export function regionProblems(inst) {
  if (!inst.regionChecks) return [];
  const out = [];
  if (inst.hostingRegion !== inst.dataRegion) {
    out.push(inst.hostingRegion
      ? `UMS_HOSTING_REGION is ${inst.hostingRegion}, but this installation's data must stay in ${inst.dataRegion}`
      : `UMS_HOSTING_REGION is not set (it must be ${inst.dataRegion})`);
  }
  if (inst.backupRegion !== inst.dataRegion) {
    out.push(inst.backupRegion
      ? `UMS_BACKUP_REGION is ${inst.backupRegion}, but backups must stay in ${inst.dataRegion}`
      : `UMS_BACKUP_REGION is not set (it must be ${inst.dataRegion})`);
  }
  return out;
}

/** Classes without a school (src/noschool.js), as apps read them. */
export const NO_SCHOOL_LIMITS = Object.freeze({ max_classes: 10, max_pupils: 40, unused_delete_days: 90 });

/** What apps may know (GET /v1/installation): the switches, no hosting details. */
export function publicView(inst) {
  return {
    installation: inst.name,
    // GDPR rule 35: apps show the "answers may not be monitored by humans" notice
    // in the UK and where no country is set (null).
    country: inst.countrySet ? inst.dataRegion : null,
    show_monitoring_notice: !inst.countrySet || inst.dataRegion === "GB",
    flows: { guest: inst.guest, pupil: inst.selfSignup, pupil_parent: inst.parentHomeAccounts, teacher: inst.teacher, school: inst.school, teacher_no_school: inst.teacherNoSchool },
    self_signup: { enabled: inst.selfSignup, min_age: inst.minSignupAge },
    parent_home_accounts: inst.parentHomeAccounts,
    school_pick_list: inst.schoolPickList,
    teacher_no_school: { enabled: inst.teacherNoSchool, ...NO_SCHOOL_LIMITS },
  };
}

/**
 * One row per switch: [name, value, .env settings, GDPR rule, editable]. The names
 * are the standard ones for the ways in (Leroy, Dec 27 2026): Guest, Pupil,
 * Pupil + Parent, Teacher, School; and Teacher without a school. `editable` = changed on the Installation page.
 */
export function describe(inst) {
  const on = (b) => (b ? "On" : "Off");
  return [
    ["Guest", on(inst.guest), "", "27", true],
    ["Pupil", inst.selfSignup ? `On, ${inst.minSignupAge} and over` : "Off", "", "10", true],
    ["Pupil + Parent", on(inst.parentHomeAccounts), "", "7, 10", true],
    ["School pick-list for Pupil accounts", on(inst.schoolPickList), "", "18", true],
    ["Teacher", on(inst.teacher), "", "", true],
    ["School", on(inst.school), "", "", true],
    ["Teacher without a school", on(inst.teacherNoSchool), "", "25", true],
    ["Admin connector (Claude) on this data", on(inst.adminConnector), "UMS_ADMIN_CONNECTOR", "24", false],
    ["Country", inst.countrySet ? inst.dataRegion : "Not set: apps show the UK sign-in notice", "UMS_INSTALLATION", "35", false],
    ["School pilots before a school is verified", on(inst.schoolPilots), "UMS_SCHOOL_PILOTS", "25", false],
    ["Hosting and backup region checks", inst.regionChecks
      ? `On: data region ${inst.dataRegion}, hosting ${inst.hostingRegion || "not set"}, backups ${inst.backupRegion || "not set"}` : "Off",
      "UMS_REGION_CHECKS, UMS_DATA_REGION, UMS_HOSTING_REGION, UMS_BACKUP_REGION", "9", false],
  ];
}

let fromEnv = readInstallation();
let current = fromEnv;
/** This installation's settings: the environment's, and what was saved on the Installation page. */
export const installation = () => current;
/** Today where the installation is, as YYYY-MM-DD. */
export const localToday = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: current.timeZone });

const FLOW_OFF = {
  teacher: "Joining with a class link, class code or pupil card is switched off for now. If you already have an account, sign in as usual.",
  school: "New school accounts are switched off for now. If you already have an account, sign in as usual.",
  teacherNoSchool: "New classes without a school are switched off for now. Classes that already exist still work.",
};
const FLOW_CODE = { teacherNoSchool: "teacher_no_school" };
/** Refuses a new person where their way in (teacher, school or teacherNoSchool) is switched off. */
export function requireFlow(flow) {
  if (!current[flow]) throw Object.assign(new Error(FLOW_OFF[flow]), { status: 403, code: `${FLOW_CODE[flow] ?? flow}_flow_off` });
}

/** What a site admin saved on the Installation page, or null if nobody has yet. */
export async function savedSettings(db) {
  return (await db.query(`select guest, self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, teacher, school, teacher_no_school, updated_at from installation_settings`)).rows[0] ?? null;
}

/** Reads the saved settings into installation(): at start (after the migrations) and after each save. */
export async function loadInstallation(db) {
  const s = await savedSettings(db);
  current = s ? Object.freeze({ ...fromEnv, guest: s.guest, teacher: s.teacher, school: s.school, selfSignup: s.self_signup, minSignupAge: s.self_signup_min_age,
    parentHomeAccounts: s.parent_home_accounts, schoolPickList: s.school_pick_list, teacherNoSchool: s.teacher_no_school }) : fromEnv;
  return current;
}

/** Saves the settings a site admin may change. Call loadInstallation() once it is committed. */
export async function saveSettings(db, v, accountId) {
  const bad = (message) => Object.assign(new Error(message), { status: 400, code: "bad_request" });
  for (const k of ["guest", "selfSignup", "parentHomeAccounts", "schoolPickList", "teacher", "school", "teacherNoSchool"]) if (typeof v[k] !== "boolean") throw bad(`${k} must be true or false`);
  if (!Number.isInteger(v.minSignupAge) || v.minSignupAge < 13 || v.minSignupAge > 18) throw bad("The youngest age for Pupil must be a whole number from 13 to 18");
  await db.query(
    `insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, guest, teacher, school, updated_by, teacher_no_school) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (only_row) do update set self_signup = excluded.self_signup, self_signup_min_age = excluded.self_signup_min_age,
       parent_home_accounts = excluded.parent_home_accounts, school_pick_list = excluded.school_pick_list,
       guest = excluded.guest, teacher = excluded.teacher, school = excluded.school, teacher_no_school = excluded.teacher_no_school, updated_by = excluded.updated_by, updated_at = now()`,
    [v.selfSignup, v.minSignupAge, v.parentHomeAccounts, v.schoolPickList, v.guest, v.teacher, v.school, accountId, v.teacherNoSchool]);
}

/** Tests only: run with other settings. Returns the ones it replaced. */
export function _setInstallation(env) { const was = current; current = fromEnv = typeof env === "object" && env.name ? env : readInstallation(env); return was; }
