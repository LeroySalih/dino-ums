// Pupil data access rules (Leroy, Dec 17 2026; migrations/024_access_rules.sql).
//
// For each pupil, UMS works out what a person may do to each field, through
// the app that is asking:
//   1. the person's roles at the school (only roles the school still uses);
//   2. the school's rules for those roles; a rule reaches some pupils (the
//      person's own classes, or the whole school) and gives actions on a
//      field group. Several rules add together. Deny by default.
//   3. the overlap with what the school approved for the app.
// A field the person may not read comes back as "restricted", the same on
// every pupil whether the value is empty or not. Pupils the person can't
// reach at all are left out.
//
// Each school has a switch (school.access_rules): off = today's behaviour;
// shadow = work out the new answer, log only ids and field names where it
// differs, and still return today's; on = return the new answer. If the check
// fails while on, UMS refuses rather than return data (fail closed).
import { audit } from "./people.js";
import { open, seal } from "./fieldcrypt.js";

export const ACTIONS = ["create", "read", "update", "delete"];
export const REACHES = ["own_classes", "school"];
export const MODES = ["off", "shadow", "on"];
export const RESTRICTED = "restricted";
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The pupil fields UMS holds, in display order. */
export async function pupilFields(db) {
  return (await db.query(`select key, label, encrypted, kind from pupil_field order by position, key`)).rows;
}

export async function accessMode(db, schoolId) {
  return (await db.query(`select access_rules from school where id = $1`, [schoolId])).rows[0]?.access_rules ?? "off";
}

/** field key -> group keys holding it, for one school. */
async function groupsByField(db, schoolId) {
  const m = new Map();
  for (const r of (await db.query(`select group_key, field_key from field_group_field where school_id = $1`, [schoolId])).rows) {
    if (!m.has(r.field_key)) m.set(r.field_key, new Set());
    m.get(r.field_key).add(r.group_key);
  }
  return m;
}

/**
 * The rules that apply to a person at a school, through an app, with the
 * app's approval already applied: [{ role, reach, group_key, actions }].
 * A rule whose group the app has no approval for drops out; its actions are
 * cut to what the school approved for the app.
 */
export async function effectiveRules(db, { personId, schoolId, appCode }) {
  const rows = (await db.query(
    `select r.role, r.reach, r.group_key,
            array(select a from unnest(r.actions) a where a = any(sa.actions) order by array_position(array['create','read','update','delete'], a)) as actions
       from access_rule r
       join school_role sr on sr.school_id = r.school_id and sr.role = r.role and sr.archived_at is null
       join school_app_scope sa on sa.school_id = r.school_id and sa.app_code = $3 and sa.group_key = r.group_key
      where r.school_id = $2
        and exists (select 1 from membership m where m.person_id = $1 and m.school_id = r.school_id and m.role = r.role and m.status = 'active')
      order by r.role, r.reach, r.group_key`, [personId, schoolId, appCode])).rows;
  return rows.filter((r) => r.actions.length);
}

/** Which of `pupilIds` each reach covers for this person at this school. */
async function reachable(db, { personId, schoolId, pupilIds, reaches }) {
  const out = new Map();
  if (!pupilIds.length) return out;
  if (reaches.has("school")) {
    out.set("school", new Set((await db.query(
      `select distinct m.person_id from membership m
        where m.school_id = $1 and m.role = 'pupil' and m.status = 'active' and m.person_id = any($2::uuid[])`,
      [schoolId, pupilIds])).rows.map((r) => r.person_id)));
  }
  if (reaches.has("own_classes")) {
    out.set("own_classes", new Set((await db.query(
      `select distinct p.person_id from class_member me
         join class c on c.id = me.class_id and c.school_id = $2 and c.status = 'active'
         join class_member p on p.class_id = c.id and p.role = 'pupil' and p.status = 'active'
        where me.person_id = $1 and me.role <> 'pupil' and me.status = 'active' and p.person_id = any($3::uuid[])`,
      [personId, schoolId, pupilIds])).rows.map((r) => r.person_id)));
  }
  return out;
}

/**
 * What the person may do, through the app, to each pupil's fields:
 * Map(pupilId -> Map(fieldKey -> Set(actions))). Pupils out of reach are
 * missing from the map.
 */
