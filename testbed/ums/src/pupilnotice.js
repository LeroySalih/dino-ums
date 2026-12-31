// The pupil privacy notice (GDPR design rules 1 and 20, Leroy, Dec 20 2026).
//
// Three versions in simple words: Key Stage 2 (pupils-ks2.md), Key Stages 3 to 5
// (pupils-ks3-5.md) and the class of a teacher without a school (pupils-no-school.md,
// no app boxes), in legal/<installation>/. One notice covers every app, with a
// short box per app (pupils-apps.md). Each comes as a page in the app
// (/legal/pupils/<ks>) and as a one-page illustrated sheet to print
// (/legal/pupils/<ks>/sheet), with the same text.
//
// A pupil sees the notice at their first sign-in, and again when the notice
// changes or when a parent or carer starts (or stops) being able to see their
// progress. Apps get it as pupil_notice in POST /v1/context and GET /v1/me and
// post /v1/me/pupil-notice/seen; or they send the pupil to its show_url with
// ?return_to=<url>, which does both.
//
// The text has two small additions to the legal Markdown:
//   {{region}}, {{regulator}}       filled in from this installation (src/installation.js)
//   ## Heading {icon=name}          the picture beside a section
//   <!-- if schoolPickList --> ... <!-- end -->   a part shown only when that switch is on
import express from "express";
import { jwtVerify, SignJWT } from "jose";
import { config } from "./config.js";
import { signingKey } from "./keys.js";
import { installation } from "./installation.js";
import { legalText, renderMarkdown, shell, LEGAL_CSS, DINO_CSS_V, pageHeaders } from "./legal.js";
import { audit } from "./people.js";
import { PARENT_ITEMS, PARENT_ITEMS_SQL } from "./schoolsettings.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const KEY_STAGES = {
  ks2: { file: "pupils-ks2", label: "Key Stage 2", who: "Years 3 to 6 (and younger)" },
  "ks3-5": { file: "pupils-ks3-5", label: "Key Stages 3 to 5", who: "Years 7 to 13" },
  // Approved, Dec 28 2026 (page 4 of the class agreement, version 2). The
  // class sign-in page shows the same words (themes/dino/login/pupil-class.ftl).
  "no-school": { file: "pupils-no-school", label: "Class of a teacher without a school", who: "You sign in with a class code, a made-up name and a PIN", alone: true },
};

/** Its name and readers on this installation's pages. The UK gives ages, because school years are easy to misread (Leroy, Dec 29 2026). */
const UK_READERS = {
  ks2: { label: "7 to 11 years old", who: "Pupils from 7 to 11 years old, and any child under 13 years old whose parent made their account" },
  "ks3-5": { label: "11 to 18 years old", who: "Pupils from 11 to 18 years old" },
};
const readers = (ks) => (installation().name === "uk" && UK_READERS[ks]) || KEY_STAGES[ks];

export const REGIONS = { SA: "Saudi Arabia", GB: "the United Kingdom" };
const REGULATORS = {
  SA: "the Saudi Data and AI Authority (SDAIA)",
  GB: "the Information Commissioner's Office (ICO), at ico.org.uk",
};

// Line pictures, one per section (24px grid, drawn in the page's colours).
const ICONS = {
  hello: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/>',
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5"/><path d="M12 13v8"/>',
  why: '<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.3h6c0-1 .4-1.8 1-2.3A7 7 0 0 0 12 2z"/>',
  eyes: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.3l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15"/>',
  help: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 7v4"/><path d="M12 14h.01"/>',
  school: '<path d="m4 6 8-4 8 4"/><path d="M18 10v12"/><path d="M6 10v12"/><path d="M2 22h20"/><path d="M10 22v-5h4v5"/><path d="M2 10h20"/>',
  apps: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
};
export const iconSvg = (name) => `<svg class="pn-icon" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name] ?? ICONS.hello}</svg>`;

