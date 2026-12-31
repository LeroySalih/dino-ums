// The UMS home page, the Terms and Conditions and the Privacy Statement, and
// the record of who accepted which version (docs/design/09-legal.md).
//
// Each installation has its own documents, Markdown files in ../legal/<name>/
// (sa, uk; UMS_INSTALLATION). One country's text is never shown for another's:
// UMS doesn't start when a file is missing (checkLegalFiles). Each file starts
// with a small front matter block:
//   ---
//   title: Terms and Conditions
//   version: 2026-12-05-draft
//   effective: "[date to be set]"
//   ---
// Change the version whenever the meaning changes: accounts that accepted an
// older version then show needs_acceptance in GET /v1/me. Parents and pupils
// who signed up alone are asked at their next sign-in (/account/terms).
import express from "express";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { audit } from "./people.js";
import { installation } from "./installation.js";
import { isPreview } from "./mailer.js";
import { REGIONS, pupilNoticeVersions } from "./pupilnotice.js";

export const DOCS = ["terms", "privacy"];
const LEGAL_ROOT = new URL("../legal/", import.meta.url);
/** Every file an installation needs in legal/<name>/. */
export const LEGAL_FILES = [...DOCS, "school-agreement", "pupils-ks2", "pupils-ks3-5", "pupils-no-school", "pupils-apps"];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Splits "---\nkey: value\n---\nbody" into { meta, body }. */
export function parseFrontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
  }
  return { meta, body: text.slice(m[0].length) };
}

const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
  .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

/**
 * Markdown to HTML for the small subset the legal files use: ## and ###
 * headings, paragraphs, numbered lists (with "   - " bullets inside an item),
 * "- " lists, tables, **bold** and [links](https://…). Everything is escaped first.
 */
