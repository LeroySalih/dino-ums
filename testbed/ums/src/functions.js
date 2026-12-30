// Function switches (company design rule 38, Leroy, Dec 30 2026). The contract
// with the apps is docs/integration/08-functions.md:
//
//   PUT /v1/apps/functions           each release sends the app's whole list (app token)
//   GET /v1/installation?app=<code>  `functions`: the final answer for each function and flow
//
// The switches are at /admin/functions (src/siteadmin.js). They only take
// functions away: a flow that is closed in the app, or that a design rule
// forbids for a function, stays off whatever is ticked.
import { Router } from "express";
import { appTokenAuth } from "./changes.js";
import { SIGN_IN_FLOWS, flowWorks, installation } from "./installation.js";
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * The flows someone can be using an app by. Not "teacher": that is only joining
 * a school's class, and those pupils then use the app under "school".
 */
export const FUNCTION_FLOWS = Object.freeze(["guest", "pupil", "pupil_parent", "school", "teacher_no_school"]);

/** Codes with a fixed meaning, and the only flows the design rules leave them. */
export const FIXED = Object.freeze({
  leaderboards: { flows: ["school"], rule: "5" },
  pupil_messages: { flows: ["pupil", "pupil_parent", "school"], rule: "25" },
  device_jobs: { flows: ["pupil", "pupil_parent", "school", "teacher_no_school"], rule: "27" },
});
const allowedFor = (code) => (Object.hasOwn(FIXED, code) ? FIXED[code].flows : FUNCTION_FLOWS);

const MAX = 40;
const CODE = /^[a-z][a-z0-9_]{1,39}$/;

/** Checks an app's list and returns it clean; throws a 400 that says what is wrong. */
export function readList(body) {
  const bad = (m, code = "bad_request") => fail(400, code, m);
  const release = body?.release;
  if (typeof release !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(release)) throw bad("release must be the version's short commit id");
  const list = body.functions;
  if (!Array.isArray(list) || !list.length || list.length > MAX) throw bad(`functions must be a list of 1 to ${MAX} functions`);
  const seen = new Set();
  const functions = list.map((f, i) => {
    const code = f?.code;
    if (typeof code !== "string" || !CODE.test(code)) throw bad(`Function ${i + 1}: code must be 2 to 40 lower-case letters, digits or _, starting with a letter`);
    if (seen.has(code)) throw bad(`${code} is in the list twice`);
    seen.add(code);
    const text = (key, max) => {
      const v = typeof f[key] === "string" ? f[key].trim() : "";
      if (!v || v.length > max || /[\u0000-\u001f]/.test(v)) throw bad(`${code}: ${key} must be 1 to ${max} characters on one line`);
      return v;
    };
    const allowed = allowedFor(code);
    let flows = allowed;
    if (f.flows !== undefined) {
      if (!Array.isArray(f.flows) || !f.flows.length || f.flows.some((x) => !FUNCTION_FLOWS.includes(x))) throw bad(`${code}: flows must be a list of ${FUNCTION_FLOWS.join(", ")}`);
      const forbidden = f.flows.filter((x) => !allowed.includes(x));
      if (forbidden.length) throw bad(`${code} is never allowed for ${forbidden.join(", ")} (design rule ${FIXED[code].rule})`, "flow_not_allowed");
      flows = allowed.filter((x) => f.flows.includes(x));
    }
    return { code, name: text("name", 60), description: text("description", 200), flows };
  });
  return { release, functions };
}

/** Saves the list of an app's release. Call in a transaction. New functions start off; ones left out keep their switches but count as off. */
export async function saveList(db, appCode, { release, functions }) {
  // One release at a time for an app.
  if (!(await db.query(`select 1 from app where code = $1 for update`, [appCode])).rowCount) throw fail(403, "unknown_client", "There is no such app in UMS");
  const had = (await db.query(`select code, listed from app_function where app_code = $1 order by position, code`, [appCode])).rows;
  const codes = functions.map((f) => f.code);
  for (const [i, f] of functions.entries()) {
    await db.query(
      `insert into app_function (app_code, code, name, description, flows, position) values ($1,$2,$3,$4,$5,$6)
       on conflict (app_code, code) do update set name = excluded.name, description = excluded.description, flows = excluded.flows, position = excluded.position, listed = true`,
      [appCode, f.code, f.name, f.description, f.flows, i]);
  }
  await db.query(`update app_function set listed = false where app_code = $1 and not code = any($2)`, [appCode, codes]);
  await db.query(`update app set functions_release = $2, functions_sent_at = now() where code = $1`, [appCode, release]);
  const added = codes.filter((c) => !had.some((h) => h.code === c));
  const gone = had.filter((h) => !codes.includes(h.code)).map((h) => h.code);
  await audit(db, { capacity: "app", via: appCode, action: "app.functions.sent", targetType: "app",
    after: { app: appCode, release, functions: codes, added, no_longer_listed: gone } });
  return { app: appCode, release, listed: codes, added, no_longer_listed: gone };
}