/** Fills in {{region}} and {{regulator}}, and keeps or drops the switch-dependent parts. */
export function applyInstallation(md, inst = installation()) {
  const kept = md.replace(/<!-- if (\w+) -->\n?([\s\S]*?)<!-- end -->\n?/g, (_m, flag, part) => (inst[flag] ? part : ""));
  return kept
    .replace(/\{\{region\}\}/g, REGIONS[inst.dataRegion] ?? inst.dataRegion)
    .replace(/\{\{regulator\}\}/g, REGULATORS[inst.dataRegion] ?? "the data protection authority in your country");
}

/** "## Heading {icon=x}\n body" parts as [{ heading, icon, id, html }]. */
export function sections(md) {
  const parts = md.split(/^## /m).slice(1);
  return parts.map((p) => {
    const nl = p.indexOf("\n");
    const head = (nl < 0 ? p : p.slice(0, nl)).trim();
    const m = /^(.*?)\s*\{icon=(\w+)\}$/.exec(head);
    const heading = m ? m[1] : head;
    return { heading, icon: m ? m[2] : null, id: heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), html: renderMarkdown(nl < 0 ? "" : p.slice(nl + 1)) };
  });
}

/** The per-app boxes: [{ code, name, html }]. */
export function appBoxes(inst = installation()) {
  const { body } = legalText("pupils-apps", inst);
  return body.split(/^## /m).slice(1).map((p) => {
    const nl = p.indexOf("\n");
    const [code, name] = p.slice(0, nl).split("|").map((s) => s.trim());
    return { code, name, html: renderMarkdown(p.slice(nl + 1)) };
  });
}

/** A key stage's notice for this installation. */
export function notice(ks, inst = installation()) {
  const k = KEY_STAGES[ks];
  if (!k) return null;
  const { meta, body, raw } = legalText(k.file, inst);
  const about = { key_stage: ks, title: meta.title, audience: meta.audience ?? k.who, effective: meta.effective ?? null };
  if (k.alone) return { ...about, version: meta.version, sections: sections(body), apps: [], source: raw };
  const apps = legalText("pupils-apps", inst).meta;
  return {
    ...about,
    // One version for the notice and its app boxes together: a change to either shows it again.
    version: `${meta.version}+apps.${apps.version}`,
    sections: sections(applyInstallation(body, inst)), apps: appBoxes(inst), source: applyInstallation(raw, inst),
  };
}

export const noticeUrl = (ks) => `${config.publicUrl}/legal/pupils/${ks}`;

/** Year 6 and below (or no year known) get the KS2 notice; Year 7 and above the KS3 to KS5 one. */
export function keyStageFor(yearGroup) {
  return Number.isInteger(yearGroup) && yearGroup >= 7 ? "ks3-5" : "ks2";
}

// What a parent can see: progress, details the school keeps and has opened to
// parents (additional fields, src/pupilfields.js), both or nothing.
const PARENT_TEXT = {
  ks2: { yes: "Your parent or carer can see how you are getting on in the apps.",
    both: "Your parent or carer can see how you are getting on in the apps. They can also see some details your school keeps about you.",
    details: "Your parent or carer can see some details your school keeps about you.",
    no: "No parent or carer can see your work yet. If your school links one, we will tell you." },
  "ks3-5": { yes: "A parent or carer is linked to your account. They can see your progress and activity in the apps.",
    both: "A parent or carer is linked to your account. They can see your progress and activity in the apps. They can also see some details your school keeps about you.",
    details: "A parent or carer is linked to your account. They can see some details your school keeps about you.",
    no: "No parent or carer can see your progress now. If your school links one, we will tell you here first." },
};