export async function pupilAccess(db, { personId, schoolId, appCode, pupilIds }) {
  const rules = await effectiveRules(db, { personId, schoolId, appCode });
  const byField = await groupsByField(db, schoolId);
  const within = await reachable(db, { personId, schoolId, pupilIds, reaches: new Set(rules.map((r) => r.reach)) });
  const out = new Map();
  for (const id of pupilIds) {
    const rs = rules.filter((r) => within.get(r.reach)?.has(id));
    if (!rs.length) continue;
    const fields = new Map();
    for (const [field, groups] of byField) {
      const acts = new Set(rs.filter((r) => groups.has(r.group_key)).flatMap((r) => r.actions));
      if (acts.size) fields.set(field, acts);
    }
    out.set(id, fields);
  }
  return out;
}

/**
 * One pupil's row as the person may see it: every pupil field is kept, and
 * those they may not read become "restricted" (also listed in `restricted`).
 * Other keys (person_id, role) are left as they are.
 */
export function restrictRow(row, fieldKeys, allowed) {
  const out = { ...row };
  const restricted = [];
  for (const k of fieldKeys) {
    if (!(k in out)) continue;
    if (!allowed?.get(k)?.has("read")) {
      out[k] = RESTRICTED;
      restricted.push(k);
    }
  }
  return { ...out, restricted };
}

/** "Example" -> "E"; nothing -> null. */
export const initial = (familyName) => {
  const c = String(familyName ?? "").trim().charAt(0);
  return c ? c.toLocaleUpperCase("en") : null;
};
/** Pupil fields in display order first, then the rest (person_id, role, ...). */
const withFieldOrder = (row, keys) => {
  const out = {};
  for (const k of Object.keys(row)) if (!keys.includes(k)) out[k] = row[k];
  for (const k of keys) if (k in row) out[k] = row[k];
  return out;
};

const fromStored = (f, v) => (f.kind === "yes_no" ? (v == null ? null : v === "true") : v);

/**
 * Values of pupil_detail fields for the reachable pupils:
 * Map(pupilId -> { field: value }). Only values the person may read are
 * opened; the rest are left null (restrictRow marks them restricted).
 */
async function readDetails(db, { fields, access }) {
  const out = new Map();
  const ids = [...access.keys()];
  if (!fields.length || !ids.length) return out;
  const stored = (await db.query(`select person_id, field_key, value from pupil_detail where person_id = any($1::uuid[]) and field_key = any($2)`,
    [ids, fields.map((f) => f.key)])).rows;
  for (const id of ids) out.set(id, Object.fromEntries(fields.map((f) => [f.key, null])));
  for (const r of stored) {
    const f = fields.find((x) => x.key === r.field_key);
    if (!access.get(r.person_id)?.get(f.key)?.has("read")) continue;
    out.get(r.person_id)[f.key] = fromStored(f, f.encrypted ? open(r.value, { personId: r.person_id, field: f.key }) : r.value);
  }
  return out;
}

/**
 * Sets one pupil_detail field (e.g. On Learning Support Plan) through the
 * rules: create when there is no value yet, update when there is, delete when
 * value is null. Only when the pupil's school is on. Encrypted fields are
 * sealed before saving. The audit row names the field and action, never the value.
 */
