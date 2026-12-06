// Calls to Keycloak made as UMS's own service account (client ums-backend,
// realm-management manage-users): create users, find them, enable/disable,
// and set pupil PINs through the extension's endpoint.
import { config } from "./config.js";

const kc = config.keycloak;
const base = `${kc.internalUrl}/realms/${kc.realm}`;
const admin = `${kc.internalUrl}/admin/realms/${kc.realm}`;

let cached = { token: null, exp: 0 };

async function serviceToken() {
  if (cached.token && Date.now() < cached.exp - 10_000) return cached.token;
  const res = await fetch(`${base}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: kc.clientId, client_secret: kc.clientSecret }),
  });
  if (!res.ok) throw new Error(`keycloak service token: ${res.status} ${await res.text()}`);
  const body = await res.json();
  cached = { token: body.access_token, exp: Date.now() + body.expires_in * 1000 };
  return cached.token;
}

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${await serviceToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && res.status !== 404) throw new Error(`keycloak ${method} ${url}: ${res.status} ${await res.text()}`);
  return res;
}

export async function findUserByUsername(username) {
  const res = await call("GET", `${admin}/users?exact=true&username=${encodeURIComponent(username)}`);
  const list = await res.json();
  return list[0] ?? null;
}

export async function findUserByEmail(email) {
  const res = await call("GET", `${admin}/users?exact=true&email=${encodeURIComponent(email)}`);
  const list = await res.json();
  return list[0] ?? null;
}

/**
 * Creates a Keycloak user and returns its id.
 * password: { bcrypt } imports a DINO hash as-is; { value, temporary } sets a plain one.
 */
export async function createUser({ username, email, firstName, lastName, enabled = true, password, requiredActions = [] }) {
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
  const res = await call("POST", `${admin}/users`, {
    username, email: email ?? undefined, firstName, lastName, enabled,
    emailVerified: !!email, requiredActions, credentials,
  });
  if (res.status !== 201) throw new Error(`keycloak create user ${username}: ${res.status}`);
  return res.headers.get("location").split("/").pop();
}

export async function setEnabled(userId, enabled) {
  await call("PUT", `${admin}/users/${userId}`, { enabled });
}

/** Sets or replaces a pupil's PIN (custom credential, via the extension). */
export async function setPin(userId, pin) {
  const res = await call("POST", `${base}/pupil-pin/users/${userId}/pin`, { pin });
  if (res.status !== 204) throw new Error(`keycloak set pin: ${res.status}`);
}

export async function deleteUser(userId) {
  await call("DELETE", `${admin}/users/${userId}`);
}

/** Sets a password; temporary makes Keycloak ask for a new one at the next sign-in. */
export async function setPassword(userId, value, { temporary = false } = {}) {
  const res = await call("PUT", `${admin}/users/${userId}/reset-password`, { type: "password", value, temporary });
  if (res.status !== 204) throw new Error(`keycloak set password: ${res.status}`);
}

/** Ends one Keycloak sign-in session (all apps using it are signed out). */
export async function deleteSession(sessionId) {
  const res = await call("DELETE", `${admin}/sessions/${encodeURIComponent(sessionId)}`);
  if (res.status !== 204 && res.status !== 404) throw new Error(`keycloak delete session: ${res.status}`);
}

/** Changes a user's first and last name (site admin "edit user"). */
export async function setNames(userId, { firstName, lastName }) {
  const res = await call("PUT", `${admin}/users/${userId}`, { firstName, lastName });
  if (res.status !== 204) throw new Error(`keycloak set names: ${res.status}`);
}

/** Emails the user Keycloak's "choose a new password" link (uses the realm's SMTP settings). */
export async function sendPasswordEmail(userId) {
  const res = await call("PUT", `${admin}/users/${userId}/execute-actions-email?lifespan=86400`, ["UPDATE_PASSWORD"]);
  if (res.status !== 204) throw new Error(`keycloak password email: ${res.status}`);
}
