// Calls to Keycloak made as UMS's own service account (client ums-backend,
// realm-management manage-users): create users, find them, enable/disable,
// and set pupil PINs through the extension's endpoint.
import { config } from "./config.js";

const kc = config.keycloak;
const base = `${kc.internalUrl}/realms/${kc.realm}`;
const admin = `${kc.internalUrl}/admin/realms/${kc.realm}`;

/**
 * One line in UMS's log for an answer UMS didn't expect: Keycloak itself logs nothing for some of them, for example a
 * 409 or a 400 when its database refused. Only the action and the status code: the address asked for and Keycloak's own
 * words can name a person. "error" is the word the dashboard's daily scan counts.
 */
function unexpected(action, status, message = `keycloak ${action}: ${status}`) {
  console.error(`[keycloak] error ${status}: ${action}`);
  return new Error(message);
}

let cached = { token: null, exp: 0 };

async function serviceToken() {
  if (cached.token && Date.now() < cached.exp - 10_000) return cached.token;
  const res = await fetch(`${base}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: kc.clientId, client_secret: kc.clientSecret }),
  });
  if (!res.ok) throw unexpected("service token", res.status);
  const body = await res.json();
  cached = { token: body.access_token, exp: Date.now() + body.expires_in * 1000 };
  return cached.token;
}

/**
 * A plain-words reason when Keycloak's answer is a password policy refusal,
 * else null. Keycloak names the policy's message key in errorMessage.
 */
export function passwordRefusal(text) {
  let key = "";
  try { const j = JSON.parse(text); key = String(j?.errorMessage ?? j?.error ?? ""); } catch { return null; }
  if (key.includes("invalidPasswordPwned")) return "That password has appeared in a data breach somewhere, so it is easy to guess. Please choose a different one.";
  if (key.includes("invalidPasswordNotUsername") || key.includes("invalidPasswordNotEmail")) return "Your password can't be your username or email.";
  if (key.includes("invalidPasswordMinLength")) return "Your password needs at least 8 characters.";
  if (key.startsWith("invalidPassword")) return "That password isn't allowed. Please choose a different one.";
  return null;
}

/**
 * action: what UMS is doing, in fixed words, for the log. Two answers are expected: 404 (the caller decides) and a
 * password the realm's policy refuses. A 409 is not: UMS looks for the username and the address before it makes a login.
 */
async function call(action, method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${await serviceToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    // The realm's password policy refused it (e.g. pwnedPasswords, GDPR rule 17).
    if (res.status === 400) {
      const refusal = passwordRefusal(text);
      if (refusal) throw Object.assign(new Error(refusal), { status: 400, code: "password_refused" });
    }
    // The action, not the address: that holds the id, username or email address of the person.
    throw unexpected(action, res.status, `keycloak ${action}: ${res.status} ${text}`);
  }
  return res;
}

export async function findUserByUsername(username) {
  const res = await call("find user by username", "GET", `${admin}/users?exact=true&username=${encodeURIComponent(username)}`);
  const list = await res.json();
  return list[0] ?? null;
}

export async function findUserByEmail(email) {
  const res = await call("find user by email", "GET", `${admin}/users?exact=true&email=${encodeURIComponent(email)}`);
  const list = await res.json();
  return list[0] ?? null;
}

/**
 * Creates a Keycloak user and returns its id.
 * emailVerified false (with an email): Keycloak emails a link to confirm the
 * address at the first sign-in, and lets nobody in until it is opened.
 * password: { bcrypt } imports a DINO hash as-is; { value, temporary } sets a plain one.
 */
export async function createUser({ username, email, firstName, lastName, enabled = true, password, requiredActions = [], emailVerified = !!email }) {
  const credentials = [];
  if (password?.bcrypt) {
    credentials.push({
      type: "password",
      credentialData: JSON.stringify({ hashIterations: -1, algorithm: "bcrypt", additionalParameters: {} }),
      secretData: JSON.stringify({ value: password.bcrypt, salt: "", additionalParameters: {} }),
    });
  } else if (password?.value) {
    credentials.push({ type: "password", value: password.value, temporary: !!password.temporary });
  }
  const res = await call("create user", "POST", `${admin}/users`, {
    username, email: email ?? undefined, firstName, lastName, enabled,
    emailVerified: Boolean(email && emailVerified), requiredActions, credentials,
  });
  if (res.status !== 201) throw unexpected("create user", res.status);
  return res.headers.get("location").split("/").pop();
}

/** True when the user has a one-time code (OTP) set up. */
export async function hasOtp(userId) {
  const res = await call("read credentials", "GET", `${admin}/users/${userId}/credentials`);
  return res.ok && (await res.json()).some((c) => c.type === "otp");
}

/** Adds a required action (e.g. CONFIGURE_TOTP) for the user's next sign-in. */
export async function addRequiredAction(userId, action) {
  const res = await call("add required action", "GET", `${admin}/users/${userId}`);
  const user = await res.json();
  const actions = [...new Set([...(user.requiredActions ?? []), action])];
  await call("add required action", "PUT", `${admin}/users/${userId}`, { requiredActions: actions });
}

export async function setEnabled(userId, enabled) {
  await call("switch login on or off", "PUT", `${admin}/users/${userId}`, { enabled });
}

/** Sets or replaces a pupil's PIN (custom credential, via the extension). */
export async function setPin(userId, pin) {
  const res = await call("set pin", "POST", `${base}/pupil-pin/users/${userId}/pin`, { pin });
  if (res.status !== 204) throw unexpected("set pin", res.status);
}

/**
 * Takes away the roles every new user gets, which let them open Keycloak's own
 * account pages and type a name or an email address there. For pupils of a
 * teacher without a school: no page may let anyone do that (GDPR rule 25).
 */
export async function withoutAccountPages(userId) {
  const url = `${admin}/users/${userId}/role-mappings/realm`;
  const roles = await (await call("take away account pages", "GET", url)).json();
  if (roles.length) await call("take away account pages", "DELETE", url, roles);
}

export async function deleteUser(userId) {
  await call("delete user", "DELETE", `${admin}/users/${userId}`);
}

/** Sets a password; temporary makes Keycloak ask for a new one at the next sign-in. */
export async function setPassword(userId, value, { temporary = false } = {}) {
  const res = await call("set password", "PUT", `${admin}/users/${userId}/reset-password`, { type: "password", value, temporary });
  if (res.status !== 204) throw unexpected("set password", res.status);
}

/** Ends one Keycloak sign-in session (all apps using it are signed out). */
export async function deleteSession(sessionId) {
  const res = await call("delete session", "DELETE", `${admin}/sessions/${encodeURIComponent(sessionId)}`);
  if (res.status !== 204 && res.status !== 404) throw unexpected("delete session", res.status);
}

/** Ends every Keycloak sign-in session a user has. */
export async function endUserSessions(userId) {
  const res = await call("end sessions", "POST", `${admin}/users/${userId}/logout`);
  if (res.status !== 204 && res.status !== 404) throw unexpected("end sessions", res.status);
}

/** Changes a user's first and last name (site admin "edit user"). */
export async function setNames(userId, { firstName, lastName }) {
  const res = await call("set names", "PUT", `${admin}/users/${userId}`, { firstName, lastName });
  if (res.status !== 204) throw unexpected("set names", res.status);
}

/**
 * Puts an email address on a user, or takes it off (null). Keycloak sends
 * "Forgot your password?" links only to this address. It counts as confirmed:
 * the realm would otherwise stop the user signing in until they open a link.
 * verified: false for an address the person still has to confirm.
 */
export async function setEmail(userId, email, { verified = true } = {}) {
  const user = await (await call("set email", "GET", `${admin}/users/${userId}`)).json();
  const res = await call("set email", "PUT", `${admin}/users/${userId}`, { ...user, email: email ?? "", emailVerified: Boolean(email) && verified });
  if (res.status !== 204) throw unexpected("set email", res.status);
}

/**
 * Says at the sign-in page that this login is suspended because the child is
 * under 13, or (false) takes it back. Shown only after the right password, while
 * the login is off (the extension's SuspendedAccountSignIn).
 */
export async function setSuspendedUnderThirteen(userId, suspended) {
  const res = await call("suspended account message", suspended ? "PUT" : "DELETE", `${base}/suspended-account/users/${userId}`);
  if (res.status !== 204) throw unexpected("suspended account message", res.status);
}

/**
 * Says that this pupil's email address is for contact only (the school recorded it), so typing it on the
 * sign-in page doesn't sign in (the extension's SuspendedAccountSignIn), or (false) takes that back. Call it
 * after setEmail, which can drop the mark.
 */
export async function setContactEmailOnly(userId, only) {
  const res = await call("contact email only", only ? "PUT" : "DELETE", `${base}/pupil-pin/users/${userId}/contact-email`);
  if (res.status !== 204) throw unexpected("contact email only", res.status);
}

/** One Keycloak user by id, or null. */
export async function getUser(userId) {
  const res = await call("read user", "GET", `${admin}/users/${userId}`);
  return res.status === 404 ? null : res.json();
}

/** Emails the user Keycloak's "choose a new password" link (uses the realm's SMTP settings). */
export async function sendPasswordEmail(userId) {
  const res = await call("password email", "PUT", `${admin}/users/${userId}/execute-actions-email?lifespan=86400`, ["UPDATE_PASSWORD"]);
  if (res.status !== 204) throw unexpected("password email", res.status);
}

/**
 * What Keycloak knows about one login, for the site admin person page: whether
 * it is switched on, the email check, what it still has to do at its next
 * sign-in, its credential types (password, pupil-pin, otp), linked Google or
 * Microsoft sign-ins, open sessions and failed-password lock-outs. No secrets
 * leave Keycloak: credentials come back as types and dates only.
 * Returns null when Keycloak has no such user.
 */
export async function loginDetails(userId) {
  const id = encodeURIComponent(userId);
  const json = async (path) => {
    const res = await call("read login details", "GET", `${admin}${path}`);
    return res.status === 404 ? null : res.json();
  };
  const user = await json(`/users/${id}`);
  if (!user) return null;
  const [credentials, identities, sessions, lockout] = await Promise.all([
    json(`/users/${id}/credentials`),
    json(`/users/${id}/federated-identity`),
    json(`/users/${id}/sessions`),
    json(`/attack-detection/brute-force/users/${id}`).catch(() => null),
  ]);
  const ms = (t) => (t ? new Date(t).toISOString() : null);
  return {
    username: user.username ?? null,
    email: user.email ?? null,
    enabled: user.enabled !== false,
    email_verified: Boolean(user.emailVerified),
    required_actions: user.requiredActions ?? [],
    created_at: ms(user.createdTimestamp),
    credentials: (credentials ?? []).map((c) => ({ type: c.type, created_at: ms(c.createdDate) })),
    identity_providers: (identities ?? []).map((f) => f.identityProvider),
    sessions: (sessions ?? []).length,
    last_seen_at: ms(Math.max(0, ...(sessions ?? []).map((s) => s.lastAccess ?? 0)) || null),
    locked_out: Boolean(lockout?.disabled),
    failed_sign_ins: lockout?.numFailures ?? 0,
    last_failed_at: ms(lockout?.lastFailure || null),
  };
}

/**
 * One page of the events Keycloak saved since `from` (epoch ms), oldest first. kind: "user"
 * (sign-ins, wrong passwords, lockouts) or "admin" (changes made by admins). Needs the
 * view-events role, which the extension gives at each start (SavedEvents.java). "console_user" and
 * "console_admin" are the same for Keycloak's own admin realm, "master" (SavedEventsResource.java).
 */
export async function savedEvents(kind, { from = 0, first = 0, max = 200 } = {}) {
  const where = { user: `${admin}/events`, admin: `${admin}/admin-events`,
    console_user: `${base}/saved-events/console/user`, console_admin: `${base}/saved-events/console/admin` }[kind];
  const res = await call(`read ${kind} events`, "GET", `${where}?dateFrom=${from}&first=${first}&max=${max}&direction=asc`)
    .catch((e) => { cached.exp = 0; throw e; }); // the role may be newer than the token
  if (!res.ok) throw unexpected(`read ${kind} events`, res.status);
  return res.json();
}

/** Tells Keycloak that every saved event is in the audit log, so it may delete them after 30 days (SavedEventsResource.java). */
export async function eventsCopied() {
  const res = await call("events copied", "POST", `${base}/saved-events/copied`);
  if (res.status !== 204) throw unexpected("events copied", res.status);
}

/** The Keycloak user id of UMS's own service account. */
export async function serviceUserId() {
  return JSON.parse(Buffer.from((await serviceToken()).split(".")[1], "base64url")).sub;
}
