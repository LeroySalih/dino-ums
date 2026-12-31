// The work apps keep, for UMS's bulk exports (design rule 14; docs/design/20-exports-and-alerts.md,
// docs/integration/04-api.md "Your app's part of an export").
//
// A bulk export is only ever UMS's emailed link, so an app never offers one itself. When someone
// opens their link, UMS asks each app that has an export address (app.export_url) for its part:
//
//   POST <export_url>   { "request": "<token>" }
//
// The token is a JWT signed with the context-token key, typ app-export+jwt, for that app only, and
// good for 2 minutes. The answer is JSON and can be large (pupils' drawings), so it goes to a
// temporary file with no name, never into memory, and is gone when the download ends.
//
// All answers are in before the download starts. If one is missing, the person is told and the
// link still works (src/web.js), so nobody gets a file that quietly lacks an app's work.
import { randomBytes, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import { config } from "./config.js";
import { signingKey } from "./keys.js";
import { why } from "./why.js";

export const EXPORT_TYP = "app-export+jwt";
const TOKEN_SECONDS = 120;
export const LIMITS = { ms: 120_000, bytes: 500 * 1024 * 1024 };

/** The apps UMS asks for this export (a data_export row), by name. Only the asker's own school's, also in a group of schools. */
export async function appsForExport(db, e) {
  // A whole school: also apps that are switched off now, because they may still keep its work.
  // Classes: the request names pupils, so only apps that are on at the school.
  return (await db.query(
    `select distinct a.code, a.name, a.export_url from app a join school_app sa on sa.app_code = a.code
      where a.export_url is not null and a.status = 'active'
        and sa.school_id = $2 and ($1 = 'school' or sa.enabled)
      order by a.name`, [e.kind, e.school_id])).rows;
}

/** The classes with the ids of the pupils in them now: apps don't keep class lists. */
export async function classesWithPupils(db, classIds) {
  return (await db.query(
    `select c.id, coalesce(array_agg(cm.person_id order by cm.person_id) filter (where cm.person_id is not null), '{}') as pupils
       from class c left join class_member cm on cm.class_id = c.id and cm.role = 'pupil' and cm.status = 'active'
      where c.id = any($1::uuid[]) group by c.id order by c.id`, [classIds])).rows;
}

/** One school's classes, archived ones too, with its pupils, also those who have left, unless they are a pupil at another school now. */
export async function schoolClasses(db, schoolId) {
  return (await db.query(
    `select c.id, array_agg(distinct cm.person_id order by cm.person_id) as pupils
       from class c join class_member cm on cm.class_id = c.id and cm.role = 'pupil' and cm.status in ('active','left')
       join membership m on m.person_id = cm.person_id and m.school_id = c.school_id and m.role = 'pupil'
      where c.school_id = $1 and (m.status = 'active' or (m.status in ('left','suspended')
        and not exists (select 1 from membership e where e.person_id = cm.person_id and e.school_id <> $1 and e.role = 'pupil' and e.status = 'active')))
      group by c.id order by c.id`, [schoolId])).rows;
}

/** The signed request for one app. classes = null asks for the whole school. */
export async function exportRequest({ app, personId, groupId, classes = null }) {
  const key = await signingKey();
  return new SignJWT({ grp: groupId, scope: classes ? "classes" : "school", ...(classes ? { classes } : {}) })
    .setProtectedHeader({ alg: "RS256", typ: EXPORT_TYP, kid: key.kid })
    .setIssuer(config.publicUrl).setAudience(app).setSubject(personId).setJti(randomUUID())
    .setIssuedAt().setExpirationTime(`${TOKEN_SECONDS}s`)
    .sign(key.privateKey);
}

/** An open file with no name: it is gone when closed, also if UMS stops. */
async function namelessFile() {
  const path = join(tmpdir(), `ums-export-${randomBytes(12).toString("hex")}`);
  const f = await open(path, "wx+", 0o600);
  await unlink(path);
  return f;
}

async function askOne(app, ask) {
  let file;
  try {
    const res = await fetch(app.export_url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(LIMITS.ms),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ request: await exportRequest({ app: app.code, ...ask }) }) });
    if (!res.ok || !/^application\/json\b/i.test(res.headers.get("content-type") ?? "") || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`answered ${res.status}`);
    }
    file = await namelessFile();
    let size = 0, first = "", last = "";
    for await (const part of res.body) {   // throws when the app breaks off
      const b = Buffer.from(part);
      size += b.length;
      if (size > LIMITS.bytes) throw new Error("too large");
      const text = b.toString("latin1").trim();
      if (text) { first ||= text[0]; last = text.at(-1); }
      for (let at = 0; at < b.length;) at += (await file.write(b, at)).bytesWritten;
    }
    if (first !== "{" || last !== "}") throw new Error("not a JSON object");
    return { code: app.code, name: app.name, ok: true, size, file };
  } catch (err) {
    await file?.close().catch(() => {});
    console.error(`[exports] no work from ${app.code}: ${err.name === "TimeoutError" ? "took too long" : why(err)}`);
    return { code: app.code, name: app.name, ok: false };
  }
}

/** Asks every app at the same time. Each answer: { code, name, ok, file }. Close them with closeParts. */
export const askApps = (apps, ask) => Promise.all(apps.map((a) => askOne(a, ask)));

export const closeParts = (parts) => Promise.all(parts.map((p) => p.file?.close().catch(() => {})));

/** The download, piece by piece: UMS's own data with each app's answer under "apps". */
export async function* exportJson(data, parts) {
  if (!parts.length) { yield JSON.stringify(data); return; }
  yield `${JSON.stringify(data).slice(0, -1)},"apps":{`;
  for (const [i, p] of parts.entries()) {
    yield `${i ? "," : ""}${JSON.stringify(p.code)}:`;
    if (!p.ok) { yield JSON.stringify({ missing: true, note: `${p.name} didn't answer, so its work is NOT in this file. Ask for a new export.` }); continue; }
    const buf = Buffer.alloc(64 * 1024);
    for (let at = 0; at < p.size;) {
      const { bytesRead } = await p.file.read(buf, 0, buf.length, at);
      if (!bytesRead) throw new Error("export part ended early");
      at += bytesRead;
      yield Buffer.from(buf.subarray(0, bytesRead));
    }
  }
  yield "}}";
}
