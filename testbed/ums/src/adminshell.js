// The admin-style frame for UMS's signed-in pages (Leroy, Dec 19 2026): a left
// menu with every place the signed-in person may go, and the page on the right.
//
//   Site admin    Schools, Apps, People, Emails to parents, Audit log, Retention,
//                 Installation, What's new   (site admins only)
//   My schools    each school the person is a school admin of
//   Me            My account, My classes (a teacher without a school), Pupils waiting to join and
//                 Parents' email addresses (staff)
//
// The page that is open is marked aria-current="page". A page with parts of its
// own (a school's sections) passes them as `sub`; they show under its menu item.
// On narrow screens the menu folds away behind a "Menu" button, with no script
// (a checkbox and its label). Public pages (home, legal) keep shell() in legal.js.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parentSees, parentSign } from "./pupilnotice.js";
import { DINO_CSS_V, LEGAL_CSS, footer, pageHeaders, pageScripts } from "./legal.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ADMIN_CSS_V = createHash("sha256").update(readFileSync(new URL("../public/css/admin.css", import.meta.url))).digest("hex").slice(0, 10);

// Line icons in the style of Lucide (ISC), as on the row buttons.
const NAV_ICONS = {
  schools: '<path d="M14 22v-4a2 2 0 1 0-4 0v4"/><path d="m18 10 4 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8l4-2"/><path d="M18 5v17"/><path d="m4 6 8-4 8 4"/><path d="M6 5v17"/><circle cx="12" cy="9" r="2"/>',
  apps: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  people: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  audit: '<path d="M15 12h-5"/><path d="M15 8h-5"/><path d="M19 17V5a2 2 0 0 0-2-2H4"/><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"/>',
  school: '<path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/>',
  account: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  join: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/>',
  signout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  retention: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  flows: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5"/><path d="M15 12H3"/>',
  functions: '<rect width="20" height="12" x="2" y="6" rx="6"/><circle cx="16" cy="12" r="2"/>',
  installation: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  whatsnew: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-10 6L2 7"/>',
  menu: '<path d="M4 12h16"/><path d="M4 6h16"/><path d="M4 18h16"/>',
};
const navIcon = (name) => `<svg class="adm-ico" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${NAV_ICONS[name]}</svg>`;

/**
 * What the menu needs to know about the signed-in account: the schools it is
 * a school admin of, and whether it is staff anywhere (for join requests).
 */
export async function menuFor(db, account) {
  const ownClasses = (await db.query(
    `select 1 from person p join "group" g on g.id = p.group_id and g.kind = 'no_school' join membership m on m.person_id = p.id and m.role = 'teacher'
      where p.account_id = $1 and p.status = 'active' limit 1`, [account.id])).rowCount > 0;
  const rows = (await db.query(
    `select s.id, s.name, bool_or(m.role = 'school_admin') as admin, bool_or(m.role in ('teacher','school_admin')) as staff
       from person p join membership m on m.person_id = p.id and m.status = 'active'
       join school s on s.id = m.school_id and not s.is_personal
      where p.account_id = $1 and p.status = 'active' group by s.id, s.name order by s.name`, [account.id])).rows;
  return {
    isSiteAdmin: Boolean(account.is_platform_admin),
    login: account.email ?? account.username ?? "",
    adminOf: rows.filter((r) => r.admin).map((r) => ({ id: r.id, name: r.name })),
    staff: rows.some((r) => r.staff),
    ownClasses,
    // Rule 20: stays on a pupil's screen while a parent can see something of theirs.
    parentSign: parentSign(await parentSees(db, account.id)),
  };
}

/** Which menu item a path belongs to. */
export function activeItem(path) {
  const p = String(path ?? "").split("?")[0];
  if (p === "/admin" || p.startsWith("/admin/schools")) return "admin:schools";
  if (p.startsWith("/admin/apps")) return "admin:apps";
  if (p.startsWith("/admin/people")) return "admin:people";
  if (p.startsWith("/admin/parent-emails")) return "admin:parentemails";
  if (p.startsWith("/admin/audit")) return "admin:audit";
  if (p.startsWith("/admin/sign-in-flows")) return "admin:flows";
  if (p.startsWith("/admin/functions")) return "admin:functions";
  if (p.startsWith("/admin/installation")) return "admin:installation";
  if (p.startsWith("/admin/retention")) return "admin:retention";
  if (p.startsWith("/admin/whats-new")) return "admin:whatsnew";
  const school = /^\/school\/([0-9a-f-]{36})/i.exec(p);
  if (school) return `school:${school[1].toLowerCase()}`;
  if (p.startsWith("/account/join-requests")) return "me:join";
  if (p.startsWith("/account/parent-emails")) return "me:parents";
  if (p.startsWith("/account/classes")) return "me:classes";
  if (p.startsWith("/account")) return "me:account";
  return "";
}

