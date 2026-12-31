// The real mail sender (src/mailer.js, nodemailer) against a small SMTP server on
// this machine. Every other test swaps the sender out, so this is the only test
// that shows an email really leaves UMS and goes to the right address.
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { config } from "../src/config.js";
import { readFileSync } from "node:fs";
import { goesOut, requirePreviewMailbox, resend, send, sendRealCopy } from "../src/mailer.js";

let server, was;
const sockets = new Set();
let commands = [], messages = [];

before(async () => {
  server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "", inData = false;
    const reply = (line) => socket.write(`${line}\r\n`);
    reply("220 mail.test ESMTP");
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf(inData ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (inData ? 5 : 2));
        if (inData) { inData = false; messages.push(text); reply("250 queued"); continue; }
        commands.push(text);
        if (/^EHLO/i.test(text)) { reply("250-mail.test"); reply("250 AUTH PLAIN"); }
        else if (/^AUTH/i.test(text)) reply("235 signed in");
        else if (/^DATA/i.test(text)) { inData = true; reply("354 go on"); }
        else if (/^QUIT/i.test(text)) { reply("221 bye"); socket.end(); }
        else reply("250 ok");
      }
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  was = { ...config.smtp };
  Object.assign(config.smtp, {
    host: "127.0.0.1", port: server.address().port,
    user: "mailer", password: "made-up-password", from: "UMS <no-reply@ums.test>",
  });
});

after(() => {
  Object.assign(config.smtp, was);
  for (const s of sockets) s.destroy();
  server.close();
});

beforeEach(() => { commands = []; messages = []; });

const recipients = () => commands.filter((c) => /^RCPT TO/i.test(c));

test("an email signs in to the mail server and arrives with its text and HTML", async () => {
  assert.equal(await send({
    to: "teacher@school.test", subject: "Your invitation",
    text: "Plain words", html: "<p>Styled words</p>",
  }), true);
  const login = Buffer.from("\0mailer\0made-up-password").toString("base64");
  assert.ok(commands.includes(`AUTH PLAIN ${login}`));
  assert.ok(commands.some((c) => c.startsWith("MAIL FROM:<no-reply@ums.test>")));
  assert.deepEqual(recipients(), ["RCPT TO:<teacher@school.test>"]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^From: UMS <no-reply@ums\.test>$/m);
  assert.match(messages[0], /^To: teacher@school\.test$/m);
  assert.match(messages[0], /^Subject: Your invitation$/m);
  assert.match(messages[0], /Plain words/);
  assert.match(messages[0], /<p>Styled words<\/p>/);
});

// GHSA-85x2-q946-cp5h: nodemailer 7 sent this to someone@elsewhere.test.
test("a crafted address can't send the email to another domain", async () => {
  await send({
    to: '<"someone@elsewhere.test>"@school.test>', subject: "Your invitation", text: "Plain words",
  }).catch(() => {}); // refusing the address is fine too
  assert.deepEqual(recipients().filter((r) => /@elsewhere\.test>?$/.test(r)), []);
});

// Leroy, Dec 30 2026: "Emails are never sent as groups, always individuals to avoid sharing
// parent emails with other parents". One place enforces it for every email UMS sends.
test("an email to more than one person is refused, however it is asked for, and nothing leaves UMS", async () => {
  const mail = { subject: "Hello", text: "Plain words" };
  for (const to of [["a@home.test", "b@home.test"], ["a@home.test"], "a@home.test, b@home.test", "a@home.test;b@home.test", "a@home.test b@home.test",
    "a,b@home.test", "All: a@home.test;", "Ann <a@home.test>", { address: "a@home.test" }, "", null, undefined]) {
    await assert.rejects(send({ ...mail, to }), (e) => e.code === "bad_email" && !e.message.includes("home.test"), JSON.stringify(to));
  }
  for (const more of [{ cc: "b@home.test" }, { bcc: ["b@home.test"] }, { envelope: { to: ["b@home.test"] } }]) {
    await assert.rejects(send({ ...mail, to: "a@home.test", ...more }), /only, not/);
  }
  assert.deepEqual(recipients(), []);
});

test("the alert address may hold several people: each gets their own email", async () => {
  const { sendTest } = await import("../src/alerts.js");
  const off = { ntfySettings: { url: "", topic: "", token: "" }, url: "" };
  assert.deepEqual(await sendTest({ ...off, to: "one@alerts.test, two@alerts.test" }), [{ channel: "email", ok: true, error: null }]);
  assert.deepEqual(recipients(), ["RCPT TO:<one@alerts.test>", "RCPT TO:<two@alerts.test>"]);
  assert.equal(messages.length, 2);
  assert.ok(!messages[0].includes("two@alerts.test") && !messages[1].includes("one@alerts.test"));
});

test("only src/mailer.js talks to the mail server, so nothing goes round the check", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const src = new URL("../src/", import.meta.url);
  for (const f of (await readdir(src)).filter((x) => x.endsWith(".js") && x !== "mailer.js")) {
    assert.ok(!/nodemailer|createTransport/.test(await readFile(new URL(f, src), "utf8")), f);
  }
});

