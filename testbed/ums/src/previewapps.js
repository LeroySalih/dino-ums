// The UMS preview only: lets the other previews on the same server sign in through it, with its
// made-up people (Leroy, 29-12-2026: prev-uk). The dashboard's Add repo leaves one file per app in
// /srv/preview/sign-in; deploy/preview/connect-apps.sh hands them to scripts/preview-apps.js.
// For each app: its Keycloak client, its place on UMS's approved list, and switched on at every
// made-up school. Safe to run again; a school's own later choice is kept.
import { createApp } from "./apps.js";
import { setAppScopes, approveAppScopes } from "./access.js";
import { SIGN_IN_FLOWS, saveAppFlows } from "./installation.js";

const bad = (what) => new Error(`preview app: ${what}`);
/** One app from its file. The checks keep live addresses and odd values out. */
export function readPreviewApp(text) {
  let a;
  try { a = JSON.parse(text); } catch { throw bad("a file is not valid JSON"); }
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(a.client ?? "")) throw bad("no good client id");
  if (["dino", "ums", "ums-backend", "ums-signup", "ums-export", "claude-ums-mcp"].includes(a.client)) throw bad(`${a.client} is UMS's own client`);
  if (!/^https:\/\/[a-z0-9-]+-preview(\.[a-z0-9-]+)+$/.test(a.origin ?? "")) throw bad(`${a.client}: "${a.origin}" is not a preview's address`);
  if (!/^\/[A-Za-z0-9/_-]{1,80}$/.test(a.callback ?? "")) throw bad(`${a.client}: no good callback`);
  if (!/^[A-Za-z0-9_-]{32,}$/.test(a.secret ?? "")) throw bad(`${a.client}: no good secret`);
  if (typeof a.name !== "string" || !/^[^\u0000-\u001f]{1,80}$/.test(a.name)) throw bad(`${a.client}: no good name`);
  return { client: a.client, origin: a.origin, callback: a.callback, secret: a.secret, name: a.name, schools: a.schools !== false };
}

/** The app's sign-in client, as deploy/uk/keycloak-app.sh makes it on live. */
export const keycloakClient = (a) => ({
  clientId: a.client, name: a.name, enabled: true, protocol: "openid-connect", publicClient: false,
  clientAuthenticatorType: "client-secret", secret: a.secret,
  standardFlowEnabled: true, directAccessGrantsEnabled: false, implicitFlowEnabled: false, serviceAccountsEnabled: true,
  redirectUris: [`${a.origin}${a.callback}`], webOrigins: [a.origin],
  attributes: { "pkce.code.challenge.method": "S256", "post.logout.redirect.uris": `${a.origin}/*` },
});

