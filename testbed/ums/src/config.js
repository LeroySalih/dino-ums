// All settings come from the environment; defaults suit `docker compose up`
// and also a local run (see testbed/README.md).
const env = (k, d) => process.env[k] ?? d;

export const config = {
  port: Number(env("PORT", 4000)),
  publicUrl: env("UMS_PUBLIC_URL", "http://localhost:4000"),
  databaseUrl: env("UMS_DATABASE_URL", "postgres://postgres:postgres@localhost:5432/ums"),
  keyFile: env("UMS_KEY_FILE", new URL("../data/context-signing-key.json", import.meta.url).pathname),
  contextTokenSeconds: Number(env("UMS_CONTEXT_TOKEN_SECONDS", 900)),
  // Above this many classes, a teacher's cap says "classes": "*" (ask the API).
  capClassLimit: Number(env("UMS_CAP_CLASS_LIMIT", 50)),
  keycloak: {
    // The browser-facing URL (the token issuer) and the one UMS uses to reach
    // Keycloak. They differ inside docker compose.
    publicUrl: env("KC_PUBLIC_URL", "http://localhost:8080"),
    internalUrl: env("KC_INTERNAL_URL", env("KC_PUBLIC_URL", "http://localhost:8080")),
    realm: env("KC_REALM", "mrsalih"),
    clientId: env("KC_UMS_CLIENT_ID", "ums-backend"),
    clientSecret: env("KC_UMS_CLIENT_SECRET", "ums-backend-dev-secret"),
  },
  // Platform admin API (/v1/admin, src/admin.js), used by the UMS admin MCP
  // server. Tokens must come from one of these Keycloak clients and carry this
  // audience (the MCP server's URL; the realm's audience mapper puts it there).
  admin: {
    clients: env("UMS_ADMIN_CLIENTS", "claude-ums-mcp").split(",").map((s) => s.trim()).filter(Boolean),
    audience: env("UMS_ADMIN_AUDIENCE", "http://localhost:4100/mcp"),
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
  // Keycloak client id -> UMS app code, for clients allowed to get context tokens.
  // UMS_APPS="clientId=appCode,clientId=appCode", e.g. "dino=dino".
  apps: Object.fromEntries(
    env("UMS_APPS", "dino-lite=dino").split(",").map((p) => p.trim()).filter(Boolean).map((p) => p.split("=").map((s) => s.trim())),
  ),
};