// Only Maths Ranger keeps working out, and parents never see it from practice a pupil chose. Leroy agreed these words, Dec 30
// 2026, without "and extra practice", added when Leroy said that the school's one switch covers both: those need Leroy's yes before live.
const WORKING_OUT_TEXT = " They can also see your working out in Maths Ranger, in tests and extra practice you have handed in.";
// Only Reading Ranger has written answers. Suggested by its project, Dec 31 2026: these words need Leroy's yes before live.
const WRITTEN_ANSWERS_TEXT = " They can also see the answers you write in Reading Ranger, in tests you have handed in.";
/** What the notice and the sign both add, in the same words (rule 20). */
const alsoSees = (items) => (items?.working_out ? WORKING_OUT_TEXT : "") + (items?.written_answers ? WRITTEN_ANSWERS_TEXT : "");

// A pupil in a class without a school (src/noschool.js) has a notice of their own,
// whatever the class's year group: nobody knows their age (rule 25).
const NO_SCHOOL_TEXT = "Work in this class is deleted 90 days after the class was last used.";

/** Parents of a home account (no school, so nobody chose) see these. */
const HOME_ITEMS = ["scores", "practice", "topics"];
/** Items about the pupil's own progress: averages are about others. */
const OWN_ITEMS = PARENT_ITEMS.filter((i) => i !== "averages");

/**
 * What a parent or carer who can sign in now sees of this pupil: { progress, details, items }.
 * Rule 20: the sign on the pupil's screen says this, so it must be true. A link that has
 * ended, a school with parent access off, a child who has left and a parent whose
 * account is closed or suspended don't count. items follows what the pupil's schools
 * let parents see (src/schoolsettings.js): true if any of them does.
 */
export async function parentSees(db, accountId) {
  const r = (await db.query(
    `with link as (select p.id as pupil, g.can_view_progress, pg.kind = 'home' as home from person p join "group" pg on pg.id = p.group_id
         join guardianship g on g.pupil_person_id = p.id and g.status = 'active'
         join person gp on gp.id = g.guardian_person_id and gp.status = 'active'
         join account ga on ga.id = gp.account_id and ga.status = 'active'
        where p.account_id = $1 and p.status = 'active' and child_visible(p.id))
     select coalesce((select bool_or(home) from link where can_view_progress), false) as home,
            (select json_agg(${PARENT_ITEMS_SQL}) from school s where s.status = 'active' and exists (select 1 from link l join membership m
               on m.person_id = l.pupil and m.role = 'pupil' and m.status = 'active' where l.can_view_progress and m.school_id = s.id)) as schools,
            exists (select 1 from link l join membership m on m.person_id = l.pupil and m.role = 'pupil' and m.status = 'active'
                      join school s on s.id = m.school_id and s.access_rules = 'on' and s.parent_access
                      join pupil_field f on f.school_id = s.id
                      join pupil_field_role fr on fr.field_key = f.key and fr.role = 'guardian') as details`, [accountId])).rows[0];
  const items = Object.fromEntries(PARENT_ITEMS.map((i) => [i, Boolean((r.home && HOME_ITEMS.includes(i)) || r.schools?.some((s) => s[i]))]));
  return { progress: OWN_ITEMS.some((i) => items[i]), details: r.details, items };
}

/** The small sign that stays on a pupil's screen while a parent can see something (rule 20), or null. */
export const parentSign = ({ progress, details, items }) => {
  const sign = progress && details ? "Your parent can see your progress and some details about you"
    : progress ? "Your parent can see your progress" : details ? "Your parent can see some details about you" : null;
  const also = alsoSees(items);
  return sign && also ? `${sign}.${also}` : sign;
};

/**
 * The notice a signed-in account should see, or { applies: false } for anyone
 * who is not a pupil. needs_showing is true until the pupil has seen this
 * version with the same parent situation. The version ends in "+details" while a
 * parent can see details the school keeps, "+working-out" while a parent can
 * see working out and "+written-answers" while they can see written answers, so a school that opens one shows the notice again.
 */
