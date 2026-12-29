// The archived and removed feed for apps (GDPR rule 13, Leroy, Dec 20 2026;
// docs/integration/04-api.md). When UMS archives or removes a person, every
// app must do the same to its own copy, so each app polls:
//
//   GET /v1/apps/changes?after=<last id>&limit=500
//
// with an app token: a Keycloak client-credentials token for the app's own
// client (service account on). The rows come from triggers (migration 036) and
// hold ids only: person_id, group_id, school_id, role, class_id, change and reason.
//
//   archived  the person can no longer use the app at that school (left it, the
//             school was archived, or their login was switched off): archive
//             your copy; keep their work only as long as the school asks.
//   restored  back again: un-archive.
//   removed   the person is deleted from UMS: delete everything you hold about them.
//             class_id is set when they went with their whole class (src/noschool.js).
//   class_removed  the class class_id is deleted: delete what you hold for it. Its
//             teacher (person_id) stays. Comes after its pupils' own removed rows.
//
//   group_removed  the whole school (group_id) is deleted: delete everything left for that group.
//             One row, after the removed rows of its people. person_id is all zeros (nobody).
//
// An app sees only rows for people whose school had the app switched on, or
// whose login used the app.
import { Router } from "express";
import { appForClient } from "./apps.js";
import { audit } from "./people.js";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const MAX = 1000;

/** The feed for one app, oldest first, after a row id (and from a time, if given). */
export async function appChanges(db, appCode, { after = 0, since = null, limit = 500 } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(limit, 10) || 500, 1), MAX);
  const a = Number.parseInt(after ?? 0, 10);
  if (!Number.isSafeInteger(a) || a < 0) throw fail(400, "bad_request", "after must be the id of the last change you read (0 to start)");
  let from = null;
  if (since != null && since !== "") {
    from = new Date(String(since));
    if (Number.isNaN(from.getTime())) throw fail(400, "bad_request", "since must be a date and time, e.g. 2026-12-20T00:00:00Z");
  }
  const rows = (await db.query(
    `select id, occurred_at, person_id, group_id, school_id, role, class_id, change, reason from account_change
      where $1 = any(apps) and id > $2 and ($3::timestamptz is null or occurred_at >= $3)
      order by id limit $4`, [appCode, a, from, lim + 1])).rows;
  const more = rows.length > lim;
  const changes = rows.slice(0, lim).map((r) => ({ ...r, id: Number(r.id) }));
  return { changes, next_after: changes.length ? changes.at(-1).id : a, more };
}

/** The person_id of a row that is about no person. Never null: apps refuse a page with an empty one. */
export const NOBODY = "00000000-0000-0000-0000-000000000000";

/**
 * Deleting whole schools: call before anything of the groups goes, then call what it returns once
 * they are gone, in the same transaction. Every app that may hold something of a school then gets
 * one group_removed row, after the rows of its people. Home accounts and classes without a school
 * have rows of their own.
 */
export async function noteSchoolsRemoved(db, groupIds) {
  const groups = (await db.query(
    `select id, group_apps(id) as apps from "group" where id = any($1::uuid[]) and kind in ('school','organisation') order by id`, [groupIds])).rows;
  return async () => {
    for (const g of groups) {
      await db.query(
        `insert into account_change (person_id, group_id, change, reason, apps)
         values ($1,$2,'group_removed', coalesce(nullif(current_setting('ums.removal_reason', true), ''), 'removed'), $3)`, [NOBODY, g.id, g.apps]);
    }
  };
}

/**
 * Checks an app token. verify(token) returns the Keycloak token's claims (or
 * throws). The token must be a service account's (client credentials), for a
 * client UMS knows as an app.
 */
export function appTokenAuth({ db, verify }) {
  return async (req, _res, next) => {
    try {
      const h = req.headers.authorization ?? "";
      if (!h.startsWith("Bearer ")) throw fail(401, "no_token", "Bearer token required");
      let claims;
      try { claims = await verify(h.slice(7)); } catch (e) { throw fail(401, "bad_token", e.message); }
      const serviceAccount = String(claims.preferred_username ?? "").startsWith("service-account-") || (claims.client_id && !claims.email);
      if (!serviceAccount) throw fail(403, "app_token_required", "Use your app's own client-credentials token, not a person's");
      const appCode = await appForClient(db, claims.azp ?? claims.client_id);
      if (!appCode) throw fail(403, "unknown_client", `client ${claims.azp ?? claims.client_id} may not use UMS`);
      req.app_code = appCode;
      next();
    } catch (e) {
      next(e);
    }
  };
}

export function changesRoutes({ db, verify }) {
  const r = Router();
  r.get("/v1/apps/changes", appTokenAuth({ db, verify }), async (req, res, next) => {
    try {
      const out = await appChanges(db, req.app_code, req.query);
      await audit(db, { capacity: "app", via: req.app_code, action: "app.read.changes", outcome: "ok",
        after: { after: Number(req.query.after ?? 0) || 0, returned: out.changes.length } });
      // An app that stops reading is an alert after 24 hours (src/alerts.js, rule 15).
      await db.query(`update app set changes_read_at = now(), sync_alerted_at = null where code = $1`, [req.app_code]);
      res.json(out);
    } catch (e) {
      next(e);
    }
  });
  return r;
}
