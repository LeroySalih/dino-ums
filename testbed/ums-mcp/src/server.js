// UMS admin MCP server: a remote MCP server (streamable HTTP) that Claude adds
// as a custom connector, so a platform admin can run UMS from a chat.
//
// - Sign-in is OAuth against Keycloak (client claude-ums-mcp). This server
//   publishes protected resource metadata (RFC 9728) that points Claude at
//   Keycloak, and answers 401 with a pointer to it until a token is sent.
// - It holds no data and no database login. Every tool forwards the caller's
//   own token to the UMS admin API (/v1/admin), which checks that the caller
//   is a platform admin, audits the call, and returns already redacted data:
//   ids, codes, counts, statuses, and people as first name + family initial.
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools } from "./tools.js";

const env = (k, d) => process.env[k] ?? d;
const config = {
  port: Number(env("PORT", 4100)),
  // The URL Claude is given, exactly. Tokens must carry it as their audience.
  mcpUrl: env("MCP_PUBLIC_URL", "http://localhost:4100/mcp"),
  kcPublicUrl: env("KC_PUBLIC_URL", "http://localhost:8080"),
  kcInternalUrl: env("KC_INTERNAL_URL", env("KC_PUBLIC_URL", "http://localhost:8080")),
  realm: env("KC_REALM", "mrsalih"),
  clients: env("MCP_CLIENTS", "claude-ums-mcp").split(",").map((s) => s.trim()).filter(Boolean),
  umsUrl: env("UMS_INTERNAL_URL", "http://localhost:4000"),
};
const issuer = `${config.kcPublicUrl}/realms/${config.realm}`;
const jwks = createRemoteJWKSet(new URL(`${config.kcInternalUrl}/realms/${config.realm}/protocol/openid-connect/certs`));
const mcpPath = new URL(config.mcpUrl).pathname;
const metadataPath = `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`;
const metadataUrl = new URL(metadataPath, config.mcpUrl).href;

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));

// RFC 9728. Served at the path-specific and the root location, since clients try both.
const metadata = (_req, res) => res.json({
  resource: config.mcpUrl,
  authorization_servers: [issuer],
  scopes_supported: ["openid"],
  bearer_methods_supported: ["header"],
  resource_name: "UMS admin",
});
app.get(metadataPath, metadata);
app.get("/.well-known/oauth-protected-resource", metadata);

function unauthorized(res, error, description) {
  res.set("WWW-Authenticate",
    `Bearer resource_metadata="${metadataUrl}", scope="openid"${error ? `, error="${error}", error_description="${description.replace(/"/g, "'")}"` : ""}`);
  res.status(401).json({ error: error ?? "unauthorized", error_description: description });
}

/** Checks the Keycloak token before any MCP traffic. UMS checks it again, plus the admin flag. */
async function requireToken(req, res, next) {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Bearer ")) return unauthorized(res, null, "Sign in required");
  try {
    const { payload } = await jwtVerify(h.slice(7), jwks, { issuer, audience: config.mcpUrl });
    if (!config.clients.includes(payload.azp)) return unauthorized(res, "invalid_token", `client ${payload.azp} is not allowed`);
    req.token = h.slice(7);
    next();
  } catch (e) {
    unauthorized(res, "invalid_token", e.code === "ERR_JWT_EXPIRED" ? "Token expired" : "Token not valid for this server");
  }
}

/** Calls the UMS admin API as the signed-in admin. Throws with UMS's message on error. */
function umsClient(token) {
  return async (method, path, { query, body } = {}) => {
    const url = new URL(`/v1/admin${path}`, config.umsUrl);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`UMS ${res.status} ${json.error ?? ""}: ${json.message ?? res.statusText}`), { status: res.status });
    return json;
  };
}

const INSTRUCTIONS = `Admin tools for UMS, the identity, roster and subscription service behind DINO.
UMS data lives in Saudi Arabia. Results show people only as an id plus first name and family initial ("Sara A."); there is no way to get full names, emails, usernames or PINs here, so do not try. Refer to people by person_id.
Tenancy: group -> school -> class. A standalone school is a group of one. Use list_* tools to find ids before changing anything, and confirm the target with the user before any write.
School verification is manual: check the website and that the school uses an email address on its own domain, then call set_school_verification.`;

// Stateless: a new server and transport per request, so any replica can answer.
app.post(mcpPath, requireToken, async (req, res) => {
  const server = new McpServer({ name: "ums-admin", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerTools(server, umsClient(req.token));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("[mcp] error:", e.name, e.code ?? "");   // never its message: it can quote what was sent
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
app.all(mcpPath, requireToken, (_req, res) => {
  res.set("Allow", "POST").status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
});

// Express prints an error nobody handled, and a broken request's holds a piece of the request.
app.use((e, _req, res, next) => {
  const status = e.status ?? 500;
  if (status >= 500) console.error("[mcp] error:", e.name, e.code ?? "");
  if (res.headersSent) return next();
  res.status(status).json({ jsonrpc: "2.0", error: { code: status < 500 ? -32700 : -32603, message: status < 500 ? "The request could not be read" : "Internal error" }, id: null });
});

app.listen(config.port, () => console.log(`UMS admin MCP on ${config.port}, public ${config.mcpUrl}, issuer ${issuer}`));
