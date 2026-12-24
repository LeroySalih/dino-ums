// What's new (Leroy, Dec 23 2026): a short plain line for each change to UMS, on
// Site admin > What's new. One small file per change in ../whats-new/, so two
// branches that each add a line never clash:
//
//   whats-new/2026-12-23-footer-message.txt    <date>-<topic>.txt, one line of text
//
// The files ship with the code, so a server lists only the changes it has.
import { readFileSync, readdirSync } from "node:fs";

const DIR = new URL("../whats-new/", import.meta.url);
const NAME = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.txt$/;

/** [{ date: "2026-12-23", lines: ["..."] }], newest day first. Files not named as above are left out. */
export function readWhatsNew(dir = DIR) {
  const days = new Map();
  for (const file of readdirSync(dir).sort()) {
    const date = NAME.exec(file)?.[1];
    if (!date) continue;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(readFileSync(new URL(file, dir), "utf8").trim());
  }
  return [...days].map(([date, lines]) => ({ date, lines })).reverse();
}

export const whatsNew = readWhatsNew();
