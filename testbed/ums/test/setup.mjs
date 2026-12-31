// Loaded before every test file (npm test).
import pg from "pg";

// The tests run as UMS does on a server (design rule 39): its own login has the rows only, and another one owns the
// tables. Given Postgres's own login for a *_test database, this makes both. test/logins.js has them for a test that
// must do more than UMS may.
process.env.UMS_DATABASE_URL ??= "postgres://postgres:postgres@localhost:5432/ums_test";
const admin = new URL(process.env.UMS_DATABASE_URL), name = admin.pathname.slice(1);
if (/^\w+_test$/.test(name) && !process.env.UMS_TEST_OWNER_URL) {
  const db = new pg.Client({ connectionString: admin.href });
  await db.connect();
  if ((await db.query("select rolsuper from pg_roles where rolname = current_user")).rows[0].rolsuper) {
    // The logins belong to the whole Postgres server: one at a time, also for runs on other databases. Such a lock counts
    // within one database only, so it is taken in the one that they all have.
    const shared = new pg.Client({ connectionString: Object.assign(new URL(admin), { pathname: "/postgres" }).href });
    await shared.connect();
    await shared.query("select pg_advisory_lock(20261231)");
    for (const role of ["ums_test_owner", "ums_app"]) {
      if (!(await db.query("select 1 from pg_roles where rolname = $1", [role])).rowCount) await db.query(`create role ${role}`);
      await db.query(`alter role ${role} login noinherit nosuperuser nocreatedb nocreaterole nobypassrls password 'made-up'`);
    }
    await db.query(`grant set on parameter ums.viewer to ums_test_owner; alter database ${name} owner to ums_test_owner; revoke all on database ${name} from public; grant connect on database ${name} to ums_app`);
    await shared.end(); // and the lock with it
    // What an earlier run made with Postgres's own login.
    if ((await db.query("select 1 from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relowner = 'postgres'::regrole limit 1")).rowCount) {
      await db.query("drop schema public cascade; create schema public authorization pg_database_owner");
    }
    const as = (username) => Object.assign(new URL(admin), { username, password: "made-up" }).href;
    process.env.UMS_TEST_ADMIN_URL = admin.href;
    process.env.UMS_TEST_OWNER_URL = as("ums_test_owner");
    process.env.UMS_DATABASE_URL = as("ums_app");
  }
  await db.end();
}

// UMS starts with every way in off (src/installation.js), which most tests aren't about: they need a school whose
// staff are invited and whose pupils join by class link. So the tests start with
// Guest, Teacher and School on; test/all-flows-off.test.js checks them off.
const { _setInstallation, readInstallation } = await import("../src/installation.js");
_setInstallation({ ...readInstallation(), guest: true, teacher: true, school: true });