export async function setPupilField(db, { ctx, personId, field, value, auditDb = db }) {
  const f = (await db.query(`select key, encrypted, kind from pupil_field where key = $1`, [field])).rows[0];
  if (!f || !f.encrypted) throw fail(404, "not_found", "No such pupil field that can be set here");
  const m = (await db.query(
    `select m.school_id, s.access_rules, p.group_id from membership m join school s on s.id = m.school_id join person p on p.id = m.person_id
      where m.person_id = $1 and m.role = 'pupil' and m.status = 'active' and p.group_id = $2 limit 1`, [personId, ctx.grp])).rows[0];
  if (!m) throw fail(404, "not_found", "No such pupil");
  if (m.access_rules !== "on") throw fail(409, "access_rules_off", "This field can only be set once the school's access rules are on");
  if (value !== null) {
    if (f.kind === "yes_no" && typeof value !== "boolean") throw fail(400, "bad_request", "value must be true, false or null");
    if (f.kind === "text" && (typeof value !== "string" || value.length > 2000)) throw fail(400, "bad_request", "value must be text (up to 2000 characters) or null");
  }
  const old = (await db.query(`select 1 from pupil_detail where person_id = $1 and field_key = $2 for update`, [personId, f.key])).rowCount > 0;
  const action = value === null ? "delete" : old ? "update" : "create";
  const access = await pupilAccess(db, { personId: ctx.sub, schoolId: m.school_id, appCode: ctx.aud, pupilIds: [personId] });
  if (!access.get(personId)?.get(f.key)?.has(action)) {
    // auditDb: outside the caller's transaction, so the refusal is kept when it rolls back.
    await audit(auditDb, { actorAccount: ctx.acct, actorPerson: ctx.sub, via: ctx.aud, groupId: m.group_id, action: "pupil.field",
      targetType: "person", targetId: personId, after: { field: f.key, action }, outcome: "refused" });
    throw fail(403, "forbidden", `The access rules don't let you ${action} this field for this pupil through this app`);
  }
  if (value === null) {
    await db.query(`delete from pupil_detail where person_id = $1 and field_key = $2`, [personId, f.key]);
  } else {
    const stored = String(value);
    await db.query(
      `insert into pupil_detail (person_id, field_key, value, updated_by) values ($1,$2,$3,$4)
       on conflict (person_id, field_key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
      [personId, f.key, f.encrypted ? seal(stored, { personId, field: f.key }) : stored, ctx.sub]);
  }
  await audit(db, { actorAccount: ctx.acct, actorPerson: ctx.sub, via: ctx.aud, groupId: m.group_id, action: "pupil.field",
    targetType: "person", targetId: personId, after: { field: f.key, action } });
  return { person_id: personId, field: f.key, action, value };
}

/** A school's pupil_detail values, opened, for the school export. */
export async function exportDetails(db, groupId) {
  const fields = await pupilFields(db);
  const rows = (await db.query(
    `select d.person_id, d.field_key, d.value, d.updated_at from pupil_detail d join person p on p.id = d.person_id
      where p.group_id = $1 order by d.person_id, d.field_key`, [groupId])).rows;
  return rows.map((r) => {
    const f = fields.find((x) => x.key === r.field_key);
    return { person_id: r.person_id, field: r.field_key, value: fromStored(f, f.encrypted ? open(r.value, { personId: r.person_id, field: f.key }) : r.value), updated_at: r.updated_at };
  });
}

/**
 * A class roster through the access rules. `members` are the roster rows
 * (pupils and staff); staff rows are unchanged. Returns the rows to send.
 * log: where shadow differences go (ids and field names only).
 */
export async function rosterThroughRules(db, { ctx, schoolId, members, log = console.log }) {
  const mode = await accessMode(db, schoolId);
  if (mode === "off") return { mode, members };
  let decided;
  try {
    const all = await pupilFields(db);
    const keys = all.map((f) => f.key);
    const pupils = members.filter((m) => m.role === "pupil");
    const access = await pupilAccess(db, { personId: ctx.sub, schoolId, appCode: ctx.aud, pupilIds: pupils.map((p) => p.person_id) });
    // Fields kept in pupil_detail (e.g. the encrypted ones) are only sent when
    // on: today's roster has none, so shadow compares today's fields only.
    const details = mode === "on" ? await readDetails(db, { fields: all.filter((f) => f.encrypted), access }) : new Map();
    // family_initial is new with the rules, so (like the details) only on.
    const extra = (m) => mode === "on" ? { family_initial: initial(m.family_name), ...details.get(m.person_id) } : {};
    decided = members.flatMap((m) => m.role !== "pupil" ? [m]
      : access.has(m.person_id) ? [restrictRow(withFieldOrder({ ...m, ...extra(m) }, keys), keys, access.get(m.person_id))] : []);
    if (mode === "shadow") {
      for (const m of pupils) {
        const d = decided.find((x) => x.role === "pupil" && x.person_id === m.person_id);
        const fields = d ? d.restricted : ["(whole pupil)"];
        if (fields.length) log(`[access shadow] school=${schoolId} app=${ctx.aud} person=${ctx.sub} pupil=${m.person_id} would_restrict=${fields.join(",")}`);
      }
      return { mode, members };
    }
  } catch (e) {
    if (mode === "shadow") {
      log(`[access shadow] school=${schoolId} app=${ctx.aud} check failed: ${e.code ?? e.message}`);
      return { mode, members };
    }
    throw fail(503, "access_check_failed", "UMS could not check the access rules, so it returns no pupil data");
  }
  return { mode, members: decided };
}

/**
 * For GET /v1/me/access: the person's rules at their schools through the
 * calling app, after the app's approval, as field -> actions per rule.
 */
export async function myAccess(db, { personId, appCode }) {
  const schools = (await db.query(
    `select distinct s.id, s.access_rules from membership m join school s on s.id = m.school_id
      where m.person_id = $1 and m.status = 'active' order by s.id`, [personId])).rows;
  const out = [];
  for (const s of schools) {
    const byGroup = new Map();
    for (const r of (await db.query(`select group_key, field_key from field_group_field where school_id = $1 order by field_key`, [s.id])).rows) {
      if (!byGroup.has(r.group_key)) byGroup.set(r.group_key, []);
      byGroup.get(r.group_key).push(r.field_key);
    }
    const rules = await effectiveRules(db, { personId, schoolId: s.id, appCode });
    out.push({ school_id: s.id, mode: s.access_rules,
      rules: rules.map((r) => ({ role: r.role, reach: r.reach, field_group: r.group_key, fields: byGroup.get(r.group_key) ?? [], actions: r.actions })) });
  }
  return out;
}

// --- reading and changing a school's settings (admin API, later the school admin pages) -------

const actionsList = (v, what) => {
  if (!Array.isArray(v) || !v.length || !v.every((a) => ACTIONS.includes(a))) throw fail(400, "bad_request", `${what}: actions must be a list of ${ACTIONS.join(", ")}`);
  return [...new Set(v)].sort((a, b) => ACTIONS.indexOf(a) - ACTIONS.indexOf(b));
};
const groupKey = (v, what) => {
  if (typeof v !== "string" || !KEY.test(v)) throw fail(400, "bad_request", `${what}: a field group key is lowercase letters, digits and _`);
  return v;
};

/** Everything about a school's access rules: mode, fields, groups, rules, and each app's request and approval. */
export async function schoolAccess(db, schoolId) {
  const mode = await accessMode(db, schoolId);
  const fields = await pupilFields(db);
  const groups = (await db.query(
    `select g.key, g.label, g.standard, coalesce(array_agg(f.field_key order by pf.position) filter (where f.field_key is not null), '{}') as fields
       from field_group g left join field_group_field f on f.school_id = g.school_id and f.group_key = g.key
       left join pupil_field pf on pf.key = f.field_key
      where g.school_id = $1 group by g.key, g.label, g.standard order by g.standard desc, g.key`, [schoolId])).rows;
  const grouped = new Set(groups.flatMap((g) => g.fields));
  const rules = (await db.query(
    `select r.role, school_role_label(r.school_id, r.role) as role_label, r.reach, r.group_key as field_group, r.actions
       from access_rule r where r.school_id = $1 order by r.role, r.reach, r.group_key`, [schoolId])).rows;
  const apps = (await db.query(
    `select a.code, a.name,
            coalesce((select json_agg(json_build_object('field_group', x.group_key, 'actions', x.actions) order by x.group_key) from app_scope x where x.app_code = a.code), '[]') as requested,
            coalesce((select json_agg(json_build_object('field_group', y.group_key, 'actions', y.actions, 'approved_at', y.approved_at) order by y.group_key)
                        from school_app_scope y where y.app_code = a.code and y.school_id = $1), '[]') as approved
       from app a
      where exists (select 1 from school_app sa where sa.school_id = $1 and sa.app_code = a.code and sa.enabled)
         or exists (select 1 from school_app_scope y where y.school_id = $1 and y.app_code = a.code)
      order by a.name`, [schoolId])).rows;
  return {
    school_id: schoolId, mode, fields: fields.map((f) => ({ ...f, in_no_group: !grouped.has(f.key) })), field_groups: groups, rules,
    apps: apps.map((a) => ({ ...a, waiting: a.requested.some((r) => {
      const ok = a.approved.find((p) => p.field_group === r.field_group);
      return !ok || r.actions.some((x) => !ok.actions.includes(x));
    }) })),
  };
}

export async function setAccessMode(db, { schoolId, mode, actor }) {
  if (!MODES.includes(mode)) throw fail(400, "bad_request", `mode must be one of ${MODES.join(", ")}`);
  const s = (await db.query(`select id, group_id, access_rules from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  await db.query(`update school set access_rules = $2 where id = $1`, [schoolId, mode]);
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.mode", targetType: "school", targetId: schoolId,
    before: { mode: s.access_rules }, after: { mode } });
  return { school_id: schoolId, mode };
}