test("a preview hands email to its own mailbox only, whatever server is set", async () => {
  const env = process.env.NODE_ENV, count = messages.length;
  process.env.NODE_ENV = "preview";
  try { await assert.rejects(send({ to: "real.looking@example.com", subject: "s", text: "t" }), /only to its own mailbox/); }
  finally { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; }
  assert.equal(messages.length, count);
  requirePreviewMailbox("mailpit", { NODE_ENV: "preview" });
  requirePreviewMailbox("smtp.example.com", { NODE_ENV: "production" });
});

test("the preview's mailbox passes nothing on, and no live server can ask parents", { skip: !readable("../../../deploy/preview.compose.yml") }, () => {
  const preview = readable("../../../deploy/preview.compose.yml"), live = readable("../../../deploy/docker-compose.yml");
  assert.match(preview, /NODE_ENV: preview/);
  assert.match(preview, /UMS_SMTP_HOST: mailpit\n/);
  assert.doesNotMatch(preview, /MP_SMTP_(RELAY|FORWARD)|MP_WEBHOOK/, "Mailpit passes emails on only when one of these is set");
  assert.deepEqual([...live.matchAll(/NODE_ENV: (\w+)/g)].map((m) => m[1]).filter((x) => x !== "production"), []);
  assert.doesNotMatch(live, /UMS_PARENT_EMAILS|UMS_PREVIEW_REAL/);
  for (const k of ["TO", "KEY", "FROM"]) assert.ok(preview.includes(`UMS_PREVIEW_REAL_${k}: \${PREVIEW_REAL_EMAIL_${k}:-}\n`), "only from the server's own file, empty without it");
});
function readable(p) { try { return readFileSync(new URL(p, import.meta.url), "utf8"); } catch { return ""; } }

test("a preview's real copy: exactly the one allowed address, only on a preview, only with a key", async () => {
  const env = { NODE_ENV: "preview", UMS_PREVIEW_REAL_TO: "me@home.test", UMS_PREVIEW_REAL_KEY: "re_made_up", UMS_PREVIEW_REAL_FROM: "no-reply@school.test" };
  assert.equal(goesOut("me@home.test", env), true);
  for (const to of ["Me@home.test", "me+1@home.test", "me@home.test ", "m.e@home.test", "you@home.test", ["me@home.test"], ""]) assert.equal(goesOut(to, env), false, String(to));
  for (const less of [{ NODE_ENV: "production" }, { NODE_ENV: undefined }, { UMS_PREVIEW_REAL_KEY: "" }, { UMS_PREVIEW_REAL_FROM: "" }, { UMS_PREVIEW_REAL_TO: "" }]) assert.equal(goesOut("me@home.test", { ...env, ...less }), false, JSON.stringify(less));
  await assert.rejects(sendRealCopy({ to: "you@home.test", subject: "s", text: "t" }, env), /one allowed address/);
  await assert.rejects(sendRealCopy({ to: "me@home.test", subject: "s", text: "t" }, { ...env, NODE_ENV: "production" }), /one allowed address/);

  // Through send(), as on the preview: the mailbox gets every email, and the way out only the one.
  const { host, port } = config.smtp, kept = { ...resend }, old = { ...process.env }, out = [], errors = [], log = console.error;
  const { port: here } = server.address();
  const way = net.createServer((x) => { x.write("220 out ESMTP\r\n"); x.setEncoding("utf8"); let data = false;
    x.on("data", (d) => { if (data) { out.push(d); if (d.endsWith("\r\n.\r\n")) { data = false; x.write("250 ok\r\n"); } return; }
      if (/^EHLO/i.test(d)) x.write("250-out\r\n250 AUTH PLAIN\r\n"); else if (/^AUTH/i.test(d)) x.write("235 ok\r\n"); else if (/^DATA/i.test(d)) { data = true; x.write("354 go\r\n"); } else { if (/^RCPT/i.test(d)) out.push(d.trim()); x.write("250 ok\r\n"); } }); });
  await new Promise((r) => way.listen(0, "127.0.0.1", r));
  const { default: nodemailer } = await import("nodemailer"), make = nodemailer.createTransport;
  try {
    Object.assign(process.env, env);
    config.smtp.host = "mailpit";
    Object.assign(resend, { host: "127.0.0.1", port: way.address().port, secure: false });
    nodemailer.createTransport = (o) => make.call(nodemailer, o.host === "mailpit" ? { ...o, host: "127.0.0.1", port: here } : o);
    const { send: fresh } = await import("../src/mailer.js?preview");
    const { resend: r2 } = await import("../src/mailer.js?preview");
    Object.assign(r2, resend);
    const before = messages.length;
    for (const to of ["me@home.test", "Me@home.test", "you@home.test"]) await fresh({ to, subject: "Hello", text: "t" });
    assert.equal(messages.length, before + 3, "the mailbox has all three");
    assert.deepEqual(out.filter((x) => x.startsWith("RCPT")), ["RCPT TO:<me@home.test>"], "one left, to the one address");
    way.close(); r2.port = 1; console.error = (...x) => errors.push(x.join(" "));
    assert.equal(await fresh({ to: "me@home.test", subject: "Hello", text: "t" }), true, "a refused real copy doesn't stop anything");
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /home\.test|re_made_up/);
  } finally { console.error = log; nodemailer.createTransport = make; Object.assign(config.smtp, { host, port }); Object.assign(resend, kept); way.close();
    for (const k of Object.keys(env)) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
});
