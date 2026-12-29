// The UMS preview only: connects the other previews' sign-in (src/previewapps.js). Run by
// deploy/preview/connect-apps.sh, which sends on stdin the preview Keycloak's admin password, then
// one app per line as JSON, so no secret is on a command line. Refused when NODE_ENV=production.
import { readFileSync } from "node:fs";
import { pool, tx } from "../src/db.js";
import { config } from "../src/config.js";
import { readPreviewApp, connectKeycloak, connectUms } from "../src/previewapps.js";

if (process.env.NODE_ENV === "production") {
  console.error("preview-apps is for the UMS preview only; it will not run when NODE_ENV=production.");
  process.exit(1);
}
try {
  const [password, ...lines] = readFileSync(0, "utf8").split("\n");
  const apps = lines.filter((l) => l.trim()).map(readPreviewApp);
  await connectKeycloak(apps, { url: config.keycloak.internalUrl, password });
  await tx((db) => connectUms(db, apps));
} catch (e) {
  console.error(`FAILED  ${e.message}`);
  process.exitCode = 1;
}
await pool.end();
