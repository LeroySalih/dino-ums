// UMS's own pages for a teacher without a school (src/noschool.js):
//
//   /account/classes                      the agreement, the classes, make a class
//   /account/classes/agreement            the agreement, to read again
//   /account/classes/close-account        the teacher closes their own account
//   /account/classes/:id                  one class: its pupils, new PINs, add or
//                                         remove pupils, close the code, delete the class
//   /account/classes/:id/pins/:token      new PINs, for an hour after they are made
//   /account/classes/:id/pins/:token.pdf  the same, to print
//
// ?app= and ?return_to= give a link back to the app the teacher came from, and
// put the app's address on the printed slips. Mounted by src/web.js.
import express from "express";
import { pool, tx } from "./db.js";
import { cameFrom, esc, hidden, qs, safeReturnTo, tooMany } from "./signup.js";
import { config } from "./config.js";
import { appRefuses, installation } from "./installation.js";
import { CLOSE_DAYS, DELETE_NOTE, MAX_CLASSES, MAX_PUPILS, PRODUCT_EMAILS, SHEET_MINUTES, UNUSED_DAYS, WHY_NOT, acceptAgreement, addPupils, agreed, classAgreement, classPupils, createNoSchoolClass, deleteOn,
  closeOwnAccount, deleteAllClasses, deleteOwnClass, ownAccountPlan, setCodeOpen, mayRunClasses, myNoSchoolClasses, newPins, ownClass, productEmails, readSheet, removePupil, setProductEmails, touchClasses } from "./noschool.js";
import { classPdf } from "./classpdf.js";
import { endWebSession } from "./websession.js";
import { facts } from "./adminshell.js";

const longDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const NAME_HINT = "For example Tuesday maths. Never put a pupil's name in it.";