/** The sign-in flows open in an app (a row of the app table), of those a function can have. */
export const openFlows = (app, inst = installation()) => SIGN_IN_FLOWS.filter((f) => FUNCTION_FLOWS.includes(f.api) && flowWorks(app, f, inst)).map((f) => f.api);

/** Is a function (a row of app_function) on for a flow, given the flows open in the app and those off in All apps? */
export const functionWorks = (fn, flow, open, allOff = []) =>
  fn.listed && fn.flows.includes(flow) && fn.on_flows.includes(flow) && !allOff.includes(flow) && open.includes(flow);

/** An app's answer for every listed function: { set_tests: { guest: false, … }, … }. */
export async function appFunctions(db, appCode) {
  const app = (await db.query(`select * from app where code = $1`, [appCode])).rows[0];
  if (!app) return {};
  const open = openFlows(app);
  const rows = (await db.query(
    `select f.*, coalesce(a.off_flows, '{}') as off_flows from app_function f left join function_all_apps a on a.code = f.code
      where f.app_code = $1 and f.listed order by f.position, f.code`, [appCode])).rows;
  return Object.fromEntries(rows.map((r) => [r.code, Object.fromEntries(FUNCTION_FLOWS.map((flow) => [flow, functionWorks(r, flow, open, r.off_flows)]))]));
}

/** Everything the Functions page shows: the apps, their functions, and the All apps switches. */
export async function functionsOverview(db) {
  const apps = (await db.query(`select * from app where code not in ('ums','ums-admin') and status = 'active' order by lower(name), code`)).rows;
  const rows = (await db.query(`select * from app_function where app_code = any($1) order by listed desc, position, code`, [apps.map((a) => a.code)])).rows;
  const off = Object.fromEntries((await db.query(`select code, off_flows from function_all_apps`)).rows.map((r) => [r.code, r.off_flows]));
  // The All apps row: for a function two or more apps list, and one that still has something off there.
  const shared = [...new Set(rows.map((r) => r.code))].map((code) => {
    const used = rows.filter((r) => r.code === code && r.listed);
    return { code, name: used[0]?.name ?? code, apps: used.map((r) => r.app_code), flows: FUNCTION_FLOWS.filter((x) => used.some((r) => r.flows.includes(x))), off_flows: off[code] ?? [] };
  }).filter((s) => s.apps.length > 1 || (s.apps.length && s.off_flows.length)).sort((a, b) => a.name.localeCompare(b.name));
  return { apps: apps.map((a) => ({ ...a, functions: rows.filter((r) => r.app_code === a.code) })), all_off: off, shared };
}

const flowList = (v) => {
  if (!Array.isArray(v) || v.some((x) => !FUNCTION_FLOWS.includes(x))) throw fail(400, "bad_request", `Flows are ${FUNCTION_FLOWS.join(", ")}`);
  return FUNCTION_FLOWS.filter((x) => v.includes(x));
};

/**
 * Saves switches: apps = { <app>: { <function>: [flows that are on] } }, all_off = { <function>: [flows
 * that are off in every app] }. Only what is named changes. Returns { before, after }, with
 * only what changed. Call in a transaction.
 */
export async function saveSwitches(db, { apps = {}, all_off = {} }) {
  const before = { apps: {}, all_off: {} }, after = { apps: {}, all_off: {} };
  for (const [app, fns] of Object.entries(apps)) for (const [code, want] of Object.entries(fns)) {
    const row = (await db.query(`select flows, on_flows, listed from app_function where app_code = $1 and code = $2 for update`, [app, code])).rows[0];
    if (!row?.listed) throw fail(409, "not_listed", `${code} is no longer in the list of ${app}. Open the page again.`);
    const next = flowList(want);
    if (next.some((x) => !row.flows.includes(x) && !row.on_flows.includes(x))) throw fail(400, "flow_not_allowed", `${code} can't be used by that flow in ${app}`);
    if (next.join() === flowList(row.on_flows).join()) continue;
    await db.query(`update app_function set on_flows = $3 where app_code = $1 and code = $2`, [app, code, next]);
    (before.apps[app] ??= {})[code] = row.on_flows;
    (after.apps[app] ??= {})[code] = next;
  }
  for (const [code, want] of Object.entries(all_off)) {
    const was = (await db.query(`select off_flows from function_all_apps where code = $1 for update`, [code])).rows[0]?.off_flows ?? [];
    const next = flowList(want);
    if (next.join() === flowList(was).join()) continue;
    if (!(await db.query(`select 1 from app_function where code = $1`, [code])).rowCount) throw fail(404, "not_found", `No app has a function ${code}`);
    await db.query(`insert into function_all_apps (code, off_flows) values ($1,$2) on conflict (code) do update set off_flows = excluded.off_flows, updated_at = now()`, [code, next]);
    before.all_off[code] = was;
    after.all_off[code] = next;
  }
  return { before, after };
}

export function functionRoutes({ db, tx, verify }) {
  const r = Router();
  r.put("/v1/apps/functions", appTokenAuth({ db, verify }), async (req, res, next) => {
    try {
      const list = readList(req.body);
      res.json(await tx((c) => saveList(c, req.app_code, list)));
    } catch (e) {
      next(e);
    }
  });
  return r;
}