/** Replaces all of a school's rules with `rules` ([{ role, reach, field_group, actions }]). */
export async function setAccessRules(db, { schoolId, rules, actor }) {
  if (!Array.isArray(rules)) throw fail(400, "bad_request", "rules must be a list");
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const roles = new Set((await db.query(`select role from school_role where school_id = $1`, [schoolId])).rows.map((r) => r.role));
  const groups = new Set((await db.query(`select key from field_group where school_id = $1`, [schoolId])).rows.map((r) => r.key));
  const clean = [];
  const seen = new Set();
  for (const [i, r] of rules.entries()) {
    const what = `rule ${i + 1}`;
    if (!roles.has(r?.role)) throw fail(400, "bad_request", `${what}: the school has no role ${r?.role}`);
    if (!REACHES.includes(r?.reach)) throw fail(400, "bad_request", `${what}: reach must be one of ${REACHES.join(", ")}`);
    if (!groups.has(r?.field_group)) throw fail(400, "bad_request", `${what}: the school has no field group ${r?.field_group}`);
    const k = `${r.role}|${r.reach}|${r.field_group}`;
    if (seen.has(k)) throw fail(400, "bad_request", `${what}: the same role, reach and field group appear twice`);
    seen.add(k);
    clean.push({ role: r.role, reach: r.reach, field_group: r.field_group, actions: actionsList(r.actions, what) });
  }
  const before = (await db.query(`select role, reach, group_key as field_group, actions from access_rule where school_id = $1 order by role, reach, group_key`, [schoolId])).rows;
  await db.query(`delete from access_rule where school_id = $1`, [schoolId]);
  for (const r of clean) {
    await db.query(`insert into access_rule (school_id, role, reach, group_key, actions) values ($1,$2,$3,$4,$5)`, [schoolId, r.role, r.reach, r.field_group, r.actions]);
  }
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.rules", targetType: "school", targetId: schoolId,
    before: { rules: before }, after: { rules: clean } });
  return { school_id: schoolId, rules: clean };
}