export async function pupilNoticeStatus(db, accountId) {
  const r = (await db.query(
    `select max(m.year_group)::int as year_group,
            max(c.year_group)::int as class_year,
            -- A school that lets parents see none of the items shows them no progress.
            bool_or(g.id is not null and exists (select 1 from membership pm join school s on s.id = pm.school_id, json_each_text(${PARENT_ITEMS_SQL}) i
                      where pm.person_id = p.id and pm.role = 'pupil' and pm.status in ('active','pending') and i.key <> 'averages' and i.value = 'true')) as parent,
            bool_or(gr.kind = 'no_school') as no_school
       from person p join "group" gr on gr.id = p.group_id
       join membership m on m.person_id = p.id and m.role = 'pupil' and m.status in ('active','pending')
       left join class_member cm on cm.person_id = p.id and cm.role = 'pupil' and cm.status = 'active'
       left join class c on c.id = cm.class_id
       left join guardianship g on g.pupil_person_id = p.id and g.status = 'active' and g.can_view_progress and parent_access_allowed(p.id)
      where p.account_id = $1 and p.status = 'active'`, [accountId])).rows[0];
  const isSchoolPupil = (await db.query(
    `select 1 from person p join membership m on m.person_id = p.id
      where p.account_id = $1 and p.status = 'active' and m.role = 'pupil' and m.status in ('active','pending') limit 1`, [accountId])).rowCount > 0;
  // Pupils outside a school (GDPR days 6 and 7): 13+ who signed up alone, and
  // under-13s a parent set up at home (the parent sees their progress).
  const acc = (await db.query(`select self_signed_up_at is not null as self, home_parent_account_id is not null as home_child from account where id = $1`, [accountId])).rows[0];
  if (!isSchoolPupil && !acc?.self && !acc?.home_child) return { applies: false };
  const ks = r.no_school ? "no-school" : isSchoolPupil ? keyStageFor(r.year_group ?? r.class_year ?? null) : acc.home_child ? "ks2" : "ks3-5";
  const progress = Boolean(r.parent) || Boolean(acc?.home_child);
  const details = (await db.query(
    `select 1 from person p
       join membership m on m.person_id = p.id and m.role = 'pupil' and m.status = 'active'
       join school s on s.id = m.school_id and s.access_rules = 'on' and s.parent_access
       join guardianship g on g.pupil_person_id = p.id and g.status = 'active' and parent_access_allowed(p.id)
       join pupil_field f on f.school_id = s.id
       join pupil_field_role fr on fr.field_key = f.key and fr.role = 'guardian'
      where p.account_id = $1 and p.status = 'active' limit 1`, [accountId])).rowCount > 0;
  const parentCanSee = progress || details;
  const sees = await parentSees(db, accountId);
  const n = notice(ks);
  // Rule 20: a pupil hears that a parent can see their working out or written answers before they write any more.
  const workingOut = progress && sees.items.working_out, writtenAnswers = progress && sees.items.written_answers;
  const version = n.version + (details ? "+details" : "") + (workingOut ? "+working-out" : "") + (writtenAnswers ? "+written-answers" : "");
  const seen = (await db.query(
    `select seen_at from pupil_notice_seen where account_id = $1 and key_stage = $2 and version = $3 and parent_can_see = $4`,
    [accountId, ks, version, parentCanSee])).rows[0];
  return {
    applies: true, key_stage: ks, version, title: n.title,
    url: noticeUrl(ks), sheet_url: `${noticeUrl(ks)}/sheet`,
    parent_can_see: parentCanSee, parent_can_see_progress: sees.progress, parent_can_see_details: sees.details, parent_sees: sees.items, parent_text: r.no_school ? NO_SCHOOL_TEXT : PARENT_TEXT[ks][progress && details ? "both" : details ? "details" : progress ? "yes" : "no"] + (progress ? alsoSees(sees.items) : ""),
    needs_showing: !seen, seen_at: seen?.seen_at ?? null,
  };
}

// --- shown straight after signing in to an app -------------------------------------
//
// UMS's own pages always ask for the password again, and a pupil with a card
// or a class code has none to type there. So an app gets show_url with
// pupil_notice: a page for this pupil and this app only, for 10 minutes, that
// needs no sign-in. It shows the notice and whether a parent can see their
// progress (no name), and can do nothing but record that they read it.
const SHOW_TYP = "pupil-notice+jwt";
export const SHOW_MINUTES = 10;