export function noSchoolPages({ signedIn, page, message, ICON }) {
  const r = express.Router();
  r.use(signedIn);

  // The app they came from. `refused`: it doesn't take these classes, so nothing new is
  // made from there (Leroy, Dec 30 2026); classes they have can still be looked after.
  r.use(async (req, res, next) => {
    const src = req.method === "POST" ? req.body ?? {} : req.query;
    const app = await cameFrom(pool, src.app);
    req.from = { app, returnTo: safeReturnTo(app, src.return_to), refused: await appRefuses(pool, "teacherNoSchool", app?.code) };
    req.from.q = qs(req.from.app, req.from.returnTo);
    next();
  });
  // A page about a refusal, with the way back.
  const go = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (e) {
      if (!e.status || e.status >= 500) return next(e);
      const back = req.params.id && e.code !== "not_found" ? `/account/classes/${encodeURIComponent(req.params.id)}` : "/account/classes";
      message(res, { status: e.status, title: e.code === "not_found" ? "Class not found" : "That didn't work", text: e.message, link: { href: back + req.from.q, label: "Back" } });
    }
  };
  const keep = (req) => `<input type="hidden" name="csrf" value="${esc(req.web.csrf)}">${hidden(req.from.app, req.from.returnTo)}`;
  const backToApp = (req) => (req.from.app && (req.from.returnTo ?? req.from.app.return_urls?.[0])
    ? `<p><a href="${esc(req.from.returnTo ?? req.from.app.return_urls[0])}">Back to ${esc(req.from.app.name)}</a></p>` : "");
  const by = (req) => ({ account: req.web.account, ip: req.ip, via: req.from.app?.code ?? "ums" });
  const classUrl = (id, rest = "") => `/account/classes/${id}${rest}`;
  const busy = (req) => {
    if (tooMany(`class ${req.web.account.id}`, 40)) throw Object.assign(new Error("That is a lot of changes in an hour. Try again later."), { status: 429, code: "too_many" });
  };
  const sure = (req, res, { title, lines, action, button, back }) => page(res, { title, body: `<article class="lg-doc"><h1 class="lg-h1">${esc(title)}</h1>
${lines.map((l) => `<p>${esc(l)}</p>`).join("")}
<form class="kp-form" method="post" action="${esc(action)}">${keep(req)}<input type="hidden" name="sure" value="yes">
<button class="kp-btn kp-primary lg-inline-btn" type="submit">${esc(button)}</button> <a href="${esc(back)}">Cancel</a></form></article>` });

  const productBox = (ticked) => `<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="product_emails" value="yes"${ticked ? " checked" : ""}><span>${esc(PRODUCT_EMAILS)}</span></label>`;

  // Asked once, here: a teacher who comes back for a new version keeps the choice they made.
  const agreementPage = async (req, res, { error = null, name = null, emails = false, status = 200 } = {}) => page(res, { title: "Before you make a class", status: error ? 400 : status, body: `<article class="lg-doc">
<h1 class="lg-h1">Before you make a class</h1>
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
<h2>${esc(classAgreement.title)}</h2>
<p class="lg-meta">Version ${esc(classAgreement.version)}${classAgreement.approved ? `, approved ${esc(classAgreement.approved)}` : ""}.</p>
${classAgreement.html.replaceAll(/<(\/?)h([23])/g, (_, end, n) => `<${end}h${Number(n) + 1}`)}
<form class="kp-form" method="post" action="/account/classes/agree">${keep(req)}<input type="hidden" name="version" value="${esc(classAgreement.version)}">
<div class="kp-field"><label class="kp-label" for="signer">Your full name</label><input class="kp-input" id="signer" name="signer" required maxlength="120" autocomplete="name" value="${esc(name ?? req.web.account.display_name ?? "")}"></div>
<label class="kp-check"><input class="kp-checkbox" type="checkbox" name="agree" value="yes" required><span>${esc(classAgreement.accept)}</span></label>
${await productEmails(pool, req.web.account.id) ? "" : productBox(emails)}
<button class="kp-btn kp-primary" type="submit">Accept and go on</button></form></article>` });

  const listPage = async (req, res, { error = null, form = {} } = {}) => {
    const a = req.web.account, on = installation().teacherNoSchool, refused = on ? req.from.refused : null;
    const classes = await myNoSchoolClasses(pool, a.id);
    const may = await mayRunClasses(pool, a);
    const ready = on && !refused && may.ok;
    if (ready && !(await agreed(pool, a.id)) && !classes.length) return agreementPage(req, res);
    const year = String(form.year ?? "");
    const make = !on ? `<p>New classes are switched off for now. Classes you already have can't be used in the apps until this is back on.</p>`
      : refused ? `<p>${esc(refused.text)}, so you can't make a class from there.</p>`
      : !may.ok ? `<p>${esc(WHY_NOT[may.reason])}</p>`
      : !(await agreed(pool, a.id)) ? `<p>The class agreement has changed. Read and accept it before you make another class.</p><p><a class="kp-btn kp-primary lg-inline-btn" href="/account/classes/agree${esc(req.from.q)}">Read the agreement</a></p>`
      : classes.length >= MAX_CLASSES ? `<p>You have ${MAX_CLASSES} classes, which is the most you can have. Delete one you no longer use to make another.</p>`
      : `<form class="kp-form" method="post" action="/account/classes">${keep(req)}
<div class="kp-field"><label class="kp-label" for="name">Class name</label><input class="kp-input" id="name" name="name" required maxlength="60" autocomplete="off" value="${esc(form.name)}" aria-describedby="name-hint"><span class="kp-hint" id="name-hint">${esc(NAME_HINT)}</span></div>
<div class="kp-field"><label class="kp-label" for="pupils">How many pupils?</label><input class="kp-input" id="pupils" name="pupils" type="number" inputmode="numeric" min="1" max="${MAX_PUPILS}" required value="${esc(form.pupils)}" aria-describedby="pupils-hint"><span class="kp-hint" id="pupils-hint">1 to ${MAX_PUPILS}. You can add more later.</span></div>
<div class="kp-field"><label class="kp-label" for="year">Year group (optional)</label><select class="kp-input" id="year" name="year"><option value="">Not set</option>${Array.from({ length: 13 }, (_, i) => `<option value="${i + 1}"${year === String(i + 1) ? " selected" : ""}>Year ${i + 1}</option>`).join("")}</select></div>
<button class="kp-btn kp-primary" type="submit">Make the class</button></form>`;
    const plan = await ownAccountPlan(pool, a);
    const emails = await productEmails(pool, a.id);
    page(res, { title: "My classes", status: error ? 400 : !classes.length && !ready ? 403 : 200, body: `<article class="lg-doc"><h1 class="lg-h1">My classes</h1>
${req.query.done === "deleted" ? `<p class="kp-alert kp-alert-success" role="status">The class and its pupil accounts are deleted.</p>` : ""}
${classes.length ? `<div class="lg-tablewrap"><table><thead><tr><th scope="col">Class</th><th scope="col">Class code</th><th scope="col">Pupils</th><th scope="col">Deleted if not used by</th></tr></thead><tbody>
${classes.map((c) => `<tr><td><a href="${classUrl(c.id)}${esc(req.from.q)}">${esc(c.name)}</a></td><td><code>${esc(c.code)}</code>${c.code_closed_at ? " (closed)" : ""}</td><td>${c.pupils}</td><td>${longDay(deleteOn(c.last_used_at))}</td></tr>`).join("")}
</tbody></table></div><p>${esc(DELETE_NOTE)} <a href="/account/classes/agreement${esc(req.from.q)}">Read the class agreement</a></p>` : ""}
<h2 id="new">Make a class</h2>
${error ? `<p class="kp-alert kp-alert-error" role="alert">${esc(error)}</p>` : ""}
${make}
${plan ? `<h2 id="emails">Product emails</h2>
${req.query.done === "emails" ? `<p class="kp-alert kp-alert-success" role="status">Saved. ${emails?.agreed ? "We may email you news about our apps." : "We won't email you news about our apps."}</p>` : ""}
<form class="kp-form" method="post" action="/account/classes/product-emails">${keep(req)}${productBox(emails?.agreed)}
<p class="kp-hint">We still send emails about your account.${emails ? ` You last chose on ${longDay(emails.chosen_at.toISOString().slice(0, 10))}.` : ""}</p>
<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Save</button></form>` : ""}
${plan ? `<h2>${plan.keepsLogin ? "Delete all my classes" : "Close my account"}</h2>
<p>${plan.keepsLogin ? "You can do this at any time. Your classes, their pupils and all their work go at once."
    : `You can do this at any time. You and your pupils can't sign in any more, and we delete your account ${CLOSE_DAYS} days later.`}</p>
<form method="post" action="/account/classes/close-account">${keep(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">${plan.keepsLogin ? "Delete all my classes" : "Close my account"}</button></form>` : ""}
${backToApp(req)}</article>` });
  };

  r.get("/", go((req, res) => listPage(req, res)));
  r.get("/agree", go(async (req, res) => {
    if (!installation().teacherNoSchool || req.from.refused || !(await mayRunClasses(pool, req.web.account)).ok || await agreed(pool, req.web.account.id)) return res.redirect(303, `/account/classes${req.from.q}`);
    await agreementPage(req, res);
  }));
  r.get("/agreement", go(async (req, res) => page(res, { title: classAgreement.title, body: `<article class="lg-doc"><h1 class="lg-h1">${esc(classAgreement.title)}</h1>
<p class="lg-meta">Version ${esc(classAgreement.version)}${classAgreement.approved ? `, approved ${esc(classAgreement.approved)}` : ""}.</p>${classAgreement.html}
<p><a href="/account/classes${esc(req.from.q)}">All my classes</a></p></article>` })));
  r.post("/agree", go(async (req, res) => {
    const b = req.body;
    if (b.agree !== "yes") return agreementPage(req, res, { error: "Tick the box to accept the agreement.", name: b.signer, emails: b.product_emails === "yes" });
    try {
      await tx(async (db) => {
        await acceptAgreement(db, { ...by(req), name: b.signer, version: b.version });
        if (!(await productEmails(db, req.web.account.id))) await setProductEmails(db, { ...by(req), agreed: b.product_emails === "yes" });
      });
    } catch (e) {
      if (e.code === "bad_request" || e.code === "not_current_version") return agreementPage(req, res, { error: e.message, name: b.signer, emails: b.product_emails === "yes" });
      throw e;
    }
    res.redirect(303, `/account/classes${req.from.q}`);
  }));
  r.post("/product-emails", go(async (req, res) => {
    await tx((db) => setProductEmails(db, { ...by(req), agreed: req.body.product_emails === "yes" }));
    res.redirect(303, `/account/classes${req.from.q}${req.from.q ? "&" : "?"}done=emails#emails`);
  }));
  r.post("/", go(async (req, res) => {
    const b = req.body;
    try {
      busy(req);
      const made = await createNoSchoolClass({ ...by(req), name: b.name, pupils: b.pupils, yearGroup: b.year || null });
      res.redirect(303, `${classUrl(made.class_id, `/pins/${made.sheet}`)}${req.from.q}`);
    } catch (e) {
      if (e.code === "bad_request") return listPage(req, res, { error: e.message, form: b });
      throw e;
    }
  }));

  // An account that is only for these classes closes, and is deleted later. One that is also used
  // for something else stays, and only the classes go.
  r.post("/close-account", go(async (req, res) => {
    const plan = await ownAccountPlan(pool, req.web.account);
    if (!plan) throw Object.assign(new Error(`We can't close this account here. Write to ${config.privacyEmail}.`), { status: 409, code: "cannot_close_account" });
    const action = "/account/classes/close-account", back = `/account/classes${req.from.q}`;
    const record = "We keep the record that you accepted the class agreement for 6 years.";
    if (plan.keepsLogin) {
      if (req.body.sure !== "yes") return sure(req, res, { title: "Delete all your classes?", action, button: "Delete my classes", back,
        lines: [`This deletes ${plan.classes ? `your ${plan.classes === 1 ? "class" : `${plan.classes} classes`}, every pupil account in ${plan.classes === 1 ? "it" : "them"} and all their work in every app` : "your place as a teacher without a school"}. We can't bring it back.`,
          "You can still sign in, because you also use this account for something else, such as a school or your child.", record] });
      await deleteAllClasses(by(req));
      return res.redirect(303, "/account/classes");
    }
    if (req.body.sure !== "yes") return sure(req, res, { title: "Close your account?", action, button: "Close my account", back,
      lines: [`You${plan.classes ? " and your pupils" : ""} can't sign in from now on, here or in any app.`,
        `We delete your account in ${CLOSE_DAYS} days, on ${longDay(deleteOn(new Date()))}.`,
        ...(plan.classes ? [`We delete each class, with its pupils' work, ${UNUSED_DAYS} days after it was last used, so it may go sooner than your account. To delete a class now, delete it before you close your account.`] : []),
        `If you change your mind before then, write to ${config.privacyEmail} and we can open your account again. We can't bring back a class that is already deleted.`, record] });
    const { delete_after } = await closeOwnAccount(by(req));
    await endWebSession(pool, req, res);
    message(res, { title: "Your account is closed", text: `You${plan.classes ? " and your pupils" : ""} can't sign in any more. We delete your account on ${longDay(delete_after.toISOString().slice(0, 10))}. If you change your mind before then, write to ${config.privacyEmail}.`, link: { href: "/", label: "Home" } });
  }));

  r.get("/:id", go(async (req, res) => {
    const c = await ownClass(pool, req.web.account.id, req.params.id);
    await touchClasses(pool, [c.id]);   // opening the class counts as using it
    const pupils = await classPupils(pool, c.id);
    const small = (action, label, icon) => `<form method="post" action="${classUrl(c.id, action)}">${keep(req)}<button class="kp-btn kp-secondary sa-icon-btn" type="submit" title="${esc(label)}" aria-label="${esc(label)}">${icon}</button></form>`;
    const done = { removed: "The pupil's account is deleted.", closed: "The class code is closed. Pupils can't sign in until you open it.", opened: "The class code is open. Pupils can sign in again." }[req.query.done];
    page(res, { title: c.name, body: `<article class="lg-doc"><h1 class="lg-h1">${esc(c.name)}</h1>
${done ? `<p class="kp-alert kp-alert-success" role="status">${esc(done)}</p>` : ""}
${facts([["Class code", `<strong>${esc(c.code)}</strong> (${c.code_closed_at ? "closed: pupils can't sign in" : "open"})`], c.year_group && ["Year group", esc(c.year_group)], ["Pupils", String(pupils.length)], ["Deleted if not used by", longDay(deleteOn(new Date()))]])}
<p>${esc(DELETE_NOTE)} Opening the class here or in an app, or a pupil signing in, counts as using it.</p>
<h2>Pupils</h2>
<p>Pupils sign in with the class code, their made-up name and their PIN. We can't show a PIN again, but you can make a new one.</p>
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Made-up name</th><th scope="col">Signed in yet?</th><th scope="col">Actions</th></tr></thead><tbody>
${pupils.map((p) => `<tr><td>${esc(p.name)}</td><td>${p.last_login_at ? "Yes" : "Not yet"}</td><td><span class="sa-actions">${small(`/pupils/${p.person_id}/pin`, `New PIN for ${p.name}`, ICON.key)}${small(`/pupils/${p.person_id}/remove`, `Remove ${p.name}`, ICON.trash)}</span></td></tr>`).join("")}
</tbody></table></div>
<h2>New PINs for everyone</h2>
<p>Lost the paper list? Make a new PIN for every pupil and print the list again. The old PINs stop working.</p>
<form method="post" action="${classUrl(c.id, "/pins")}">${keep(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">New PINs for everyone</button></form>
${installation().teacherNoSchool && !req.from.refused && !c.code_closed_at && pupils.length < MAX_PUPILS ? `<h2>Add pupils</h2>
<form class="kp-form" method="post" action="${classUrl(c.id, "/pupils")}">${keep(req)}<div class="kp-field"><label class="kp-label" for="more">How many more pupils?</label><input class="kp-input" id="more" name="pupils" type="number" inputmode="numeric" min="1" max="${MAX_PUPILS - pupils.length}" required value="1"></div>
<button class="kp-btn kp-secondary" type="submit">Add pupils</button></form>` : ""}
<h2>${c.code_closed_at ? "Open the class code" : "Close the class code"}</h2>
<p>${c.code_closed_at ? "Pupils can't sign in while the code is closed. Open it to let them in with the same names and PINs." : "Keep the code open while you use the class: pupils need it every time they sign in. Close it when the class has finished. It never closes by itself."}</p>
<form method="post" action="${classUrl(c.id, "/code")}">${keep(req)}<input type="hidden" name="open" value="${c.code_closed_at ? "yes" : "no"}"><button class="kp-btn kp-secondary lg-inline-btn" type="submit">${c.code_closed_at ? "Open the class code" : "Close the class code"}</button></form>
<h2>Delete the class</h2>
<form method="post" action="${classUrl(c.id, "/delete")}">${keep(req)}<button class="kp-btn kp-secondary lg-inline-btn" type="submit">Delete the class</button></form>
<p><a href="/account/classes${esc(req.from.q)}">All my classes</a></p>
${backToApp(req)}</article>` });
  }));

  const showPins = (req, res, made) => res.redirect(303, `${classUrl(made.class_id, `/pins/${made.sheet}`)}${req.from.q}`);
  r.post("/:id/pupils", go(async (req, res) => {
    busy(req);
    showPins(req, res, await addPupils({ ...by(req), classId: req.params.id, pupils: req.body.pupils }));
  }));
  r.post("/:id/pins", go(async (req, res) => {
    const c = await ownClass(pool, req.web.account.id, req.params.id);
    if (req.body.sure !== "yes") return sure(req, res, { title: "Make new PINs for everyone?", action: classUrl(c.id, "/pins"), button: "Make new PINs", back: classUrl(c.id) + req.from.q,
      lines: [`All ${plural(c.pupils, "pupil")} in ${c.name} get a new PIN. Their old PINs stop working at once, and anyone signed in is signed out.`, "You will need to print the list and give the new PINs out."] });
    busy(req);
    showPins(req, res, await newPins({ ...by(req), classId: c.id }));
  }));
  // No "are you sure": it deletes nothing, and one click opens it again.
  r.post("/:id/code", go(async (req, res) => {
    busy(req);
    const open = req.body.open === "yes";
    await setCodeOpen({ ...by(req), classId: req.params.id, open });
    res.redirect(303, `${classUrl(encodeURIComponent(req.params.id))}${qs(req.from.app, req.from.returnTo, { done: open ? "opened" : "closed" })}`);
  }));
  const pupilOf = async (req) => {
    const c = await ownClass(pool, req.web.account.id, req.params.id);
    const p = (await classPupils(pool, c.id)).find((x) => x.person_id === req.params.person);
    if (!p) throw Object.assign(new Error("No such pupil"), { status: 404, code: "not_found" });
    return { c, p };
  };
  r.post("/:id/pupils/:person/pin", go(async (req, res) => {
    const { c, p } = await pupilOf(req);
    if (req.body.sure !== "yes") return sure(req, res, { title: `New PIN for ${p.name}?`, action: classUrl(c.id, `/pupils/${p.person_id}/pin`), button: "Make a new PIN", back: classUrl(c.id) + req.from.q,
      lines: ["The old PIN stops working at once. The pupil's work is not changed."] });
    showPins(req, res, await newPins({ ...by(req), classId: c.id, personId: p.person_id }));
  }));
  r.post("/:id/pupils/:person/remove", go(async (req, res) => {
    const { c, p } = await pupilOf(req);
    if (req.body.sure !== "yes") return sure(req, res, { title: `Remove ${p.name}?`, action: classUrl(c.id, `/pupils/${p.person_id}/remove`), button: "Remove the pupil", back: classUrl(c.id) + req.from.q,
      lines: ["This deletes the pupil's account and all their work in every app. We can't bring it back."] });
    await removePupil({ ...by(req), classId: c.id, personId: p.person_id });
    res.redirect(303, `${classUrl(c.id)}${qs(req.from.app, req.from.returnTo, { done: "removed" })}`);
  }));
  r.post("/:id/delete", go(async (req, res) => {
    const c = await ownClass(pool, req.web.account.id, req.params.id);
    if (req.body.sure !== "yes") return sure(req, res, { title: `Delete ${c.name}?`, action: classUrl(c.id, "/delete"), button: "Delete the class", back: classUrl(c.id) + req.from.q,
      lines: [`This deletes the class, its ${plural(c.pupils, "pupil account")} and all their work in every app. We can't bring it back.`] });
    await deleteOwnClass({ ...by(req), classId: c.id });
    res.redirect(303, `/account/classes${qs(req.from.app, req.from.returnTo, { done: "deleted" })}`);
  }));

  // --- new PINs, shown and printed for an hour ---
  const sheetOf = async (req, token) => {
    const c = await ownClass(pool, req.web.account.id, req.params.id);
    const s = await readSheet(pool, { token, classId: c.id, accountId: req.web.account.id });
    if (!s) throw Object.assign(new Error("These PINs can't be shown any more. If you didn't print them, make new ones on the class page."), { status: 410, code: "sheet_gone" });
    return { c, s };
  };
  r.get("/:id/pins/:token.pdf", go(async (req, res) => {
    const { c, s } = await sheetOf(req, req.params.token);
    const url = req.from.refused ? null : req.from.app?.return_urls?.[0];
    const pdf = classPdf({ className: c.name, code: c.code, rows: s.rows, whole: s.whole, site: url ? new URL(url).host : null });
    res.set({ "Content-Type": "application/pdf", "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="class-${c.code}.pdf"`, "X-Content-Type-Options": "nosniff" }).send(pdf);
  }));
  r.get("/:id/pins/:token", go(async (req, res) => {
    const { c, s } = await sheetOf(req, req.params.token);
    page(res, { title: "PINs to print", body: `<article class="lg-doc"><h1 class="lg-h1">${s.whole ? "Your class is ready to print" : "New PINs to print"}</h1>
<p class="kp-alert kp-alert-warning" role="status"><strong>Download the PDF now.</strong> We show these PINs for ${SHEET_MINUTES} minutes only. After that you can only make new ones.</p>
<p><a class="kp-btn kp-primary lg-inline-btn" href="${classUrl(c.id, `/pins/${esc(req.params.token)}.pdf`)}${esc(req.from.q)}">Download the PDF</a></p>
${s.kept ? `<p class="kp-alert kp-alert-info">${plural(s.kept, "pupil")} kept their old PIN, because their login is also used outside this class. Ask for a new PIN on the class page for one of them, and it says how they can get one.</p>` : ""}
<p>The PDF has a list for you, with a blank space to write each pupil's name by hand, and a slip to cut out for each pupil. Don't type pupils' names anywhere.</p>
${facts([["Class", esc(c.name)], ["Class code", `<strong>${esc(c.code)}</strong>`]])}
<div class="lg-tablewrap"><table><thead><tr><th scope="col">Made-up name</th><th scope="col">PIN</th></tr></thead><tbody>
${s.rows.map((x) => `<tr><td>${esc(x.name)}</td><td><code>${esc(x.pin)}</code></td></tr>`).join("")}
</tbody></table></div>
<p>${esc(DELETE_NOTE)}</p>
<p><a href="${classUrl(c.id)}${esc(req.from.q)}">Go to the class</a></p>
${backToApp(req)}</article>` });
  }));
  return r;
}