/** Creates or changes one of a school's field groups. Standard groups keep their key; their fields can change. */
export async function setFieldGroup(db, { schoolId, key, label, fields, actor }) {
  key = groupKey(key, "field group");
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const known = new Set((await pupilFields(db)).map((f) => f.key));
  if (!Array.isArray(fields) || !fields.every((f) => known.has(f))) throw fail(400, "bad_request", "fields must be a list of pupil field keys");
  if (key === "sensitive") {
    const plain = (await db.query(`select key from pupil_field where key = any($1) and not encrypted`, [fields])).rows.map((r) => r.key);
    if (plain.length) throw fail(400, "bad_request", `Only encrypted fields can be sensitive; not encrypted: ${plain.join(", ")}`);
  }
  const old = (await db.query(`select label from field_group where school_id = $1 and key = $2`, [schoolId, key])).rows[0];
  const name = typeof label === "string" && label.trim() ? label.trim() : old?.label;
  if (!name || name.length > 60) throw fail(400, "bad_request", "label is 1 to 60 characters");
  const before = old ? (await db.query(`select array_agg(field_key order by field_key) as f from field_group_field where school_id = $1 and group_key = $2`, [schoolId, key])).rows[0].f ?? [] : null;
  await db.query(`insert into field_group (school_id, key, label) values ($1,$2,$3) on conflict (school_id, key) do update set label = excluded.label`, [schoolId, key, name]);
  await db.query(`delete from field_group_field where school_id = $1 and group_key = $2`, [schoolId, key]);
  for (const f of new Set(fields)) await db.query(`insert into field_group_field (school_id, group_key, field_key) values ($1,$2,$3)`, [schoolId, key, f]);
  const after = [...new Set(fields)].sort();
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.field_group", targetType: "school", targetId: schoolId,
    before: old ? { key, label: old.label, fields: before } : null, after: { key, label: name, fields: after } });
  return { school_id: schoolId, key, label: name, fields: after };
}

/** Removes a school's own field group (and the rules and app approvals naming it). Standard groups stay. */
export async function removeFieldGroup(db, { schoolId, key, actor }) {
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  const g = (await db.query(`select * from field_group where school_id = $1 and key = $2`, [schoolId, key])).rows[0];
  if (!g) throw fail(404, "not_found", "No such field group");
  if (g.standard) throw fail(409, "bad_state", "Standard field groups can't be removed; empty it instead");
  await db.query(`delete from field_group where school_id = $1 and key = $2`, [schoolId, key]);
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.field_group.remove", targetType: "school", targetId: schoolId,
    before: { key, label: g.label }, after: null });
  return { school_id: schoolId, removed: key };
}