/** pupil_notice for an app's answer: with show_url while the pupil still has to see it. */
export async function noticeForApp(db, accountId, appCode) {
  const st = await pupilNoticeStatus(db, accountId);
  if (!st.applies || !st.needs_showing) return st;
  const key = await signingKey();
  const token = await new SignJWT({ app: appCode }).setProtectedHeader({ alg: "RS256", typ: SHOW_TYP, kid: key.kid })
    .setIssuer(config.publicUrl).setAudience(`${config.publicUrl}/pupil-notice`).setSubject(accountId)
    .setIssuedAt().setExpirationTime(`${SHOW_MINUTES}m`).sign(key.privateKey);
  return { ...st, show_url: `${config.publicUrl}/pupil-notice/${token}` };
}

/** { accountId, app } from a show_url's token, or null when it is wrong or too old. */
export async function readShowToken(token) {
  try {
    const key = await signingKey();
    const { payload } = await jwtVerify(String(token), key.publicKey, { issuer: config.publicUrl, audience: `${config.publicUrl}/pupil-notice`, typ: SHOW_TYP, algorithms: ["RS256"] });
    return { accountId: payload.sub, app: payload.app };
  } catch { return null; }
}

/** Records that the pupil saw the notice they were shown. Returns the status after. */
export async function markPupilNoticeSeen(db, accountId, { key_stage, version, parent_can_see } = {}, { via = "ums" } = {}) {
  const now = await pupilNoticeStatus(db, accountId);
  if (!now.applies) throw Object.assign(new Error("Only pupils see the pupil notice"), { status: 409, code: "not_a_pupil" });
  if (key_stage !== now.key_stage || version !== now.version || Boolean(parent_can_see) !== now.parent_can_see) {
    throw Object.assign(new Error(`Show the current notice: key_stage ${now.key_stage}, version ${now.version}, parent_can_see ${now.parent_can_see}`),
      { status: 409, code: "not_current_version" });
  }
  const r = await db.query(
    `insert into pupil_notice_seen (account_id, key_stage, version, parent_can_see, via) values ($1,$2,$3,$4,$5)
     on conflict (account_id, key_stage, version, parent_can_see) do nothing returning id`,
    [accountId, now.key_stage, now.version, now.parent_can_see, via]);
  if (r.rowCount) {
    await audit(db, { actorAccount: accountId, capacity: "self", via, action: "pupil_notice.seen", targetType: "account", targetId: accountId,
      after: { key_stage: now.key_stage, version: now.version, parent_can_see: now.parent_can_see } });
  }
  return pupilNoticeStatus(db, accountId);
}

// --- pages ------------------------------------------------------------------

/** The notice's sections and app boxes as HTML (the same text for the page, the sheet and the first sign-in screen). */
export function noticeHtml(n, { parentText = null, headingTag = "h2" } = {}) {
  const sec = n.sections.map((s) => `<section class="pn-section" id="${esc(s.id)}">
<${headingTag} class="pn-h">${iconSvg(s.icon)}<span>${esc(s.heading)}</span></${headingTag}>
${s.html}${parentText && s.icon === "eyes" ? `\n<p class="pn-parent" role="status"><strong>${esc(parentText)}</strong></p>` : ""}
</section>`).join("\n");
  const apps = !n.apps.length ? "" : `<section class="pn-section pn-apps" id="apps">
<${headingTag} class="pn-h">${iconSvg("apps")}<span>What each app keeps</span></${headingTag}>
<div class="pn-boxes">${n.apps.map((a) => `<div class="pn-box" id="app-${esc(a.code)}"><strong>${esc(a.name)}</strong>${a.html}</div>`).join("")}</div>
</section>`;
  return `${sec}\n${apps}`;
}