/** Makes or updates the clients, signed in as the preview Keycloak's own admin. */
export async function connectKeycloak(apps, { url, password, realm = "mrsalih", fetchFn = fetch, log = console.log }) {
  const signIn = await fetchFn(`${url}/realms/master/protocol/openid-connect/token`, { method: "POST",
    body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: "admin", password }) });
  if (!signIn.ok) throw bad(`the preview's Keycloak refused its admin (HTTP ${signIn.status})`);
  const token = (await signIn.json()).access_token;
  const call = async (method, path, body) => {
    const r = await fetchFn(`${url}/admin/realms/${realm}/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    if (!r.ok) throw bad(`Keycloak ${method} ${path.split("?")[0]}: HTTP ${r.status}`);
    return r;
  };
  for (const a of apps) {
    const [have] = await (await call("GET", `clients?clientId=${a.client}`)).json();
    if (have) await call("PUT", `clients/${have.id}`, { ...keycloakClient(a), id: have.id });
    else await call("POST", "clients", keycloakClient(a));
    log(`OK  ${a.client} signs in at ${a.origin}`);
  }
}

/** Previews whose functions start on, so that guests and school sign-in can be tried there (rule 38 has them all off). */
const FUNCTIONS_ON = ["maths-ranger", "reading-ranger"];

/**
 * Switches an app's functions on for Guest and School in the preview's database, each only where the app lists
 * the function for it (no list of flows = every flow, docs/integration/08-functions.md): the ones it has
 * sent already, and, by a trigger that only this makes, each one it sends later. So it works whether the app or
 * the preview's reset comes first. Done once per database: a choice made later at Site admin > Functions is
 * kept. Live has no such trigger, and nothing there runs this.
 */
export async function previewFunctionsOn(db, code) {
  if (process.env.NODE_ENV === "production") throw bad("functions are switched on by hand on live");
  if (!FUNCTIONS_ON.includes(code)) return;
  const id = code.replaceAll("-", "_"), name = `preview_guest_school_on_${id}`, schoolOnly = `preview_functions_on_${id}`;
  const has = async (t) => (await db.query(`select 1 from pg_trigger where tgname = $1 and tgrelid = 'app_function'::regclass`, [t])).rowCount > 0;
  if (await has(name)) return;
  const wanted = (flows) => `array(select f from unnest(array['guest','school']) f where f = any(${flows}))`;
  await db.query(`create or replace function preview_function_on() returns trigger language plpgsql as $$
    begin
      new.on_flows := ${wanted("new.flows")};
      return new;
    end $$`);
  // A preview from Dec 30 2026 had School only: what is still as that left it gets Guest too.
  const before = (await has(schoolOnly)) ? `array(select f from unnest(array['school']) f where f = any(flows))` : `'{}'::text[]`;
  await db.query(`drop trigger if exists ${schoolOnly} on app_function`);
  await db.query(`create trigger ${name} before insert on app_function for each row when (new.app_code = '${code}') execute function preview_function_on()`);
  await db.query(`update app_function set on_flows = ${wanted("flows")} where app_code = $1 and on_flows = ${before}`, [code]);
}

/** UMS's side: approved, and on at every made-up school that is checked. */
export async function connectUms(db, apps) {
  const scopes = ["basic", "sign_in"].map((field_group) => ({ field_group, actions: ["read"] }));
  const actor = { via: "preview-apps" };
  const schools = (await db.query(`select id from school where not is_personal and verification = 'verified'`)).rows;
  for (const a of apps) {
    const have = (await db.query(`select code from app where keycloak_client_id = $1 or code = $1`, [a.client])).rows[0];
    const code = have?.code ?? (await createApp(db, { code: a.client, name: a.name, keycloak_client_id: a.client, return_url: `${a.origin}/`,
      approved: true, purpose: `${a.name}, on the preview.`, data_used: "Made-up people only." })).code;
    // An app the migrations made has its live address: the preview's own replaces it here.
    await db.query(`update app set approved = true, keycloak_client_id = $2, return_urls = $3 where code = $1`, [code, a.client, [`${a.origin}/`]]);
    if (!a.schools) continue;
    await previewFunctionsOn(db, code);
    // Every sign-in flow, to try them; only the first time, so a choice made at Site admin > Sign In Flows is kept.
    if (!(await db.query(`select 1 from school_app where app_code = $1`, [code])).rowCount)
      await saveAppFlows(db, { [code]: Object.fromEntries(SIGN_IN_FLOWS.map((f) => [f.api, true])) });
    if (!(await db.query(`select 1 from app_scope where app_code = $1`, [code])).rowCount) await setAppScopes(db, { appCode: code, scopes, actor });
    const asked = (await db.query(`select group_key as field_group, actions from app_scope where app_code = $1`, [code])).rows;
    for (const s of schools) {
      const added = await db.query(`insert into school_app (school_id, app_code) values ($1, $2) on conflict do nothing`, [s.id, code]);
      if (!added.rowCount && (await db.query(`select 1 from school_app_scope where school_id = $1 and app_code = $2`, [s.id, code])).rowCount) continue;
      const groups = (await db.query(`select key from field_group where school_id = $1`, [s.id])).rows.map((r) => r.key);
      await approveAppScopes(db, { schoolId: s.id, appCode: code, scopes: asked.filter((x) => groups.includes(x.field_group)), actor });
    }
  }
}
