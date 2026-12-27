// Per-installation switches (Leroy, Dec 20 2026).
//
// UMS runs as several country-specific installations (Saudi Arabia today, the
// UK next). Where a company-wide GDPR design rule clashes with what one
// country's installation does, the rule gets an on/off switch here, set per
// installation in its environment (deploy/.env), never per school.
//
// UMS_INSTALLATION picks a preset ("sa" or "uk"); any single setting below
// can then be set on its own. Unset = the Saudi preset, which is exactly what
// UMS did before the switches existed (schools only, connector on).
//
// Four of them (Pupil and its minimum age, Pupil + Parent, the school pick-list)
// can also be changed by a site admin at /admin/installation (Leroy, Dec 27
// 2026). Once saved there, the saved values win over the environment; until
// then the environment decides. The rest protect the data itself and are only
// ever read from the environment.
//
//   switch                     sa      uk     GDPR rule
//   Pupil (13+)                off     on     10 (pupils 13+ sign up alone)
//     minimum age              13      13     10
//   Pupil + Parent             off     on     7, 10 (under-13s via a parent)
//   school pick-list           off     on     18 (self-signed-up pupils)
//   admin connector            on      off    24 (MCP off on live data)
//   region checks              off     on     9 (hosting and backups in-region)
//     data region              SA      GB
//
// Self sign-up (src/selfsignup.js) and parent home accounts (src/homeaccounts.js)
// open the sign-up wizard (src/wizard.js) and stay closed where their switch is off.

const PRESETS = {
  sa: {
    selfSignup: false, minSignupAge: 13, parentHomeAccounts: false, schoolPickList: false,
    adminConnector: true, regionChecks: false, dataRegion: "SA",
  },
  uk: {
    selfSignup: true, minSignupAge: 13, parentHomeAccounts: true, schoolPickList: true,
    adminConnector: false, regionChecks: true, dataRegion: "GB",
  },
};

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
  let minSignupAge = p.minSignupAge;
  if (env.UMS_SELF_SIGNUP_MIN_AGE != null && env.UMS_SELF_SIGNUP_MIN_AGE !== "") {
    minSignupAge = Number(env.UMS_SELF_SIGNUP_MIN_AGE);
    if (!Number.isInteger(minSignupAge) || minSignupAge < 13 || minSignupAge > 18) fail("UMS_SELF_SIGNUP_MIN_AGE must be a whole number from 13 to 18");
  }
  const dataRegion = region(env, "UMS_DATA_REGION", p.dataRegion);
  return Object.freeze({
    name,
    selfSignup: onOff(env, "UMS_SELF_SIGNUP", p.selfSignup),
    minSignupAge,
    parentHomeAccounts: onOff(env, "UMS_PARENT_HOME_ACCOUNTS", p.parentHomeAccounts),
    schoolPickList: onOff(env, "UMS_SCHOOL_PICK_LIST", p.schoolPickList),
    adminConnector: onOff(env, "UMS_ADMIN_CONNECTOR", p.adminConnector),
    regionChecks: onOff(env, "UMS_REGION_CHECKS", p.regionChecks),
    dataRegion,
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

/** What apps may know (GET /v1/installation): the switches, no hosting details. */
export function publicView(inst) {
  return {
    installation: inst.name,
    self_signup: { enabled: inst.selfSignup, min_age: inst.minSignupAge },
    parent_home_accounts: inst.parentHomeAccounts,
    school_pick_list: inst.schoolPickList,
  };
}

/**
 * One row per switch: [name, value, settings, GDPR rule, editable]. The names
 * are the standard ones for the ways in (Leroy, Dec 27 2026): Guest, Pupil,
 * Pupil + Parent, Teacher, School. `editable` = changed on the Installation page.
 */
export function describe(inst) {
  const on = (b) => (b ? "On" : "Off");
  return [
    ["Pupil", inst.selfSignup ? `On, ${inst.minSignupAge} and over` : "Off", "UMS_SELF_SIGNUP, UMS_SELF_SIGNUP_MIN_AGE", "10", true],
    ["Pupil + Parent", on(inst.parentHomeAccounts), "UMS_PARENT_HOME_ACCOUNTS", "7, 10", true],
    ["School pick-list for Pupil accounts", on(inst.schoolPickList), "UMS_SCHOOL_PICK_LIST", "18", true],
    ["Admin connector (Claude) on this data", on(inst.adminConnector), "UMS_ADMIN_CONNECTOR", "24", false],
    ["Hosting and backup region checks", inst.regionChecks
      ? `On: data region ${inst.dataRegion}, hosting ${inst.hostingRegion || "not set"}, backups ${inst.backupRegion || "not set"}` : "Off",
      "UMS_REGION_CHECKS, UMS_DATA_REGION, UMS_HOSTING_REGION, UMS_BACKUP_REGION", "9", false],
  ];
}

let fromEnv = readInstallation();
let current = fromEnv;
/** This installation's settings: the environment's, with what was saved on the Installation page over them. */
export const installation = () => current;

/** What a site admin saved on the Installation page, or null if nobody has yet. */
export async function savedSettings(db) {
  return (await db.query(`select self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, updated_at from installation_settings`)).rows[0] ?? null;
}

/** Reads the saved settings into installation(): at start (after the migrations) and after each save. */
export async function loadInstallation(db) {
  const s = await savedSettings(db);
  current = s ? Object.freeze({ ...fromEnv, selfSignup: s.self_signup, minSignupAge: s.self_signup_min_age,
    parentHomeAccounts: s.parent_home_accounts, schoolPickList: s.school_pick_list }) : fromEnv;
  return current;
}

/** Saves the four settings a site admin may change. Call loadInstallation() once it is committed. */
export async function saveSettings(db, v, accountId) {
  const bad = (message) => Object.assign(new Error(message), { status: 400, code: "bad_request" });
  for (const k of ["selfSignup", "parentHomeAccounts", "schoolPickList"]) if (typeof v[k] !== "boolean") throw bad(`${k} must be true or false`);
  if (!Number.isInteger(v.minSignupAge) || v.minSignupAge < 13 || v.minSignupAge > 18) throw bad("The youngest age for Pupil must be a whole number from 13 to 18");
  await db.query(
    `insert into installation_settings (self_signup, self_signup_min_age, parent_home_accounts, school_pick_list, updated_by) values ($1,$2,$3,$4,$5)
     on conflict (only_row) do update set self_signup = excluded.self_signup, self_signup_min_age = excluded.self_signup_min_age,
       parent_home_accounts = excluded.parent_home_accounts, school_pick_list = excluded.school_pick_list, updated_by = excluded.updated_by, updated_at = now()`,
    [v.selfSignup, v.minSignupAge, v.parentHomeAccounts, v.schoolPickList, accountId]);
}

/** Tests only: run with other settings. Returns the ones it replaced. */
export function _setInstallation(env) { const was = current; current = fromEnv = typeof env === "object" && env.name ? env : readInstallation(env); return was; }