/** The left menu. `sub` is [{ href, label, current }] shown under the open item. */
export function sideMenu(menu, { path, sub = null, subLabel = "Sections", subTitle = "" } = {}) {
  const active = activeItem(path);
  const subList = () => (sub?.length ? `${subTitle ? `<p class="adm-sub-h">${esc(subTitle)}</p>` : ""}<ul class="adm-sub" aria-label="${esc(subLabel)}">${sub.map((x) =>
    `<li><a href="${esc(x.href)}"${x.current ? ` aria-current="page" class="is-active"` : ""}>${esc(x.label)}</a></li>`).join("")}</ul>` : "");
  // The open item is marked as the current page only when none of its parts is.
  const item = (key, href, icon, label) => {
    const on = key === active;
    const current = on && !sub?.some((x) => x.current);
    return `<li${on ? ` class="is-open"` : ""}><a class="adm-item${on ? " is-active" : ""}" href="${esc(href)}"${current ? ` aria-current="page"` : ""}>${navIcon(icon)}<span>${esc(label)}</span></a>${on ? subList() : ""}</li>`;
  };
  const groups = [];
  if (menu?.isSiteAdmin) {
    groups.push(["Site admin", [item("admin:schools", "/admin", "schools", "Schools"), item("admin:apps", "/admin/apps", "apps", "Apps"),
      item("admin:flows", "/admin/sign-in-flows", "flows", "Sign In Flows"),
      item("admin:functions", "/admin/functions", "functions", "Functions"),
      item("admin:people", "/admin/people", "people", "People"),
      item("admin:parentemails", "/admin/parent-emails", "mail", "Emails to parents"), item("admin:audit", "/admin/audit", "audit", "Audit log"),
      item("admin:retention", "/admin/retention", "retention", "Retention"),
      item("admin:installation", "/admin/installation", "installation", "Installation"),
      item("admin:whatsnew", "/admin/whats-new", "whatsnew", "What's new")]]);
  }
  if (menu?.adminOf?.length) {
    groups.push(["My schools", menu.adminOf.map((s) => item(`school:${String(s.id).toLowerCase()}`, `/school/${s.id}`, "school", s.name))]);
  }
  groups.push(["Me", [item("me:account", "/account", "account", "My account"), ...(menu?.ownClasses ? [item("me:classes", "/account/classes", "people", "My classes")] : []), ...(menu?.staff ? [item("me:join", "/account/join-requests", "join", "Pupils waiting to join"), item("me:parents", "/account/parent-emails", "mail", "Parents' email addresses")] : [])]]);
  return `<nav class="adm-nav" aria-label="Main">${groups.map(([h, items]) => `<p class="adm-nav-h">${esc(h)}</p><ul class="adm-list">${items.join("")}</ul>`).join("")}</nav>`;
}

/**
 * A signed-in page in the admin frame. `menu` comes from menuFor(); without it
 * (a refusal before the account is known) the menu shows only "Me".
 */
export function adminShell(res, { title, body, menu = null, path = "", sub = null, subLabel, subTitle, status = 200, formTo = null }) {
  const scripts = pageScripts(body);
  pageHeaders(res, { status, signedIn: true, formTo }).send(`<!doctype html>
<html class="dino" lang="en" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · mr-salih.org</title>
<meta name="robots" content="noindex, nofollow">
<link rel="icon" href="/signup/assets/img/favicon.ico">
<link rel="stylesheet" href="/signup/assets/css/dino.css?v=${DINO_CSS_V}">
<link rel="stylesheet" href="${LEGAL_CSS}">
<link rel="stylesheet" href="/signup/assets/css/admin.css?v=${ADMIN_CSS_V}">${scripts}</head>
<body class="dino-body adm-body">
<input class="adm-menu-toggle" type="checkbox" id="adm-menu" aria-label="Show the menu">
<div class="adm">
<aside class="adm-side">
<div class="adm-brand"><a class="dino-brand" href="/account"><img src="/signup/assets/img/dino-mark.png" alt="" width="36" height="29"><span class="dino-word">mr-salih.org</span></a>
<label class="adm-menu-btn" for="adm-menu">${navIcon("menu")}<span>Menu</span></label></div>
<div class="adm-menu">
${sideMenu(menu, { path, sub, subLabel, subTitle })}
<div class="adm-me">${menu?.login ? `<p class="adm-login" title="Signed in as ${esc(menu.login)}">${esc(menu.login)}</p>` : ""}
<a class="adm-item" href="/account/sign-out">${navIcon("signout")}<span>Sign out</span></a></div>
</div>
</aside>
<div class="adm-main">${menu?.parentSign ? `\n<p class="adm-parent-sign" role="note">${navIcon("eye")}<span>${esc(menu.parentSign)}</span></p>` : ""}
<main class="adm-content" id="main">${body}</main>
${footer()}
</div>
</div></body></html>`);
}

/**
 * A status line such as "Pilot until 30 June 2027 · verified · no data agreement yet"
 * as small badges, coloured by what each part means. The words stay the same.
 */
export function statusBadges(line) {
  const tone = (t) => (/^(rejected|not verified$)|deletion|read-only/i.test(t) ? "is-bad"
    : /^(not |no )|pilot|interim|waiting|ended/i.test(t) ? "is-warn"
    : /^(verified|school-wide|data agreement in force)$/i.test(t) ? "is-good" : "");
  return `<p class="adm-badges">${String(line ?? "").split(" · ").filter(Boolean).map((t) => `<span class="adm-badge ${tone(t)}">${esc(t)}</span>`).join("")}</p>`;
}

/** Facts about a record as a list of labelled values: [[label, html], ...]. Values are HTML, already escaped. */
export const facts = (rows) => `<dl class="adm-facts">${rows.filter(Boolean).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
