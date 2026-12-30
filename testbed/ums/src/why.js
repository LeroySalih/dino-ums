// What UMS writes in its log about an error: enough to find the fault, never a value from the database, a person's
// address or a password. Every console.error in src/ uses it (test/log-errors.test.js checks).
// Keep the word "error" in each: the dashboard's daily scan counts the lines that hold it.

const here = new URL(".", import.meta.url).href;

/** The places in UMS's own code the error came through, nearest first: "people.js:120 < signup.js:88". */
function places(e) {
  const own = [...String(e?.stack ?? "").matchAll(/^\s+at .*?((?:file:\/\/)?\/[^\s()]+):(\d+):\d+\)?$/gm)]
    .map(([, file, line]) => [file.startsWith("file:") ? file : `file://${file}`, line])
    .filter(([file]) => file.startsWith(here) && !file.endsWith("/db.js")).map(([file, line]) => `${file.slice(here.length)}:${line}`);
  return own.length ? ` at ${[...new Set(own)].slice(0, 4).join(" < ")}` : "";
}

/** True for an error Postgres sent. Its message, detail, hint and where can all hold a row's values. */
export const fromDatabase = (e) => typeof e?.severity === "string" && /^[0-9A-Z]{5}$/.test(e.code ?? "");

export function why(e) {
  const at = places(e);
  if (fromDatabase(e)) {
    const names = ["schema", "table", "column", "constraint"].filter((k) => e[k] && !(k === "schema" && e[k] === "public"));
    return `database error ${[e.code, ...names.map((k) => `${k}=${e[k]}`)].join(" ")}${at}`;
  }
  const text = String(e?.message ?? e).split("\n")[0];
  // A mail server's answer names the address it refused.
  if (e?.responseCode || e?.command) return `mail error ${[e.responseCode, e.code].filter(Boolean).join(" ")}${at}`;
  // Keycloak's errors (keycloak.js) hold its answer, which can name a person. An address asked for would too.
  if (text.startsWith("keycloak ")) {
    return `error: ${text.replace(/^(keycloak create user) .*: (\d{3})$/, "$1: $2").replace(/ \S*\/\S*(?=: \d{3}\b)/, "").replace(/(: \d{3})\b.*$/, "$1")}${at}`;
  }
  // Paddle's (paddle.js): the action and its code, without the ids in the path or its words about them.
  if (e?.paddleStatus) return `error: ${text.replace(/\b[a-z]+_[0-9a-z]{20,}/g, "<id>").replace(/(: \d{3}(?: [a-z_]+)?)(?: .*)?$/, "$1")}${at}`;
  // "Unexpected token ... is not valid JSON" quotes the text it read.
  if (e instanceof SyntaxError) return `SyntaxError${at}`;
  const cause = e?.cause?.code ? ` (${e.cause.code})` : "";
  return `${e?.name && e.name !== "Error" ? e.name : "error"}: ${text}${cause}${at}`;
}

/**
 * What the person is told. Only UMS's own refusals carry a status, and their words are written for people. Any other
 * error's words can hold a value from the database, or the address Keycloak was asked about.
 */
export const publicMessage = (e) => (e?.status ? e.message : "Something went wrong");

/** An error nobody caught: Node would print all of it, so say why and stop as Node does. */
export function stopOnUncaught(proc = process) {
  proc.on("uncaughtException", (e) => { console.error("[ums] stopped:", why(e)); proc.exit(1); });
}
