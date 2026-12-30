// The real mail sender (src/mailer.js, nodemailer) against a small SMTP server on
// this machine. Every other test swaps the sender out, so this is the only test
// that shows an email really leaves UMS and goes to the right address.
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { config } from "../src/config.js";
import { readFileSync } from "node:fs";
import { requirePreviewMailbox, send } from "../src/mailer.js";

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
  assert.doesNotMatch(live, /UMS_PARENT_EMAILS/);
});
function readable(p) { try { return readFileSync(new URL(p, import.meta.url), "utf8"); } catch { return ""; } }
