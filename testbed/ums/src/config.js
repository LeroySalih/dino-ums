// All settings come from the environment; defaults suit `docker compose up`
// and also a local run (see testbed/README.md).
import { readFileSync } from "node:fs";

const env = (k, d) => process.env[k] ?? d;
// On a server the password of UMS's own database login (ums_app) is in a file that only UMS gets
// (deploy/postgres/ums-logins.sh), not in the settings.
function databaseUrl() {
  const url = env("UMS_DATABASE_URL", "postgres://postgres:postgres@localhost:5432/ums"), file = process.env.UMS_DATABASE_PASSWORD_FILE;
  if (!file) return url;
  const u = new URL(url);
  u.password = readFileSync(file, "utf8").trim();
  return u.href;
}

export const config = {
  port: Number(env("PORT", 4000)),
  publicUrl: env("UMS_PUBLIC_URL", "http://localhost:4000"),
  databaseUrl: databaseUrl(),
  keyFile: env("UMS_KEY_FILE", new URL("../data/context-signing-key.json", import.meta.url).pathname),
  contextTokenSeconds: Number(env("UMS_CONTEXT_TOKEN_SECONDS", 900)),
  // Above this many classes, a teacher's cap says "classes": "*" (ask the API).
  capClassLimit: Number(env("UMS_CAP_CLASS_LIMIT", 50)),
  // Keys for encrypted pupil fields (src/fieldcrypt.js): "kid:base64key,..."
  // with 32-byte keys, newest first. Kept outside the database. Unset = no
  // encrypted field can be written or read (UMS refuses).
  fieldKeys: env("UMS_FIELD_KEYS", ""),
  keycloak: {
    // The browser-facing URL (the token issuer) and the one UMS uses to reach
    // Keycloak. They differ inside docker compose.
    publicUrl: env("KC_PUBLIC_URL", "http://localhost:8080"),
    internalUrl: env("KC_INTERNAL_URL", env("KC_PUBLIC_URL", "http://localhost:8080")),
    realm: env("KC_REALM", "mrsalih"),
    clientId: env("KC_UMS_CLIENT_ID", "ums-backend"),
    clientSecret: env("KC_UMS_CLIENT_SECRET", "ums-backend-dev-secret"),
    // Sign-up pages (src/signup.js): UMS's own browser client, which opens
    // Keycloak's registration form and receives the result at /signup/callback.
    signupClientId: env("KC_SIGNUP_CLIENT_ID", "ums-signup"),
    signupClientSecret: env("KC_SIGNUP_CLIENT_SECRET", "ums-signup-dev-secret"),
    // Export links (src/exports.js): a public client whose sign-in always asks
    // for the password and an authenticator app code (GDPR day 4).
    exportClientId: env("KC_EXPORT_CLIENT_ID", "ums-export"),
  },
  // Platform admin API (/v1/admin, src/admin.js), used by the UMS admin MCP
  // server. Tokens must come from one of these Keycloak clients and carry this
  // audience (the MCP server's URL; the realm's audience mapper puts it there).
  admin: {
    clients: env("UMS_ADMIN_CLIENTS", "claude-ums-mcp").split(",").map((s) => s.trim()).filter(Boolean),
    audience: env("UMS_ADMIN_AUDIENCE", "http://localhost:4100/mcp"),
    // Platform admin sign-in rules (src/adminlogin.js, GDPR rule 24).
    twoStep: env("UMS_ADMIN_TWO_STEP", "off") === "on",
    separateLogin: env("UMS_ADMIN_SEPARATE_LOGIN", "off") === "on",
    // The first site admin, made at start when there is none (src/platformadmin.js).
    bootstrap: { email: env("UMS_BOOTSTRAP_ADMIN_EMAIL", ""), password: env("UMS_BOOTSTRAP_ADMIN_PASSWORD", "") },
  },
  // Billing (docs/design/07-billing.md). Trials run in UMS; Paddle is only
  // used for checkout and paid subscriptions. Without PADDLE_API_KEY and
  // PADDLE_WEBHOOK_SECRET, trials still work and checkout answers 503.
  billing: {
    trialPlan: env("UMS_TRIAL_PLAN", "school"),
    trialDays: Number(env("UMS_TRIAL_DAYS", 7)),
    // A paid plan stays on this long past Paddle's billing period end, in case
    // a renewal or cancel webhook is late or lost.
    paidGraceDays: Number(env("UMS_PAID_GRACE_DAYS", 14)),
    sweepSeconds: Number(env("UMS_BILLING_SWEEP_SECONDS", 300)),
  },
  paddle: {
    env: env("PADDLE_ENV", "sandbox"),
    apiKey: env("PADDLE_API_KEY", ""),
    webhookSecret: env("PADDLE_WEBHOOK_SECRET", ""),
    // Client-side token (public, test_... or live_...) for the checkout page.
    clientToken: env("PADDLE_CLIENT_TOKEN", ""),
    toleranceSeconds: Number(env("PADDLE_WEBHOOK_TOLERANCE_SECONDS", 300)),
  },
  // Sign-up (src/signup.js). Keycloak checks the email before it hands the
  // person back (realm "Verify email" on); this refuses an unverified one too.
  signup: {
    requireVerifiedEmail: env("UMS_SIGNUP_REQUIRE_VERIFIED_EMAIL", "true") === "true",
    inviteDays: Number(env("UMS_INVITE_DAYS", 14)),
  },
  // Email UMS sends itself (school invitations). Without UMS_SMTP_HOST nothing
  // is sent and the invite link is handed back to whoever made the invitation.
  smtp: {
    host: env("UMS_SMTP_HOST", ""),
    port: Number(env("UMS_SMTP_PORT", 587)),
    user: env("UMS_SMTP_USER", ""),
    password: env("UMS_SMTP_PASSWORD", ""),
    from: env("UMS_SMTP_FROM", "mr-salih.org <no-reply@mr-salih.org>"),
  },
  // Warning signs in the audit log (src/alerts.js, GDPR day 4). High-risk
  // events go at once to our own ntfy server (rule 26: server, topic and access
  // token, all three needed), to this email address and/or are POSTed as JSON to
  // this URL (ids only, no names). With none set, they wait, and are in the server log.
  alerts: {
    email: env("UMS_ALERT_EMAIL", ""),
    webhook: env("UMS_ALERT_WEBHOOK", ""),
    ntfy: { url: env("UMS_NTFY_URL", ""), topic: env("UMS_NTFY_TOPIC", ""), token: env("UMS_NTFY_TOKEN", "") },
    sendSeconds: Number(env("UMS_ALERT_SEND_SECONDS", 30)),
  },
  // Bulk exports (src/exports.js, GDPR day 4). Opening an export link needs a
  // fresh sign-in with a second factor (Keycloak step-up, acr "mfa"; set up by
  // deploy/scripts/set-export-mfa.sh). "off" only for a stand-in without it.
  exports: {
    requireMfa: env("UMS_EXPORT_MFA", "on") !== "off",
    // How long after that sign-in the link can still be opened.
    mfaMinutes: Number(env("UMS_EXPORT_MFA_MINUTES", 10)),
  },
  // School data agreements and what happens when one ends
  // (docs/design/10-school-agreements.md).
  retention: {
    // No pupil features until a school's agreement is in force.
    requireAgreement: env("UMS_REQUIRE_SCHOOL_AGREEMENT", "true") === "true",
    // After an agreement ends: read-only this long, then deleted.
    readOnlyMonths: Number(env("UMS_READ_ONLY_MONTHS", 12)),
    // Then the server deletes the group's data (src/retention.js).
    autoDelete: env("UMS_RETENTION_AUTO_DELETE", "true") === "true",
    sweepHours: Number(env("UMS_RETENTION_SWEEP_HOURS", 6)),
    // Every other retention period (GDPR rule 13; src/retentionjobs.js). The
    // jobs run with the sweep. "preview" (the default) only works out and
    // records what is due; "delete" deletes it. Turn on by hand on each server.
    jobs: env("UMS_RETENTION_JOBS", "preview") === "delete" ? "delete" : "preview",
    activityMonths: Number(env("UMS_KEEP_ACTIVITY_MONTHS", 24)),
    auditYears: Math.max(6, Number(env("UMS_KEEP_AUDIT_YEARS", 6)))   /* the database refuses less (migration 057) */,
    leaverDays: Number(env("UMS_KEEP_LEAVERS_DAYS", 90)),
    inactiveMonths: Number(env("UMS_INACTIVE_MONTHS", 24)),
    inactiveGraceDays: Number(env("UMS_INACTIVE_GRACE_DAYS", 90)),
    billingYears: Number(env("UMS_KEEP_BILLING_YEARS", 6)),
    agreementYears: Number(env("UMS_KEEP_AGREEMENTS_YEARS", 6)),
    changeFeedDays: Number(env("UMS_KEEP_CHANGE_FEED_DAYS", 400)),
  },
  // Where people send privacy requests and concerns (GDPR rule 21; /concern).
  privacyEmail: env("UMS_PRIVACY_EMAIL", "privacy@mr-salih.org"),
  // Home accounts 90 days after a paid plan lapses (src/homeaccounts.js):
  // "preview" (default) only reports, "on" emails the parent and deletes, "off" stops it.
  homeLapseJobs: ["off", "preview", "on"].includes(env("UMS_HOME_LAPSE_JOBS", "preview")) ? env("UMS_HOME_LAPSE_JOBS", "preview") : "preview",
  // UMS's own signed-in pages (/account, /school/...).
  // UMS's own signed-in pages: signed out after idleHours without use (Leroy, Dec 28 2026; the same
  // in Keycloak, SignInTimeLimit.java), and sessionHours after sign-in however much they are used.
  web: { idleHours: 2, sessionHours: Number(env("UMS_WEB_SESSION_HOURS", 8)) },
  // Keycloak client id -> UMS app code, for clients allowed to get context tokens.
  // UMS_APPS="clientId=appCode,clientId=appCode", e.g. "dino=dino".
  apps: Object.fromEntries(
    env("UMS_APPS", "dino-lite=dino").split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split("=").map((s) => s.trim())),
  ),
};
