// The printable class list (docs/design/22-teacher-without-a-school.md): first
// the teacher's own list, with a blank space to write each pupil's name in by
// hand, then one slip for each pupil to cut out, with no name on it. Written
// straight as PDF with its built-in Helvetica, so UMS needs no PDF library.
import { DELETE_NOTE } from "./noschool.js";

const W = 595, H = 842, M = 42; // A4 in points

/** PDF text in WinAnsi (Latin letters). Anything else, such as Arabic, prints as "?". */
const text = (s) => String(s).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-")
  .replace(/[^\x20-\x7e\xa0-\xff]/gu, "?").replace(/[\\()]/g, "\\$&");
const say = (x, y, size, s, font = "F1") => `BT /${font} ${size} Tf ${x} ${y} Td (${text(s)}) Tj ET`;
const line = (x1, y1, x2, y2) => `${x1} ${y1} m ${x2} ${y2} l S`;
const box = (x, y, w, h) => `${x} ${y} ${w} ${h} re S`;

/** Puts pages (lists of drawing commands) together as one file. */
function build(pages, title) {
  const objs = [];
  const add = (s) => objs.push(s);
  const kids = pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ");
  add("<< /Type /Catalog /Pages 2 0 R /Lang (en-GB) /ViewerPreferences << /DisplayDocTitle true >> >>");
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  add(`<< /Title (${text(title)}) /Producer (mr-salih.org) >>`);
  pages.forEach((cmds, i) => {
    const body = cmds.join("\n");
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`);
    add(`<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => { const pos = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return pos; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}`
    + `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const LIST_ROWS = 22, SLIPS = 10;
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

/**
 * rows: [{ name, pin }]. site: the app's address, as a pupil types it (null =
 * "the app your teacher shows you"). whole: every pupil, not only new PINs.
 */
export function classPdf({ className, code, rows, site = null, whole = true }) {
  const where = site ?? "the app your teacher shows you";
  const lists = chunks(rows, LIST_ROWS), slips = chunks(rows, SLIPS), pages = [];
  lists.forEach((part, i) => {
    const p = ["0.6 w", say(M, 786, 20, whole ? "Class list" : "New PINs", "F2"), say(M, 762, 13, className),
      say(M, 742, 10, "For the teacher. Write each pupil's name by hand. Keep this paper safe, and don't photograph or upload it."),
      say(M, 727, 10, `Class code: ${code}. ${DELETE_NOTE}`)];
    const top = 706, rh = 27, cols = [M, 262, 420, W - M];
    p.push(say(cols[0] + 6, top - 17, 11, "Pupil's name", "F2"), say(cols[1] + 6, top - 17, 11, "Made-up name", "F2"), say(cols[2] + 6, top - 17, 11, "PIN", "F2"));
    part.forEach((r, k) => {
      const y = top - rh * (k + 2) + 9;
      p.push(say(cols[1] + 6, y, 12, r.name), say(cols[2] + 6, y, 12, r.pin, "F2"));
    });
    const bottom = top - rh * (part.length + 1);
    for (let k = 0; k <= part.length + 1; k++) p.push(line(cols[0], top - rh * k, cols[3], top - rh * k));
    for (const x of cols) p.push(line(x, top, x, bottom));
    if (lists.length > 1) p.push(say(M, 40, 9, `List page ${i + 1} of ${lists.length}`));
    pages.push(p);
  });
  for (const part of slips) {
    const p = ["0.6 w", say(M, 806, 9, "Cut these out and give one to each pupil.")];
    const w = (W - 2 * M) / 2, h = 148;
    part.forEach((r, k) => {
      const x = M + (k % 2) * w, y = 796 - h * (Math.floor(k / 2) + 1), t = y + h;
      p.push(box(x, y, w, h), say(x + 10, t - 19, 10, `Go to ${where}`), say(x + 10, t - 33, 10, "Choose to sign in with a class code. Type:"),
        say(x + 10, t - 56, 10, "Class code"), say(x + 95, t - 57, 14, code, "F2"),
        say(x + 10, t - 77, 10, "Made-up name"), say(x + 95, t - 78, 14, r.name, "F2"),
        say(x + 10, t - 98, 10, "PIN"), say(x + 95, t - 99, 14, r.pin, "F2"),
        say(x + 10, t - 120, 8, "Keep your PIN secret. Lost it? Ask your teacher for a new one."), say(x + 10, t - 133, 8, "Work is deleted 90 days after the class was last used."));
    });
    pages.push(p);
  }
  return build(pages, whole ? "Class list" : "New PINs");
}