export function renderMarkdown(md) {
  const out = [];
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const slug = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let h;
    if ((h = /^(#{2,3})\s+(.*)$/.exec(line))) {
      const lvl = h[1].length;
      out.push(`<h${lvl} id="${slug(h[2])}">${inline(h[2])}</h${lvl}>`);
      i++;
      continue;
    }
    if (line.startsWith("|")) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
      const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const [head, , ...body] = rows;
      out.push(`<div class="lg-tablewrap"><table><thead><tr>${cells(head).map((c) => `<th scope="col">${inline(c)}</th>`).join("")}</tr></thead><tbody>${
        body.map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^(\d+\.|-)\s/.test(line)) {
      const ordered = /^\d+\./.test(line);
      const items = [];
      while (i < lines.length && (/^(\d+\.|-)\s/.test(lines[i]) || /^\s+-\s/.test(lines[i]))) {
        const l = lines[i++];
        if (/^\s+-\s/.test(l) && items.length) items[items.length - 1].sub.push(l.replace(/^\s+-\s+/, ""));
        else items.push({ text: l.replace(/^(\d+\.|-)\s+/, ""), sub: [] });
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((it) => `<li>${inline(it.text)}${it.sub.length ? `<ul>${it.sub.map((s) => `<li>${inline(s)}</li>`).join("")}</ul>` : ""}</li>`).join("")}</${tag}>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{2,3}\s|\||(\d+\.|-)\s)/.test(lines[i])) para.push(lines[i++].trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("\n");
}

const texts = new Map();
/** One legal file of this installation as { meta, body, raw }. Read once; a new version needs a restart (a deploy does that). */
export function legalText(name, inst = installation(), root = LEGAL_ROOT) {
  const url = new URL(`${inst.name}/${name}.md`, root);
  if (!texts.has(url.href)) {
    const raw = readFileSync(url, "utf8");
    const { meta, body } = parseFrontMatter(raw);
    if (!meta.title || !meta.version) throw new Error(`legal/${inst.name}/${name}.md needs a title and a version`);
    texts.set(url.href, { meta, body, raw });
  }
  return texts.get(url.href);
}

/** Throws unless this installation has every legal file. server.js calls it before anything else, so UMS doesn't start without them. */
export function checkLegalFiles(inst = installation(), root = LEGAL_ROOT) {
  for (const f of LEGAL_FILES) {
    try { legalText(f, inst, root); } catch (e) {
      throw new Error(e.code === "ENOENT" ? `The "${inst.name}" installation has no legal/${inst.name}/${f}.md: UMS won't start without it` : e.message);
    }
  }
}

/** A document for this installation, ready to show. */
export function legalDoc(name, inst = installation()) {
  const { meta, body } = legalText(name, inst);
  return { name, title: meta.title, version: meta.version, effective: meta.effective ?? null, html: renderMarkdown(body) };
}

/** The school data agreement (docs/design/10-school-agreements.md). A placeholder until Leroy's DPA is written. */
export const schoolAgreement = () => legalDoc("school-agreement");

/** { terms: "<version>", privacy: "<version>" }: what a person agrees to now. */
export const currentVersions = () => Object.fromEntries(DOCS.map((d) => [d, legalText(d).meta.version]));

/**
 * Records that an account accepted the documents. versions comes from the form
 * the person ticked (so a deploy between showing and ticking records what they
 * saw). Repeat acceptance of the same version is ignored.
 */
export async function recordAcceptance(db, { accountId, versions, via = "ums", context, ip = null }) {
  const rows = [];
  for (const doc of DOCS) {
    const version = versions?.[doc];
    if (!version) continue;
    const r = await db.query(
      `insert into legal_acceptance (account_id, document, version, context, via, ip)
       values ($1,$2,$3,$4,$5,$6) on conflict (account_id, document, version) do nothing returning *`,
      [accountId, doc, version, context, via, ip]);
    if (r.rowCount) rows.push(r.rows[0]);
  }
  if (rows.length) {
    await audit(db, { actorAccount: accountId, capacity: "self", via, action: "legal.accept", targetType: "account",
      targetId: accountId, after: { context, versions: Object.fromEntries(rows.map((r) => [r.document, r.version])) } });
  }
  return rows;
}

/**
 * Someone who agreed to the documents for themselves, not through a school: a
 * parent (their own sign-up, or linked to a child), or a pupil who signed up
 * alone. Never a child a parent set up: the parent agreed for them.
 */
export async function isHomeUser(db, accountId) {
  return (await db.query(
    `select 1 from account a where a.id = $1 and a.home_parent_account_id is null
        and (a.self_signed_up_at is not null or a.parent_signed_up_at is not null
          or exists (select 1 from person p join guardianship g on g.guardian_person_id = p.id and g.status = 'active' where p.account_id = a.id))`, [accountId])).rowCount > 0;
}

/** Must a parent or a self-signed-up pupil agree to a new version first (/account/terms)? */
export async function homeTermsDue(db, accountId) {
  return (await isHomeUser(db, accountId)) && (await acceptanceStatus(db, accountId)).needs_acceptance;
}

/** What an account accepted last, against the current versions. */
export async function acceptanceStatus(db, accountId) {
  const last = (await db.query(
    `select distinct on (document) document, version, accepted_at from legal_acceptance
      where account_id = $1 order by document, accepted_at desc`, [accountId])).rows;
  const byDoc = Object.fromEntries(last.map((r) => [r.document, r]));
  const docs = Object.fromEntries(DOCS.map((d) => [d, {
    current_version: legalText(d).meta.version,
    accepted_version: byDoc[d]?.version ?? null,
    accepted_at: byDoc[d]?.accepted_at ?? null,
    url: `${config.publicUrl}/legal/${d}`,
  }]));
  // School staff and people at home accept the documents; school pupils and
  // children a parent set up do not.
  const staff = (await db.query(
    `select 1 from person p join membership m on m.person_id = p.id
      where p.account_id = $1 and m.role <> 'pupil' and m.status in ('active','pending','invited') limit 1`, [accountId])).rowCount > 0;
  const applies = staff || (await isHomeUser(db, accountId));
  // Any row with the current version counts, also when a different one was accepted later.
  const current = (await db.query(
    `select count(*)::int as n from legal_acceptance where account_id = $1
        and ((document = 'terms' and version = $2) or (document = 'privacy' and version = $3))`,
    [accountId, docs.terms.current_version, docs.privacy.current_version])).rows[0].n;
  return { ...docs, applies, needs_acceptance: applies && current < DOCS.length, accept_url: `${config.publicUrl}/account/terms` };
}

/** The tick box that teacher and school forms show. Its value carries the versions shown. */
export function agreeBox({ checked = false } = {}) {
  const v = currentVersions();
  return `<label class="kp-check lg-agree"><input class="kp-checkbox" type="checkbox" name="agree" value="${esc(`terms:${v.terms};privacy:${v.privacy}`)}" required${checked ? " checked" : ""}>
<span>I agree to the <a href="/legal/terms" target="_blank" rel="noopener">Terms and Conditions</a> and I have read the <a href="/legal/privacy" target="_blank" rel="noopener">Privacy Statement</a>.</span></label>`;
}

/**
 * The versions from a ticked agree box, or null if it was not ticked. These
 * are the versions the form showed, which may be one deploy old; a made-up
 * version only means the account shows needs_acceptance later.
 */
export function parseAgree(value) {
  if (typeof value !== "string") return null;
  const m = /^terms:([\w.-]{1,40});privacy:([\w.-]{1,40})$/.exec(value);
  if (!m) return null;
  return { terms: m[1], privacy: m[2] };
}

// --- pages ------------------------------------------------------------------

/** The site page frame. signedIn pages are never cached and have no indexing. */
// Stylesheets are cached for a day; a new version of legal.css gets a new address.
const CLASS_JS_V = createHash("sha256").update(readFileSync(new URL("../public/js/class-table.js", import.meta.url))).digest("hex").slice(0, 10);
const FILTER_JS_V = createHash("sha256").update(readFileSync(new URL("../public/js/table-filter.js", import.meta.url))).digest("hex").slice(0, 10);
const COPY_JS_V = createHash("sha256").update(readFileSync(new URL("../public/js/copy.js", import.meta.url))).digest("hex").slice(0, 10);
export const DINO_CSS_V = createHash("sha256").update(readFileSync(new URL("../public/css/dino.css", import.meta.url))).digest("hex").slice(0, 10);
export const SIGNUP_CSS_V = createHash("sha256").update(readFileSync(new URL("../public/css/signup.css", import.meta.url))).digest("hex").slice(0, 10);
const LEGAL_CSS_V = createHash("sha256").update(readFileSync(new URL("../public/css/legal.css", import.meta.url))).digest("hex").slice(0, 10);

/** The scripts a page body needs: pages with a class table get its filter and sort script (public/js/class-table.js), and so on. */
export function pageScripts(body) {
  return (body.includes("data-class-grid") ? `\n<script src="/signup/assets/js/class-table.js?v=${CLASS_JS_V}" defer></script>` : "")
    + (body.includes("data-filter-rows=") ? `\n<script src="/signup/assets/js/table-filter.js?v=${FILTER_JS_V}" defer></script>` : "")
    + (body.includes("data-copy=") ? `\n<script src="/signup/assets/js/copy.js?v=${COPY_JS_V}" defer></script>` : "");
}

/**
 * Headers every HTML page gets: caching, no framing, and the content security
 * policy. formTo: the address a form on the page ends up at when that is
 * another site (back to an app); browsers block the form without it.
 */
export function pageHeaders(res, { status = 200, signedIn = false, noStore = false, formTo = null } = {}) {
  const forms = ["'self'", config.keycloak.publicUrl, ...(/^https?:/.test(formTo ?? "") ? [new URL(formTo).origin] : [])].join(" ");
  return res.status(status).type("html").set("Cache-Control", signedIn || noStore ? "no-store" : "public, max-age=300").set("X-Frame-Options", "DENY")
    .set("Content-Security-Policy", `default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; form-action ${forms}`);
}
export const LEGAL_CSS = `/signup/assets/css/legal.css?v=${LEGAL_CSS_V}`;

export function shell(res, { title, body, wide = false, signedIn = false, status = 200, noStore = false, formTo = null }) {
  const scripts = pageScripts(body);
  pageHeaders(res, { status, signedIn, noStore, formTo })
    .send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · mr-salih.org</title>${signedIn ? `\n<meta name="robots" content="noindex, nofollow">` : ""}
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css?v=${DINO_CSS_V}">
<link rel="stylesheet" href="/signup/assets/css/signup.css?v=${SIGNUP_CSS_V}">
<link rel="stylesheet" href="/signup/assets/css/legal.css?v=${LEGAL_CSS_V}">${scripts}</head>
<body class="dino-body"><div class="dino-page">
<header class="dino-bar"><div class="dino-bar-inner"><a class="dino-brand lg-brand" href="/"><img src="/signup/assets/img/dino-mark.png" alt="" width="44" height="35"><span class="dino-word">mr-salih.org</span></a>
<nav class="lg-nav" aria-label="Main"><a href="/legal/terms">Terms</a><a href="/legal/privacy">Privacy</a><a href="/legal/pupils">Pupils</a>${signedIn ? `<a href="/account">My account</a><a href="/account/sign-out">Sign out</a>` : `<a href="/account">Sign in</a>`}</nav></div></header>
<main class="dino-main"><div class="lg-wrap${wide ? " lg-wide" : ""}">${body}</div></main>
${footer()}
</div></body></html>`);
}

/**
 * The footer message: UMS_FOOTER_TEXT from this installation's .env, as plain
 * text. Unset, it names the country this installation keeps its data in.
 */
export function footerText(inst = installation()) {
  return inst.footerText || `mr-salih.org · data kept in ${REGIONS[inst.dataRegion] ?? inst.dataRegion}`;
}

/** Who to write to: the UK's published privacy address, or Leroy's own in Saudi Arabia. */
const contactEmail = () => (installation().name === "uk" ? config.privacyEmail : "leroy@mr-salih.org");

export const footer = () => `<footer class="dino-foot"><div class="dino-foot-inner"><span>${esc(footerText())}</span>
<span class="lg-footlinks"><a href="/legal/terms">Terms and Conditions</a><a href="/legal/privacy">Privacy Statement</a><a href="/legal/pupils">For pupils</a><a href="/concern">Report a concern</a><a href="mailto:${esc(contactEmail())}">Contact</a></span></div></footer>`;

function homePage(res) {
  const on = installation(); // only the ways in that are switched on
  shell(res, { title: "Accounts", wide: true, body: `
<section class="lg-home">
<p class="kp-alert kp-alert-warning lg-pilot" role="note"><strong>This is a pilot site.</strong> This app is undergoing testing.</p>
<p class="dino-eyebrow">One account for every app</p>
<h1 class="lg-h1">Your mr-salih.org account</h1>
<p class="lg-lead">Schools use one account for each teacher and pupil in DINO, The Materials Shop, Kerf, db-sim and our other apps. We keep the data in Saudi Arabia.</p>
<div class="lg-actions">
<a class="kp-btn kp-primary lg-btn" href="/account">Sign in to my account</a>
</div>
${on.school ? `<p class="lg-small"><strong>Teachers:</strong> there is no public sign-up. Your school invites you with an email to your school address. After that, sign in here to see your account and, for school admins, your school.</p>` : ""}
${on.guest || on.teacher ? `<p class="lg-small"><strong>Pupils:</strong>${on.guest ? " you can use most apps as a guest. We keep nothing about guests." : ""}${on.teacher ? " Your teacher gives you a class code when your school uses accounts." : ""}</p>` : ""}
</section>
<section class="lg-cards" aria-label="Documents">
<a class="lg-card" href="/legal/terms"><strong>Terms and Conditions</strong><span>The rules that schools and their staff accept when they join. Version ${esc(legalText("terms").meta.version)}.</span></a>
<a class="lg-card" href="/legal/privacy"><strong>Privacy Statement</strong><span>What data we keep, why, where and for how long. Version ${esc(legalText("privacy").meta.version)}.</span></a>
<a class="lg-card" href="/legal/pupils"><strong>For pupils</strong><span>How we look after your data, in simple words: a Key Stage 2 version and a Key Stages 3 to 5 version.</span></a>
<a class="lg-card" href="/docs/integration"><strong>For app developers</strong><span>How an app adds sign-in with your mr-salih.org account: the integration guide.</span></a>
<a class="lg-card" href="/sign-up-flows"><strong>Sign-up flows</strong><span>How teachers and pupils join: the routes for each app, in diagrams.</span></a>
<a class="lg-card" href="/concern"><strong>Report a concern</strong><span>Worried about your data, or want a copy, a change or it deleted? Here is how to ask.</span></a>
<a class="lg-card" href="mailto:leroy@mr-salih.org"><strong>Contact</strong><span>Questions about your account, privacy or a payment: leroy@mr-salih.org.</span></a>
</section>` });
}

// The UK home page: home accounts as well as schools. Each way in is named only while it is switched on.
function ukHomePage(res) {
  const inst = installation();
  const mail = esc(contactEmail());
  shell(res, { title: "Accounts", wide: true, body: `
<section class="lg-home">
<p class="kp-alert kp-alert-warning lg-pilot" role="note"><strong>This is a pilot site.</strong> This app is undergoing testing.</p>
<p class="dino-eyebrow">One account for every app</p>
<h1 class="lg-h1">Your mr-salih.org account</h1>
<p class="lg-lead">One account signs you in to our learning apps, at school or at home. We keep the data in ${esc(REGIONS[inst.dataRegion] ?? inst.dataRegion)}.</p>
<div class="lg-actions">
<a class="kp-btn kp-primary lg-btn" href="/account">Sign in to my account</a>${inst.selfSignup || inst.parentHomeAccounts ? `
<a class="kp-btn kp-secondary lg-btn" href="/signup">Create an account</a>` : ""}
</div>
${inst.parentHomeAccounts ? `<p class="lg-small"><strong>Parents and carers:</strong> you can make an account for yourself, and one for each of your children.</p>` : ""}
${inst.selfSignup ? `<p class="lg-small"><strong>Pupils ${inst.minSignupAge} years old or over:</strong> you can make your own account to use at home.</p>` : ""}
${inst.school === false ? "" : `<p class="lg-small"><strong>Schools:</strong> your school invites its teachers by email, and gives pupils their accounts or a class code.</p>`}
</section>
<section class="lg-cards" aria-label="Documents">
<a class="lg-card" href="/legal/terms"><strong>Terms and Conditions</strong><span>The rules for using our apps. Version ${esc(legalText("terms").meta.version)}.</span></a>
<a class="lg-card" href="/legal/privacy"><strong>Privacy Statement</strong><span>What information we keep, why, where and for how long. Version ${esc(legalText("privacy").meta.version)}.</span></a>
<a class="lg-card" href="/legal/pupils"><strong>For pupils</strong><span>How we look after your information, in simple words: one version for 7 to 11 years old and one for 11 to 18 years old.</span></a>
<a class="lg-card" href="/docs/integration"><strong>For app developers</strong><span>How an app adds sign-in with your mr-salih.org account: the integration guide.</span></a>
<a class="lg-card" href="/concern"><strong>Report a concern</strong><span>Worried about your data, or want a copy, a change or it deleted? Here is how to ask.</span></a>
<a class="lg-card" href="mailto:${mail}"><strong>Contact</strong><span>Questions about your account, privacy or a payment: ${mail}.</span></a>
</section>` });
}

// Report a concern (GDPR rule 21, Leroy, Dec 20 2026). Every app links here
// (docs/integration/06-rules.md). Plain words: pupils read it too (rule 1).
function concernPage(res) {
  const mail = esc(config.privacyEmail);
  shell(res, { title: "Report a concern", body: `<article class="lg-doc">
<h1 class="lg-h1">Report a concern</h1>
<p class="lg-lead">You can ask what we keep about you, ask for a copy, ask us to fix it, or ask us to delete it. You can also tell us if something worries you.</p>
<h2>If you are a pupil at a school</h2>
<p>Tell your teacher, or anyone at your school you trust. Your school looks after your data and asks us for what you need. We help your school within 5 working days.</p>
<p>If something online worries you or makes you feel unsafe, tell an adult you trust straight away.</p>
<h2>Everyone else</h2>
<p>Parents, teachers and anyone who signed up on their own: email <a href="mailto:${mail}?subject=Report%20a%20concern">${mail}</a>. Say what you would like us to do. Please don't send passwords.</p>
<p>We may ask you to sign in, so we know it is you. We answer within one month.</p>
<p>Parents can cancel in <a href="/account">My account</a>, or email <a href="mailto:unsubscribe@mr-salih.org">unsubscribe@mr-salih.org</a>.</p>
<h2>What you can ask for</h2>
<ul><li>A copy of your data. Signed-in people can also download it from <a href="/account">My account</a>.</li>
<li>To fix something that is wrong.</li>
<li>To delete your data. When we delete it, we also tell every app that uses your account to delete its copy.</li>
<li>To use your data less, or to stop using it.</li></ul>
<h2>If you want to complain</h2>
<p>Anyone can complain about how we use personal data. You can tell us in any way you like; email is quickest. We tell you that we have your complaint within 30 days. Then we look into it, keep you informed and tell you the result.</p>
<p>If your complaint is about data at a school, we pass it to the school straight away and help the school with it.</p>
${installation().dataRegion === "GB" ? `<p>You can also complain to the Information Commissioner's Office (ICO). It looks after people's data rights in the UK. Go to <a href="https://ico.org.uk/make-a-complaint/">ico.org.uk/make-a-complaint</a> or call 0303 123 1113.</p>` : ""}
<p>Read more in the <a href="/legal/privacy">Privacy Statement</a>.</p>
</article>` });
}

// The app integration guide lives in the repository (docs/integration/); this page points to it.
export const GUIDE_URL = "https://github.com/LeroySalih/dino-ums/tree/main/docs/integration";
const GUIDE_FILES = [
  ["README.md", "Start here", "What UMS is, the fixed values (addresses, issuer, token life) and the reading order."],
  ["01-checklist.md", "Checklist", "The steps to do, in order, and who does each one."],
  ["02-sign-in.md", "Sign-in flow", "Keycloak sign-in, choosing a group, the context token, renewal and sign-out."],
  ["03-context-token.md", "Context token", "Every claim in the token, caps and the data states."],
  ["04-api.md", "API", "Every UMS endpoint an app may call, with example requests and answers."],
  ["05-errors.md", "Errors", "Every error code, what it means and what to tell the person."],
  ["06-rules.md", "Rules", "Do and don't: data, sign-up, guests, names, logs and hosting."],
  ["07-testing.md", "Testing", "The fake UMS for your tests, the test list and the testbed."],
  ["08-functions.md", "Function switches", "How your app sends its list of functions, and reads which are switched on in UMS."],
];

function integrationPage(res) {
  const blob = (f) => `https://github.com/LeroySalih/dino-ums/blob/main/docs/integration/${f}`;
  shell(res, { title: "App integration guide", wide: true, body: `
<section class="lg-home">
<p class="dino-eyebrow">For app developers</p>
<h1 class="lg-h1">App integration guide</h1>
<p class="lg-lead">This guide tells a developer, or a coding agent, how to connect an app to mr-salih.org accounts: sign-in through Keycloak, the context token from UMS, the API, the errors and the rules about data. DINO, The Materials Shop, Kerf and db-sim all follow it.</p>
<p class="lg-small">The guide is kept with the UMS code on GitHub, so it always matches what UMS does. Where the guide and the code disagree, the code is correct: tell us so we can fix the guide.</p>
<div class="lg-actions">
<a class="kp-btn kp-primary lg-btn" href="${GUIDE_URL}" rel="noopener">Open the guide on GitHub</a>
</div>
</section>
<section class="lg-cards" aria-label="Parts of the guide">
${GUIDE_FILES.map(([f, t, d]) => `<a class="lg-card" href="${blob(f)}" rel="noopener"><strong>${esc(t)}</strong><span>${esc(d)}</span></a>`).join("\n")}
</section>` });
}

function docPage(res, doc) {
  shell(res, { title: doc.title, body: `<article class="lg-doc">
<h1 class="lg-h1">${esc(doc.title)}</h1>
<p class="lg-meta">Version ${esc(doc.version)} · Effective ${esc(doc.effective ?? "[date to be set]")}</p>
${doc.html}
</article>` });
}

/**
 * UK texts still being agreed, to read on the preview only (legal/drafts/uk/). They stand beside the texts in
 * force and never in their place: nobody is asked to accept one, and no server but a preview shows them.
 * When the final version is in legal/uk/, delete them.
 */
export const DRAFTS = ["school-agreement", "privacy", "pupils-ks3-5", "pupils-ks2"];
const draftDoc = (name) => parseFrontMatter(readFileSync(new URL(`drafts/uk/${name}.md`, LEGAL_ROOT), "utf8"));
function draftPage(res, name) {
  const { meta, body } = draftDoc(name);
  shell(res, { title: `Draft: ${meta.title}`, signedIn: true, body: `<article class="lg-doc">
<p class="kp-alert kp-alert-warning" role="note"><strong>Preview draft, not in force.</strong> Nobody can accept or sign this text. The final version gets its own number and date. Still to change: ${esc(meta.waiting)}.</p>
<h1 class="lg-h1">${esc(meta.title)}</h1>
<p class="lg-meta">Version ${esc(meta.version)}${meta.audience ? ` · ${esc(meta.audience)}` : ""} · <a href="/legal/drafts">All drafts</a></p>
${renderMarkdown(body.replace(/ \{icon=\w+\}/g, "").replace(/^<!--.*-->$/gm, ""))}
</article>` });
}

export const legalRoutes = express.Router();
legalRoutes.use("/legal/drafts", (_req, _res, next) => next(isPreview() ? undefined : "router"));
legalRoutes.get("/legal/drafts", (_req, res) => shell(res, { title: "UK drafts", signedIn: true, body: `<article class="lg-doc"><h1 class="lg-h1">UK drafts</h1>
<p>Texts still being agreed, with the words about parents' email addresses. None is in force.</p>
<ul>${DRAFTS.map((d) => { const { meta } = draftDoc(d); return `<li><a href="/legal/drafts/${d}">${esc(meta.title)}</a>${meta.audience ? `: ${esc(meta.audience)}` : ""}</li>`; }).join("")}</ul></article>` }));
legalRoutes.get("/legal/drafts/:name", (req, res, next) => (DRAFTS.includes(req.params.name) ? draftPage(res, req.params.name) : next()));
legalRoutes.get("/", (_req, res) => (installation().name === "uk" ? ukHomePage : homePage)(res));
legalRoutes.get("/legal", (_req, res) => res.redirect(302, "/"));
legalRoutes.get("/docs/integration", (_req, res) => integrationPage(res));
legalRoutes.get("/concern", (_req, res) => concernPage(res));
legalRoutes.get("/docs", (_req, res) => res.redirect(302, "/docs/integration"));
for (const d of DOCS) {
  legalRoutes.get(`/legal/${d}`, (_req, res) => docPage(res, legalDoc(d)));
  // Plain text for apps or anyone who wants the source.
  legalRoutes.get(`/legal/${d}.md`, (_req, res) => res.type("text/markdown").send(legalText(d).raw));
}
legalRoutes.get("/legal/school-agreement", (_req, res) => docPage(res, schoolAgreement()));
legalRoutes.get("/legal/school-agreement.md", (_req, res) => res.type("text/markdown").send(legalText("school-agreement").raw));
legalRoutes.get("/v1/legal", (_req, res) => res.json({ ...Object.fromEntries(DOCS.map((d) => {
  const { title, version, effective = null } = legalText(d).meta;
  return [d, { title, version, effective, url: `${config.publicUrl}/legal/${d}` }];
})), pupil_notice: pupilNoticeVersions() }));