function otherLink(ks) {
  const other = ks === "ks2" ? "ks3-5" : "ks2";
  return `<a href="/legal/pupils/${other}">${esc(readers(other).label)} version</a>`;
}

/** The Saudi notices fit one page; the UK's text for older pupils prints on two. */
const sheetWord = () => (installation().name === "uk" ? "sheet" : "one-page sheet");

function noticePage(res, ks) {
  const n = notice(ks);
  shell(res, { title: `${n.title} (${readers(ks).label})`, body: `<article class="lg-doc pn-doc">
<p class="dino-eyebrow">For pupils · ${esc(readers(ks).label)}</p>
<h1 class="lg-h1">${esc(n.title)}</h1>
<p class="lg-meta">Version ${esc(n.version)} · Effective ${esc(n.effective ?? "[date to be set]")} · ${otherLink(ks)} · <a href="/legal/pupils/${ks}/sheet">Print the ${sheetWord()}</a></p>
${noticeHtml(n)}
<p class="lg-small">Adults: our full <a href="/legal/privacy">Privacy Statement</a> has the details.</p>
</article>` });
}

/** The one-page illustrated sheet: the same text, two columns, sized for A4 when printed. */
function sheetPage(res, ks) {
  const n = notice(ks);
  pageHeaders(res).send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(n.title)} (${esc(readers(ks).label)}) · mr-salih.org</title>
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css?v=${DINO_CSS_V}">
<link rel="stylesheet" href="${LEGAL_CSS}"></head>
<body class="pn-sheet pn-${esc(ks)}"><main class="pn-page">
<header class="pn-top"><img src="/signup/assets/img/dino-mark.png" alt="" width="55" height="44">
<div><h1>${esc(n.title)}</h1><p>For pupils · ${esc(readers(ks).label)} · mr-salih.org</p></div></header>
<div class="pn-grid">${noticeHtml(n, { headingTag: "h2" })}</div>
<footer class="pn-foot">Read it online: ${esc(noticeUrl(ks))} · Version ${esc(n.version)}</footer>
</main></body></html>`);
}

function choosePage(res) {
  shell(res, { title: "Privacy notice for pupils", wide: true, body: `
<section class="lg-home">
<p class="dino-eyebrow">For pupils</p>
<h1 class="lg-h1">How we look after your data</h1>
<p class="lg-lead">One notice covers every mr-salih.org app. Pick the one for your year.</p>
</section>
<section class="lg-cards" aria-label="Versions">
${Object.entries(KEY_STAGES).filter(([, k]) => !k.alone || installation().teacherNoSchool).map(([ks]) => `<a class="lg-card" href="/legal/pupils/${ks}"><strong>${esc(readers(ks).label)}</strong><span>${esc(readers(ks).who)}. Also as a ${sheetWord()} to print.</span></a>`).join("\n")}
</section>` });
}

export const pupilNoticeRoutes = express.Router();
pupilNoticeRoutes.get("/legal/pupils", (_req, res) => choosePage(res));
for (const ks of Object.keys(KEY_STAGES)) {
  pupilNoticeRoutes.get(`/legal/pupils/${ks}`, (_req, res) => noticePage(res, ks));
  pupilNoticeRoutes.get(`/legal/pupils/${ks}/sheet`, (_req, res) => sheetPage(res, ks));
  pupilNoticeRoutes.get(`/legal/pupils/${ks}.md`, (_req, res) => res.type("text/markdown").send(notice(ks).source));
}
pupilNoticeRoutes.get("/legal/pupils-apps.md", (_req, res) => res.type("text/markdown").send(legalText("pupils-apps").raw));

/** For GET /v1/legal. */
export const pupilNoticeVersions = () => Object.fromEntries(Object.keys(KEY_STAGES).map((ks) => {
  const n = notice(ks);
  return [ks, { title: n.title, audience: n.audience, version: n.version, effective: n.effective, url: noticeUrl(ks), sheet_url: `${noticeUrl(ks)}/sheet` }];
}));
