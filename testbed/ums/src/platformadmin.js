// Site (platform) admins: granting and revoking, and the first one, set in the server's .env
// file (Leroy, 23 Dec 2026).
//
//   UMS_BOOTSTRAP_ADMIN_EMAIL / UMS_BOOTSTRAP_ADMIN_PASSWORD
//
// When UMS starts and no active site admin exists, it makes this login in Keycloak and makes it
// site admin. The password works once: Keycloak asks for a new one and for a one-time code
// set-up at the first sign-in (GDPR rule 24). As soon as there is a site admin the settings are
// ignored, so they never reset a password or bring back an admin who was removed.
import * as keycloak from "./keycloak.js";
import { audit } from "./people.js";
import { why } from "./why.js";

const inSchool = async (db, accountId) => (await db.query(
  `select 1 from person p join membership m on m.person_id = p.id
    where p.account_id = $1 and p.status = 'active' and m.status in ('active','pending') limit 1`, [accountId])).rowCount > 0;

/** Finds or makes the account row for a Keycloak user. */
export async function accountFor(db, { sub, email }) {
  return (await db.query(
    `insert into account (keycloak_sub, email, display_name) values ($1, $2, $3)
     on conflict (keycloak_sub) do update set email = coalesce(account.email, excluded.email)
     returning id, status, is_platform_admin`, [sub, email, email])).rows[0];
}

/**
 * Makes an account site admin, or takes it away, with an audit row. Granting asks Keycloak for a
 * one-time code set-up at the next sign-in, unless there is one. Returns { inSchool }.
 */
export async function setPlatformAdmin(db, { account, sub, on = true, via, kc = keycloak }) {
  // The code set-up first: if Keycloak fails here, nobody is site admin without it.
  if (on && !(await kc.hasOtp(sub))) await kc.addRequiredAction(sub, "CONFIGURE_TOTP");
  await db.query(`update account set is_platform_admin = $2 where id = $1`, [account.id, on]);
  await audit(db, { via, action: on ? "admin.platform_admin.grant" : "admin.platform_admin.revoke",
    targetType: "account", targetId: account.id, before: { is_platform_admin: account.is_platform_admin }, after: { is_platform_admin: on } });
  return { inSchool: await inSchool(db, account.id) };
}

/** A problem with the settings themselves: trying again won't help. */
const refuse = (message) => Object.assign(new Error(message), { refused: true });

/**
 * Makes the site admin named in .env if there is none. Returns "off" (not set), "ignored" (there
 * is a site admin already), "created" (new login) or "granted" (a login that was already there;
 * its password is left alone). Throws, with refused: true when the settings are the problem.
 */
export async function bootstrapSiteAdmin(db, { email: rawEmail, password, kc = keycloak }) {
  const email = String(rawEmail ?? "").trim().toLowerCase();
  if (!email) return "off";
  if ((await db.query(`select 1 from account where is_platform_admin and status = 'active' limit 1`)).rowCount) return "ignored";
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw refuse("UMS_BOOTSTRAP_ADMIN_EMAIL is not an email address");

  let user = await kc.findUserByEmail(email);
  const outcome = user ? "granted" : "created";
  if (user) {
    // Somebody may have signed up with this address: it has to be proven theirs.
    if (!user.emailVerified) throw refuse("a login with UMS_BOOTSTRAP_ADMIN_EMAIL exists but its email address was never checked");
    if (user.enabled === false) throw refuse("the login with UMS_BOOTSTRAP_ADMIN_EMAIL is switched off");
  } else {
    if (!password || password.length < 12 || password === "change-me") throw refuse("UMS_BOOTSTRAP_ADMIN_PASSWORD needs at least 12 characters");
    try {
      user = { id: await kc.createUser({ username: email, email, password: { value: password, temporary: true }, requiredActions: ["CONFIGURE_TOTP"] }) };
    } catch (e) {
      if (e.code === "password_refused" || /: 400 /.test(e.message)) throw refuse("Keycloak refused UMS_BOOTSTRAP_ADMIN_PASSWORD (its password rules, or a password found in a data breach): choose another");
      throw e;
    }
  }

  const account = await accountFor(db, { sub: user.id, email });
  if (account.status !== "active") throw refuse("the login with UMS_BOOTSTRAP_ADMIN_EMAIL is not active in UMS");
  if (await inSchool(db, account.id)) throw refuse("the login with UMS_BOOTSTRAP_ADMIN_EMAIL is in a school: site admin needs its own login, used for nothing else");
  if ((await db.query(`select 1 from audit_log where action = 'admin.platform_admin.revoke' and target_id = $1 limit 1`, [account.id])).rowCount) {
    throw refuse("site admin was taken away from the login with UMS_BOOTSTRAP_ADMIN_EMAIL: use another address, or scripts/make-platform-admin.js");
  }
  await setPlatformAdmin(db, { account, sub: user.id, via: "bootstrap", kc });
  return outcome;
}

/** An error's own words, without the address or password (Keycloak's errors name the URL). */
const whyHere = (e, { email, password }) => [password, email?.trim(), email?.trim().toLowerCase(), encodeURIComponent(email?.trim().toLowerCase() ?? "")]
  .filter(Boolean).reduce((text, secret) => text.replaceAll(secret, "..."), why(e));

/**
 * Runs bootstrapSiteAdmin as UMS starts. Keycloak may still be importing its realm, so it tries
 * again for a while; a problem is logged and never stops UMS. The log never holds the address or
 * the password.
 */
export async function runBootstrap(db, settings, { attempts = 60, waitMs = 5000, log = console } = {}) {
  for (let n = 1; ; n++) {
    try {
      const outcome = await bootstrapSiteAdmin(db, settings);
      if (outcome === "created") log.log("[bootstrap] first site admin made from .env. Sign in at /admin: it asks for a new password and a one-time code. Then remove UMS_BOOTSTRAP_ADMIN_* from .env.");
      if (outcome === "granted") log.log("[bootstrap] the login in UMS_BOOTSTRAP_ADMIN_EMAIL already existed and is now site admin; its password is unchanged.");
      if (outcome === "ignored") log.log("[bootstrap] there is a site admin already: UMS_BOOTSTRAP_ADMIN_* is ignored and can be removed from .env.");
      return outcome;
    } catch (e) {
      if (e.refused) { log.error(`[bootstrap] no site admin made: ${e.message}.`); return "refused"; }
      if (n === 1) log.warn("[bootstrap] can't make the first site admin yet (is Keycloak still starting?); trying again.");
      if (n >= attempts) { log.error(`[bootstrap] gave up making the first site admin (${whyHere(e, settings)}). Restart UMS to try again.`); return "failed"; }
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
