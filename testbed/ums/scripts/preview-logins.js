// The UMS preview's own logins (src/previewlogins.js): site admin leroy@mr-salih-test.org, and
// leroy@bisak-test.org, school admin of the made-up school BISAK. Both use password
// UMS_TEST_PASSWORD (default Ums-test-1). Run by scripts/preview.sh on every start, after the DINO
// import and before seed:extra (which switches apps on and records an interim data agreement for
// every verified school, BISAK included). Re-runnable. Refused when NODE_ENV=production.
import { pool, tx } from "../src/db.js";
import { migrate } from "../src/migrate.js";
import { setPreviewLogins, setPreviewTestSchool, TEST_SCHOOL, MORE_SCHOOLS, A02, T02, SITE_ADMIN, SCHOOL_ADMIN } from "../src/previewlogins.js";

if (process.env.NODE_ENV === "production") {
  console.error("preview-logins makes logins with a known password; it will not run when NODE_ENV=production.");
  process.exit(1);
}
const PASSWORD = process.env.UMS_TEST_PASSWORD ?? "Ums-test-1";
await migrate({ log: () => {} });
await tx(async (db) => {
  await setPreviewLogins(db, { password: PASSWORD });
  await setPreviewTestSchool(db, { password: PASSWORD });
});
console.log(`Preview logins (password ${PASSWORD}): ${SITE_ADMIN} (site admin), ${SCHOOL_ADMIN} (school admin of BISAK), ${TEST_SCHOOL.people.map((p) => `${p.email} (${p.role} in BISAK (Test))`).join(", ")}, ${A02.email} (school admin of ${MORE_SCHOOLS.north.name}), ${T02.email} (teacher in BISAK (Test) and ${MORE_SCHOOLS.oakfield.name})`);
await pool.end();
