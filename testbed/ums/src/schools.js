// School set-up for school admins, from an app (context token). The same
// things are on UMS's own pages at /school/<id> (src/web.js).
//
//   GET  /v1/schools/:id/agreement        the data agreement: state and history
//   POST /v1/schools/:id/agreement        sign { name, role, version }
//   POST /v1/schools/:id/agreement/end    end it { reason }: 12 months read-only, then deleted
//   GET  /v1/schools/:id/apps             approved apps (teachers: only the ones switched on)
//   PUT  /v1/schools/:id/apps/:app        { enabled } switch an approved app on or off
//   GET  /v1/schools/:id/apps.csv         the list to download: app, purpose, data used
//   GET  /legal/school-agreement          the agreement text (public)
import express from "express";
import { config } from "./config.js";
import { query, tx } from "./db.js";
import { requestSchoolExport } from "./exports.js";
import { audit } from "./people.js";
import { agreementDoc, agreementState, appsCsv, currentAgreementVersion, endAgreement, publicAgreement, schoolApps, setSchoolApp, signAgreement } from "./agreements.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The school, and the caller's capacity there: "admin", "staff" or null. */
export async function schoolAccess(db, ctx, schoolId) {
  const s = (await db.query(`select * from school where id = $1 and not is_personal`, [schoolId])).rows[0];
  if (!s || s.group_id !== ctx.grp) throw fail(404, "not_found", "No such school");
  const caps = ctx.caps ?? [];
  const admin = caps.find((c) => c.r === "school_admin" && c.school === s.id)
    ? `school_admin:school:${s.id}` : caps.find((c) => c.r === "group_owner" || c.r === "group_admin")?.r ?? null;
  if (admin) return { school: s, role: "admin", capacity: admin };
  // Staff = any school role but pupil, including roles the school added.
  if (caps.some((c) => c.school === s.id && c.r !== "pupil")) return { school: s, role: "staff", capacity: `staff:school:${s.id}` };
  return { school: s, role: null, capacity: null };
}

export async function agreementView(db, groupId) {
  const st = await agreementState(db, groupId);
  const history = (await db.query(`select * from school_agreement where group_id = $1 order by signed_at desc limit 20`, [groupId])).rows;
  return { state: st.state, read_only_until: st.read_only_until, needs_new_version: st.needs_new_version,
    current: st.state === "active" ? publicAgreement(st.agreement) : null,
    current_version: currentAgreementVersion(), text_url: `${config.publicUrl}/legal/school-agreement`,
    history: history.map(publicAgreement) };
}

export function schoolRoutes({ contextAuth }) {
  const r = express.Router();

  r.get("/v1/schools/:id/agreement", contextAuth, async (req, res) => {
    const { school, role } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (!role) throw fail(403, "forbidden", "Only the school's staff can see this");
    res.json({ school_id: school.id, ...(await agreementView({ query }, school.group_id)) });
  });

  r.post("/v1/schools/:id/agreement", contextAuth, async (req, res) => {
    const { school, role, capacity } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can sign the data agreement");
    const b = req.body ?? {};
    const a = await tx((db) => signAgreement(db, { groupId: school.group_id, accountId: req.ctx.acct, personId: req.ctx.sub,
      name: b.name, role: b.role, version: b.version, authorised: b.authorised, capacity, via: req.ctx.aud, ip: req.ip }));
    res.status(201).json({ agreement: a });
  });

  r.post("/v1/schools/:id/agreement/end", contextAuth, async (req, res) => {
    const { school, role, capacity } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can end the data agreement");
    const s = await tx((db) => endAgreement(db, { groupId: school.group_id, reason: req.body?.reason,
      actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud } }));
    res.json({ state: s.state, read_only_until: s.read_only_until });
  });

  r.get("/v1/schools/:id/apps", contextAuth, async (req, res) => {
    const { school, role } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (!role) throw fail(403, "forbidden", "Only the school's staff can see this");
    const apps = await schoolApps({ query }, school.id);
    // Teachers see only the apps their school has switched on.
    res.json({ school_id: school.id, apps: role === "admin" ? apps : apps.filter((a) => a.enabled) });
  });

  r.put("/v1/schools/:id/apps/:app", contextAuth, async (req, res) => {
    const { school, role, capacity } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can switch apps on or off");
    if (typeof req.body?.enabled !== "boolean") throw fail(400, "bad_request", "enabled must be true or false");
    res.json(await tx((db) => setSchoolApp(db, { schoolId: school.id, appCode: req.params.app, enabled: req.body.enabled,
      actor: { accountId: req.ctx.acct, personId: req.ctx.sub, capacity, via: req.ctx.aud } })));
  });

  r.get("/v1/schools/:id/apps.csv", contextAuth, async (req, res) => {
    const { school, role } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can download the list");
    res.type("text/csv").attachment(`${school.short_code}-apps.csv`).send(appsCsv(school, await schoolApps({ query }, school.id)));
  });

  // A school export is an emailed single-use link (GDPR day 4): the app gets
  // only where it went, never the data. The old direct download is gone.
  r.post("/v1/schools/:id/exports", contextAuth, async (req, res) => {
    const { school, role } = await schoolAccess({ query }, req.ctx, req.params.id);
    if (role !== "admin") throw fail(403, "forbidden", "Only a school admin can export the school");
    const out = await tx((db) => requestSchoolExport(db, { personId: req.ctx.sub, accountId: req.ctx.acct, schoolId: school.id, via: req.ctx.aud }));
    res.status(202).json(out);
  });
  r.get("/v1/schools/:id/export", contextAuth, async () => {
    throw fail(410, "export_link_required", "School exports are emailed links now: POST /v1/schools/{id}/exports");
  });

  return r;
}

export { agreementDoc };
