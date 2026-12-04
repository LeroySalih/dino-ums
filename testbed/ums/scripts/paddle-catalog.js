// Creates (or brings up to date) the UMS product catalog in Paddle Billing,
// then prints every product and price id. Safe to run again: it finds what it
// made before by custom_data.ums_catalog and updates it in place.
//
//   PADDLE_ENV=sandbox PADDLE_API_KEY=... node scripts/paddle-catalog.js
//   docker compose exec ums node scripts/paddle-catalog.js            (on the server)
//   ... --dry-run      show what would change, change nothing
//   ... --production   required when PADDLE_ENV=production
//
// Prices: no trial (the 7-day trial runs in UMS, Leroy Dec 4, 2026), tax added
// on top (tax_mode external), country overrides for GB, IE and AU.
// Amounts are in the lowest denomination, as strings: "1000" = 10.00.
// No dependencies beyond Node 18+, so it also runs outside the container.

const CATALOG = [
  { key: "starter", name: "Starter", description: "UMS Starter plan",
    month: { USD: "1000", GBP: "800", EUR: "900", AUD: "1500" },
    year: { USD: "10000", GBP: "8000", EUR: "9000", AUD: "15000" } },
  { key: "pro", name: "Pro", description: "UMS Pro plan",
    month: { USD: "4000", GBP: "3200", EUR: "3600", AUD: "5900" },
    year: { USD: "40000", GBP: "32000", EUR: "36000", AUD: "59000" } },
  { key: "advanced", name: "Advanced", description: "UMS Advanced plan",
    month: { USD: "12000", GBP: "9500", EUR: "10900", AUD: "17900" },
    year: { USD: "120000", GBP: "95000", EUR: "109000", AUD: "179000" } },
];
const COUNTRY = { GBP: "GB", EUR: "IE", AUD: "AU" };
const TAX_CATEGORY = "standard";
const TAX_MODE = "external";

const API = { sandbox: "https://sandbox-api.paddle.com", production: "https://api.paddle.com" };
const env = process.env.PADDLE_ENV || "sandbox";
const base = process.env.PADDLE_API_BASE || API[env];
const key = process.env.PADDLE_API_KEY;
const dryRun = process.argv.includes("--dry-run");

if (!base) die(`PADDLE_ENV must be sandbox or production, not ${env}`);
if (!key) die("PADDLE_API_KEY is not set (put it in deploy/.env, never in chat or git)");
if (env === "production" && !process.argv.includes("--production")) die("PADDLE_ENV=production: add --production if you mean the live account");

function die(msg) {
  console.error(`paddle-catalog: ${msg}`);
  process.exit(1);
}

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Paddle-Version": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) die(`${method} ${path}: ${res.status} ${json?.error?.code ?? ""} ${json?.error?.detail ?? ""}`);
  return json;
}

async function listAll(path) {
  const out = [];
  let url = `${path}${path.includes("?") ? "&" : "?"}per_page=200`;
  for (;;) {
    const r = await call("GET", url);
    out.push(...r.data);
    const next = r.meta?.pagination?.has_more ? r.meta.pagination.next : null;
    if (!next) return out;
    url = next.replace(base, "");
  }
}

const money = (amount, currency_code) => ({ amount, currency_code });
const sameMoney = (a, b) => a?.amount === b?.amount && a?.currency_code === b?.currency_code;

function priceBody(plan, interval) {
  const amounts = plan[interval];
  return {
    description: `${plan.name} ${interval === "month" ? "monthly" : "annual"}`,
    name: interval === "month" ? "Monthly" : "Annual",
    unit_price: money(amounts.USD, "USD"),
    unit_price_overrides: Object.entries(COUNTRY).map(([cur, cc]) => ({ country_codes: [cc], unit_price: money(amounts[cur], cur) })),
    tax_mode: TAX_MODE,
    custom_data: { ums_catalog: `${plan.key}:${interval}`, ums_plan: plan.key, ums_interval: interval },
  };
}

function priceDiffers(p, want) {
  if (p.description !== want.description || p.name !== want.name || p.tax_mode !== want.tax_mode) return true;
  if (!sameMoney(p.unit_price, want.unit_price)) return true;
  if (p.trial_period) return true;
  const have = p.unit_price_overrides ?? [];
  if (have.length !== want.unit_price_overrides.length) return true;
  return want.unit_price_overrides.some((w) =>
    !have.some((h) => h.country_codes?.length === 1 && h.country_codes[0] === w.country_codes[0] && sameMoney(h.unit_price, w.unit_price)));
}

const rows = [];
const products = await listAll("/products?status=active");
for (const plan of CATALOG) {
  const wantProduct = { name: plan.name, description: plan.description, tax_category: TAX_CATEGORY, custom_data: { ums_catalog: plan.key } };
  let product = products.find((p) => p.custom_data?.ums_catalog === plan.key);
  let action;
  if (!product) {
    action = "create";
    product = dryRun ? { id: "(new)" } : (await call("POST", "/products", wantProduct)).data;
  } else if (product.name !== plan.name || product.description !== plan.description || product.tax_category !== TAX_CATEGORY) {
    action = "update";
    if (!dryRun) product = (await call("PATCH", `/products/${product.id}`, wantProduct)).data;
  } else action = "ok";
  rows.push({ kind: "product", plan: plan.name, interval: "", id: product.id, action });

  const prices = product.id === "(new)" ? [] : await listAll(`/prices?product_id=${product.id}&status=active`);
  for (const interval of ["month", "year"]) {
    const want = priceBody(plan, interval);
    let price = prices.find((p) => p.custom_data?.ums_catalog === want.custom_data.ums_catalog);
    if (!price) {
      action = "create";
      if (!dryRun) price = (await call("POST", "/prices", { ...want, product_id: product.id, billing_cycle: { interval, frequency: 1 } })).data;
    } else if (price.billing_cycle?.interval !== interval || price.billing_cycle?.frequency !== 1) {
      die(`price ${price.id} is tagged ${want.custom_data.ums_catalog} but bills every ${price.billing_cycle?.frequency} ${price.billing_cycle?.interval}; archive it in Paddle and run again`);
    } else if (priceDiffers(price, want)) {
      action = "update";
      if (!dryRun) price = (await call("PATCH", `/prices/${price.id}`, { ...want, trial_period: null })).data;
    } else action = "ok";
    rows.push({ kind: "price", plan: plan.name, interval: interval === "month" ? "monthly" : "annual", id: price?.id ?? "(new)", action,
      amounts: Object.entries(plan[interval]).map(([c, a]) => `${c} ${(Number(a) / 100).toFixed(2)}`).join(", ") });
  }
}

console.log(`Paddle ${env}${dryRun ? " (dry run: nothing changed)" : ""}. Tax added on top; no trial on prices.\n`);
for (const r of rows) {
  console.log(r.kind === "product"
    ? `${r.plan.padEnd(9)} product  ${r.id.padEnd(32)} ${r.action}`
    : `${r.plan.padEnd(9)} ${r.interval.padEnd(8)} ${r.id.padEnd(32)} ${r.action}  ${r.amounts}`);
}
console.log("\nCountry prices: GBP for GB, EUR for IE, AUD for AU; USD everywhere else.");
