// Parents' email addresses, class by class (src/parentcontacts.js; docs/design/24-parent-emails.md).
//
//   /account/parent-emails           the classes to choose from, with a text box to filter them
//   /account/parent-emails/:class    the class's pupils, each with a mother's and a father's box
//   /account/parent-emails/:class/send   the addresses once more, before the email that asks parents to confirm
//
// web.js mounts it and passes in its page frame. For teachers (their classes) and school admins
// (every class at the school).
import express from "express";
import { asViewer, pool } from "./db.js";
import { BOXES, RELATIONS, classContacts, contactClass, contactClasses, saveContacts } from "./parentcontacts.js";
import { ADDRESS_TRIES, DAY_LIMIT, KEEP_DAYS, LINK_DAYS, MAX_EMAILS, REASONS, SKIPPED, asking, cantSend, checkWith, codeFor, likelyMeant, queueVerify, sendSoon, sentOf, sentToday } from "./parentverify.js";
import { classLabel } from "./schoolpeople.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const HOME = "/account/parent-emails";
const TITLE = "Parents' email addresses";
const BOX = { mother: "Mother", father: "Father", guardian: "Guardian", other: "Other" };
const MAIL = `<svg class="sa-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-10 6L2 7"/></svg>`;
const day = (d) => new Date(d).toLocaleDateString("en-GB", { timeZone: "Europe/London" }).replace(/\//g, "-");
/** "30-12-2026 at 20:15", in UK time. */
const when = (d) => `${day(d)} at ${new Date(d).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" })}`;
/** "Email sent …", with how many when there was more than one. */
const sentWords = (at) => (at.emails > 1 ? `${at.emails} emails sent, the last on ${when(at.last_sent_at)}` : `Email sent ${when(at.last_sent_at)}`);
const nameOf = (p) => p.name ?? p.username ?? p.pupil_code ?? "this pupil";

/** What has happened with a saved address: [tone, words, small print]. */
function stateOf(at) {
  if (at.reported) return ["bad", "Reported", REASONS[at.reported]];
  if (at.unsubscribed) return at.verified_at ? ["good", "Verified", "Doesn't want updates"] : ["bad", "Unsubscribed", "Not verified"];
  if (at.verified_at) return ["good", "Verified", ""];
  if (at.tries >= ADDRESS_TRIES) return ["bad", "Not verified", "Too many wrong answers. Check it with the parent. If it is right, clear it, save, and type it again"];
  return ["bad", "Not verified", at.waiting ? "Sending the email" : at.last_sent_at ? sentWords(at) : at.failed ? "The email could not be sent" : ""];
}

/** The table's rows. `typed` and `boxes` are set when the form comes back with a problem. */
function row(p, typed, boxes, ends, sending) {
  const who = nameOf(p);
  const more = p.pupil_code, code = asking.on && BOXES.some((b) => p[b] && !p[b].verified_at) && checkWith(p) === "code" ? codeFor(p.id) : null;
  return `<tr data-label="${esc([who, p.pupil_code].filter(Boolean).join(" "))}"><th scope="row">${esc(who)}${more && more !== who ? `<br><span class="lg-small">${esc(more)}</span>` : ""}${p.blocked ? `<br><span class="adm-badge is-warn">Parents blocked</span>` : code ? `<br><span class="lg-small">Code for parents: <strong class="pe-code">${code}</strong></span>` : ""}</th>
${BOXES.map((box) => {
    const saved = p[box], key = `${p.id}:${box}`, problem = boxes[key] ?? (ends.includes(key) ? { message: "Saving this ends this parent's access at once." } : null);
    const value = typed.get(key)?.value ?? saved?.email ?? "", was = problem?.now ?? typed.get(key)?.was ?? saved?.email ?? "";
    // The mark is about the saved address, so it goes when something else is typed.
    const [state, words, small] = !saved || value !== saved.email ? [""] : stateOf(saved);
    const id = `${box[0]}_${p.id}`;
    if (p.locked.includes(box) && !saved) return `<td data-head="${BOX[box]}'s email"><span class="lg-small">Locked by a school admin</span></td>`;
    const relation = typed.get(key)?.relation ?? saved?.relation ?? box;
    return `<td data-head="${BOX[box]}'s email"><input class="kp-input pe-box${state === "bad" ? " is-unverified" : ""}" id="${id}" name="${key}" type="text" inputmode="email" maxlength="254" value="${esc(value)}" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="${BOX[box]}'s email address for ${esc(who)}"${problem ? ` aria-invalid="true"` : ""}${problem || state ? ` aria-describedby="${id}_s"` : ""}>
<input type="hidden" name="was:${key}" value="${esc(was)}">
<select class="pe-relation" name="rel:${key}" aria-label="Who this is, for ${esc(who)}">${RELATIONS.map((r) => `<option value="${r}"${r === relation ? " selected" : ""}>${BOX[r]}</option>`).join("")}</select>
${problem ? `<span class="kp-error" id="${id}_s">${esc(problem.message)}</span>` : state ? `<span class="adm-badge is-${state}" id="${id}_s">${words}</span>${small ? ` <span class="lg-small">${esc(small)}</span>` : ""}` : !saved && p.gone?.[box] ? `<span class="adm-badge is-bad">Wrong address reported</span> <span class="lg-small">${day(p.gone[box])}. It was deleted.</span>` : ""}</td>`;
  }).join("\n")}${sending ? `<td class="pe-send"><button class="kp-btn kp-secondary sa-icon-btn" type="submit" name="then" value="${p.id}" aria-label="Save, then send the verify email for ${esc(who)}" title="Send verify email">${MAIL}</button></td>` : ""}</tr>`;
}

/** What a press did: how many emails, how many addresses it left out and why. The numbers are in the page's address. */
function sentNote(q) {
  const num = (k) => (/^\d{1,4}$/.test(String(q[k] ?? "")) ? Number(q[k]) : 0);
  const n = num("n"), left = num("left"), out = Object.keys(SKIPPED).filter(num), total = out.reduce((a, k) => a + num(k), 0);
  return `<p class="kp-alert kp-alert-success" role="status">${n === 1 ? "1 email sent." : `${n} emails sent, a separate one to each address.`}${left ? ` ${left} still on the way: UMS keeps trying.` : ""} ${total ? `${total} skipped: ${out.map((k) => `${num(k)} ${SKIPPED[k][1]}`).join(", ")}.` : "None skipped."} The table shows who has answered. Reload the page to see new answers.</p>`;
}

/** After a press: the pupils whose parents have an email and need a code to answer it, with the code. */
function codesNote(pupils) {
  const open = (at) => at && !at.verified_at && !at.reported && !at.unsubscribed && at.tries < ADDRESS_TRIES && (at.last_sent_at || at.waiting);
  const need = pupils.filter((p) => !p.blocked && BOXES.some((b) => open(p[b])) && checkWith(p) === "code");
  return need.length ? `<div class="kp-alert kp-alert-warning"><p><strong>${need.length === 1 ? "1 pupil's parents need" : `${need.length} pupils' parents need`} a code before they can confirm.</strong> Give it to them by phone, on paper or in person, never by email.</p>
<ul class="pe-codes">${need.map((p) => `<li>${esc(nameOf(p))}: <strong class="pe-code">${codeFor(p.id)}</strong></li>`).join("")}</ul></div>` : "";
}

export function parentContactPages({ signedIn, page, message }) {
  const r = express.Router();
  const refuse = (res, e) => {
    if (!e.status || e.status >= 500 && e.code !== "field_key_missing") throw e;
    message(res, { status: e.status, title: "Not done", text: e.code === "field_key_missing" ? "This server has no key for encrypted fields yet, so it can't keep addresses. Tell mr-salih.org." : e.message, link: { href: HOME, label: "My classes" } });
  };

  r.get("/", signedIn, async (req, res) => {
    const classes = await contactClasses(pool, req.web.account.id);
    const schools = new Set(classes.map((c) => c.school_id)).size > 1;
    page(res, { title: TITLE, body: `<article class="lg-doc">
<h1 class="lg-h1">${TITLE}</h1>
${classes.length ? `<p>Choose a class to see its pupils and type their parents' email addresses.</p>
<div class="kp-field"><label class="kp-label" for="f_pe">Find a class</label><input class="kp-input" id="f_pe" type="search" maxlength="100" placeholder="e.g. DT or 26-10" data-filter-rows="pe-classes" autocomplete="off"></div>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Class</th><th scope="col">Subject</th><th scope="col">Pupils</th>${schools ? `<th scope="col">School</th>` : ""}</tr></thead><tbody id="pe-classes">
${classes.map((c) => `<tr data-label="${esc([c.code, c.name, c.subject, schools && c.school_name].filter(Boolean).join(" "))}"><td><a href="${HOME}/${c.id}">${esc(classLabel(c))}</a></td><td>${esc(c.subject)}</td><td>${c.pupils}</td>${schools ? `<td>${esc(c.school_name)}</td>` : ""}</tr>`).join("\n")}
</tbody></table></div><p class="lg-small" data-filter-none="pe-classes" hidden>No classes match.</p>`
    : `<p>You have no classes. This page is for teachers, and for school admins once the school has a class.</p>`}</article>` });
  });

  async function classPage(req, res, cls, { error = null, typed = new Map(), status = 200 } = {}) {
    const pupils = await asViewer(cls.personId, (db) => classContacts(db, cls));
    const ends = error?.ends ?? [], many = ends.length > 1, sending = asking.on && !error && cls.parent_access !== false;
    page(res, { title: `${TITLE}: ${classLabel(cls)}`, status, body: `<article class="lg-doc pe-page">
<p class="lg-small"><a href="${HOME}">${TITLE}</a></p>
<h1 class="lg-h1">${esc(classLabel(cls))}</h1>
${ends.length ? `<p class="kp-alert kp-alert-warning" role="alert">Not saved yet. ${many ? `${ends.length} parents` : "A parent"} can see ${many ? "their children's" : "their child's"} progress through ${many ? "addresses" : "an address"} you changed or cleared, marked below. If you save, they lose that access at once, and the school's admins are told. A parent with a new address has to confirm it before they get access again.</p>`
    : error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error.message)}</p>` : req.query.done === "saved" ? `<p class="kp-alert kp-alert-success" role="status">Saved.</p>` : req.query.done === "sent" ? sentNote(req.query) + (sending ? codesNote(pupils) : "") : ""}
${cls.parent_access === false ? `<p class="kp-alert kp-alert-warning">Your school has switched parent access off. You can clear addresses here, but not add them.</p>` : ""}
<p>Type each parent's own email address. It belongs to the pupil, so their other classes show the same one. Leave a box empty for a parent the school should not contact.</p>
<p class="lg-small">Addresses in red are not verified: the parent has not confirmed them yet. If you change or clear an address that a parent has confirmed, the access they got through it ends.${asking.on ? "" : " This page can't send the emails that ask parents to confirm yet."}</p>
${sending ? `<p class="lg-small">"Send verify" asks each parent to confirm that the child is theirs. You see the addresses once more before anything goes. You can send again if a parent needs it: up to ${DAY_LIMIT} emails to one address in 24 hours, and ${MAX_EMAILS} in all. After that, check the address with the parent and type it again. The links in the earlier emails keep working. The parent then types the child's username, which the child knows. <strong>Where a pupil has a code, the parent types the code instead: give it to them on paper, by phone or in person, and never in an email to the address you are checking.</strong> An address nobody confirms is deleted ${KEEP_DAYS} days after the last email.</p>` : ""}
${pupils.length ? `<form method="post" action="${HOME}/${cls.id}"><input type="hidden" name="csrf" value="${esc(req.web.csrf)}"><button type="submit" hidden></button>
${sending ? `<p class="pe-all"><button class="kp-btn kp-secondary lg-inline-btn" type="submit" name="then" value="all">Send verify to the whole class</button></p>` : ""}
<div class="lg-tablewrap pe-wrap"><table class="pe-table"><thead><tr><th scope="col">Pupil</th><th scope="col">Mother's email</th><th scope="col">Father's email</th>${sending ? `<th scope="col">Send verify</th>` : ""}</tr></thead><tbody>
${pupils.map((p) => row(p, typed, error?.boxes ?? {}, ends, sending)).join("\n")}
</tbody></table></div>
${ends.map((k) => `<input type="hidden" name="end" value="${esc(k)}">`).join("")}<button class="kp-btn kp-primary lg-inline-btn" type="submit">${ends.length ? "Save and end access" : "Save"}</button>${ends.length ? ` <a href="${HOME}/${cls.id}">Don't save</a>` : ""}</form>` : `<p>This class has no pupils yet.</p>`}</article>` });
  }

  r.get("/:class", signedIn, async (req, res) => {
    try { await classPage(req, res, await contactClass(pool, req.web.account.id, req.params.class)); } catch (e) { refuse(res, e); }
  });

  r.post("/:class", signedIn, async (req, res) => {
    try {
      const cls = await contactClass(pool, req.web.account.id, req.params.class);
      const entries = Object.entries(req.body ?? {}).filter(([k]) => /^[0-9a-f-]{36}:(mother|father)$/i.test(k))
        .map(([k, value]) => ({ pupil: k.slice(0, 36).toLowerCase(), box: k.slice(37), value: String(value), was: String(req.body[`was:${k}`] ?? ""), relation: String(req.body[`rel:${k}`] ?? "") }));
      try {
        await asViewer(cls.personId, (db) => saveContacts(db, { cls, entries, endAccess: [req.body?.end ?? []].flat().map(String), actor: { accountId: req.web.account.id, personId: cls.personId, capacity: cls.capacity } }));
      } catch (e) {
        if (!e.status || e.status >= 500) throw e;
        return await classPage(req, res, cls, { error: e, status: e.status, typed: new Map(entries.map((x) => [`${x.pupil}:${x.box}`, x])) });
      }
      // The send buttons save first, so an email never goes to what was there before.
      const then = String(req.body?.then ?? "");
      res.redirect(303, then === "all" || /^[0-9a-f-]{36}$/.test(then) ? `${HOME}/${cls.id}/send${then === "all" ? "" : `?pupil=${then}`}` : `${HOME}/${cls.id}?done=saved`);
    } catch (e) { refuse(res, e); }
  });

  // A wrong address tells a stranger a child's first name and school, so the teacher reads each one again.
  async function sendPage(req, res, cls, { error = null } = {}) {
    const only = String(req.query.pupil ?? ""), again = Boolean(only) || req.query.again === "1";
    const pupils = (await asViewer(cls.personId, (db) => classContacts(db, cls))).filter((p) => !only || p.id === only);
    const all = pupils.flatMap((p) => BOXES.filter((b) => p[b]).map((b) => ({ p, b, at: p[b], no: cantSend(p, p[b]), meant: likelyMeant(p[b].email) })));
    // For the class, who got one in the last day waits until the teacher asks for them too. A row's button always sends again.
    const can = all.filter((x) => !x.no), later = again ? [] : can.filter((x) => sentToday(x.at)), ready = can.filter((x) => !later.includes(x)), not = all.filter((x) => x.no && !x.at.verified_at), done = all.length - can.length - not.length;
    const more = later.length ? `<p>${later.length === 1 ? "1 address got an email in the last 24 hours and isn't in this list" : `${later.length} addresses got an email in the last 24 hours and aren't in this list`}. <a href="${HOME}/${cls.id}/send?again=1">Send to ${later.length === 1 ? "it" : "them"} again too</a></p>` : "";
    const query = only ? `?pupil=${esc(only)}` : again ? "?again=1" : "";
    const back = `<a href="${HOME}/${cls.id}">Go back</a>`;
    page(res, { title: `Check the addresses: ${classLabel(cls)}`, status: error?.status ?? 200, body: `<article class="lg-doc pe-page">
<p class="lg-small"><a href="${HOME}/${cls.id}">${esc(classLabel(cls))}</a></p>
<h1 class="lg-h1">Check the addresses</h1>
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error.message)}</p>` : ""}
${cls.parent_access === false ? `<p class="kp-alert kp-alert-warning">Your school has switched parent access off, so no emails go to parents.</p>` : ready.length ? `<p>Each email names the child by first name, and the school. <strong>A wrong address tells a stranger</strong>, so read each one, and untick any you are not sure of. Nothing has been sent from this page yet.</p>
${more}<form method="post" action="${HOME}/${cls.id}/send${query}"><input type="hidden" name="csrf" value="${esc(req.web.csrf)}">
<ul class="pe-check">${ready.map(({ p, b, at, meant }) => `<li><label><input type="checkbox" name="send" value="${p.id}:${b}:${esc(at.email)}"${meant ? "" : " checked"}> <span><strong>${esc(nameOf(p))}</strong>, ${at.relation}<br><span class="pe-address">${esc(at.email)}</span>${at.last_sent_at ? `<br><span class="lg-small">${sentWords(at)}</span>` : ""}${meant ? `<br><span class="kp-error">Is this right? Did you mean ${esc(meant)}? Tick it only if it is right as it is.</span>` : ""}</span></label></li>`).join("\n")}</ul>
<p class="lg-small">One email goes to each address, never one email to several people. The parent has ${LINK_DAYS} days to confirm.</p>
<button class="kp-btn kp-primary lg-inline-btn" type="submit">Send to the ticked addresses</button> ${back}</form>` : `${more}<p>There is nothing ${later.length ? "else " : ""}to send${done ? `: ${done === 1 ? "the address here is" : `all ${done} other addresses here are`} verified` : all.length ? "" : ": no address has been typed"}.</p><p>${back}</p>`}
${not.length ? `<h2>Not sent to</h2><ul class="pe-not">${not.map(({ p, b, at, no }) => `<li><strong>${esc(nameOf(p))}</strong>, ${at.relation}, <span class="pe-address">${esc(at.email)}</span>: ${esc(no)}.</li>`).join("\n")}</ul>` : ""}</article>` });
  }

  r.get("/:class/send", signedIn, async (req, res) => {
    try {
      const cls = await contactClass(pool, req.web.account.id, req.params.class);
      if (!asking.on) return res.redirect(303, `${HOME}/${cls.id}`);
      await sendPage(req, res, cls);
    } catch (e) { refuse(res, e); }
  });

  r.post("/:class/send", signedIn, async (req, res) => {
    try {
      const cls = await contactClass(pool, req.web.account.id, req.params.class);
      const picks = [req.body?.send ?? []].flat().map((x) => /^([0-9a-f-]{36}):(mother|father):(.+)$/.exec(String(x))).filter(Boolean).map(([, pupil, box, email]) => ({ pupil, box, email }));
      const only = String(req.query.pupil ?? "");
      let out;
      try {
        out = await asViewer(cls.personId, (db) => queueVerify(db, { cls, picks, only: /^[0-9a-f-]{36}$/.test(only) ? only : null, actor: { accountId: req.web.account.id, personId: cls.personId, capacity: cls.capacity } }));
      } catch (e) {
        if (!["nothing_picked", "changed"].includes(e.code)) throw e;
        return await sendPage(req, res, cls, { error: e });
      }
      // Most go within a moment, so the table can say "Email sent" at once. A slow mail server isn't waited for.
      await Promise.race([sendSoon(), new Promise((r) => { setTimeout(r, 4000); })]);
      const n = await sentOf(out.mails);
      res.redirect(303, `${HOME}/${cls.id}?${new URLSearchParams({ done: "sent", n, left: out.queued - n, ...out.skipped })}`);
    } catch (e) { refuse(res, e); }
  });
  return r;
}