/** What an app asks for: replaces its whole request ([{ field_group, actions }]). Approvals stay as they were. */
export async function setAppScopes(db, { appCode, scopes, actor }) {
  const a = (await db.query(`select code from app where code = $1`, [appCode])).rows[0];
  if (!a) throw fail(404, "not_found", "No such app");
  if (!Array.isArray(scopes)) throw fail(400, "bad_request", "scopes must be a list");
  const clean = new Map();
  for (const [i, x] of scopes.entries()) {
    const k = groupKey(x?.field_group, `scope ${i + 1}`);
    if (clean.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: ${k} appears twice`);
    clean.set(k, actionsList(x.actions, `scope ${i + 1}`));
  }
  const before = (await db.query(`select group_key as field_group, actions from app_scope where app_code = $1 order by group_key`, [appCode])).rows;
  await db.query(`delete from app_scope where app_code = $1`, [appCode]);
  for (const [k, acts] of clean) await db.query(`insert into app_scope (app_code, group_key, actions) values ($1,$2,$3)`, [appCode, k, acts]);
  const after = [...clean].map(([field_group, actions]) => ({ field_group, actions }));
  await audit(db, { ...auditActor(actor), action: "access.app_scopes", targetType: "app", before: { app: appCode, scopes: before }, after: { app: appCode, scopes: after } });
  return { app: appCode, scopes: after };
}

/**
 * A school approves scopes for an app: replaces the school's approval for it
 * ([{ field_group, actions }]). Never more than the app asked for.
 */
export async function approveAppScopes(db, { schoolId, appCode, scopes, actor }) {
  const s = (await db.query(`select id, group_id from school where id = $1 for update`, [schoolId])).rows[0];
  if (!s) throw fail(404, "not_found", "No such school");
  if (!(await db.query(`select 1 from app where code = $1`, [appCode])).rowCount) throw fail(404, "not_found", "No such app");
  if (!Array.isArray(scopes)) throw fail(400, "bad_request", "scopes must be a list");
  const asked = new Map((await db.query(`select group_key, actions from app_scope where app_code = $1`, [appCode])).rows.map((r) => [r.group_key, r.actions]));
  const groups = new Set((await db.query(`select key from field_group where school_id = $1`, [schoolId])).rows.map((r) => r.key));
  const clean = new Map();
  for (const [i, x] of scopes.entries()) {
    const k = groupKey(x?.field_group, `scope ${i + 1}`);
    const acts = actionsList(x.actions, `scope ${i + 1}`);
    if (!groups.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: the school has no field group ${k}`);
    if (!asked.has(k) || acts.some((y) => !asked.get(k).includes(y))) throw fail(400, "bad_request", `scope ${i + 1}: the app has not asked for ${acts.join(", ")} on ${k}`);
    if (clean.has(k)) throw fail(400, "bad_request", `scope ${i + 1}: ${k} appears twice`);
    clean.set(k, acts);
  }
  const before = (await db.query(`select group_key as field_group, actions from school_app_scope where school_id = $1 and app_code = $2 order by group_key`, [schoolId, appCode])).rows;
  await db.query(`delete from school_app_scope where school_id = $1 and app_code = $2`, [schoolId, appCode]);
  for (const [k, acts] of clean) {
    await db.query(`insert into school_app_scope (school_id, app_code, group_key, actions, approved_by_account) values ($1,$2,$3,$4,$5)`,
      [schoolId, appCode, k, acts, actor?.accountId ?? null]);
  }
  const after = [...clean].map(([field_group, actions]) => ({ field_group, actions }));
  await audit(db, { ...auditActor(actor), groupId: s.group_id, action: "access.app_approval", targetType: "school", targetId: schoolId,
    before: { app: appCode, scopes: before }, after: { app: appCode, scopes: after } });
  return { school_id: schoolId, app: appCode, approved: after };
}

const auditActor = (a = {}) => ({ actorAccount: a.accountId ?? null, actorPerson: a.personId ?? null, capacity: a.capacity ?? null, via: a.via ?? null });
