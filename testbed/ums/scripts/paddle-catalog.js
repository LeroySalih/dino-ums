// Creates (or brings up to date) the UMS product catalog in Paddle Billing,
// then prints every product and price id. Safe to run again: it finds what it
// made before by custom_data.ums_catalog and updates it in place. Products
// and prices it made before that are no longer in CATALOG (Starter, Pro,
// Advanced) are archived, never deleted.
//
//   PADDLE_ENV=sandbox PADDLE_API_KEY=... node scripts/paddle-catalog.js
//   docker compose exec ums node scripts/paddle-catalog.js            (on the server)
//   ... --dry-run      show what would change, change nothing
//   ... --production   required when PADDLE_ENV=production
//   ... --map          also link each price to the UMS plan of the same key
//                      in UMS's plan_price table (and unlink archived ones).
//                      Needs UMS_DATABASE_URL, so run it in the ums container.
//
// The Materials Shop plans (https://materials.mr-salih.org/pricing, Leroy
// Dec 4, 2026): annual only, prices in GBP with tax ADDED ON TOP (tax_mode external, Leroy 08:40),
// no trial on prices (the 7-day trial runs in UMS).
// Amounts are in the lowest denomination, as strings: "2000" = 20.00.
// No dependencies beyond Node 18+, so it also runs outside the container.

const CATALOG = [
  { key: "materials-shop-teacher-paid", name: "The Materials Shop: Teacher",
    description: "Up to 5 classes of 30, pupil history with spreadsheet download, homework with due dates. Billed yearly.",
    prices: { year: { currency: "GBP", amount: "2000", overrides: {} } } },
  { key: "materials-shop-school", name: "The Materials Shop: School Licence",
    description: "20 classes across the school, every teacher covered, shared results, results by material, one school code. Billed yearly.",
    prices: { year: { currency: "GBP", amount: "10000", overrides: {} } } },
];
// overrides: { "<country code>": { currency, amount } } for local prices.
const TAX_CATEGORY = "standard";
const TAX_MODE = "external";
const INTERVAL_NAME = { month: "Monthly", year: "Annual" };

const API = { sandbox: "https://sandbox-api.paddle.com", production: "https://api.paddle.com" };
const env = process.env.PADDLE_ENV || "sandbox";
const base = process.env.PADDLE_API_BASE || API[env];
const key = process.env.PADDLE_API_KEY;
const dryRun = process.argv.includes("--dry-run");
const mapPlans = process.argv.includes("--map");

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
  const p = plan.prices[interval];
  return {
    description: `${plan.name} ${INTERVAL_NAME[interval].toLowerCase()}`,
    name: INTERVAL_NAME[interval],
    unit_price: money(p.amount, p.currency),
    unit_price_overrides: Object.entries(p.overrides).map(([cc, o]) => ({ country_codes: [cc], unit_price: money(o.amount, o.currency) })),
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

const amountText = (p) => [`${p.currency} ${(Number(p.amount) / 100).toFixed(2)}`,
  ...Object.entries(p.overrides).map(([cc, o]) => `${cc} ${o.currency} ${(Number(o.amount) / 100).toFixed(2)}`)].join(", ");

const rows = [];
const products = await listAll("/products?status=active");
const keep = new Set();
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
  keep.add(product.id);
  rows.push({ kind: "product", plan: plan.name, key: plan.key, interval: "", id: product.id, action });

  const prices = product.id === "(new)" ? [] : await listAll(`/prices?product_id=${product.id}&status=active`);
  const wanted = new Set();
  for (const interval of Object.keys(plan.prices)) {
    const want = priceBody(plan, interval);
    wanted.add(want.custom_data.ums_catalog);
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
    rows.push({ kind: "price", plan: plan.name, key: plan.key, interval: INTERVAL_NAME[interval], id: price?.id ?? "(new)", action, amounts: amountText(plan.prices[interval]) });
  }
  // A price this script made for an interval the plan no longer has (e.g. monthly).
  for (const p of prices) {
    if (!p.custom_data?.ums_catalog || wanted.has(p.custom_data.ums_catalog)) continue;
    if (!dryRun) await call("PATCH", `/prices/${p.id}`, { status: "archived" });
    rows.push({ kind: "retired", plan: plan.name, key: null, interval: p.name ?? "", id: p.id, action: dryRun ? "would archive" : "archived" });
  }
}

// Products this script made for plans no longer in CATALOG: archive them and their prices.
for (const product of products) {
  if (!product.custom_data?.ums_catalog || keep.has(product.id)) continue;
  for (const p of await listAll(`/prices?product_id=${product.id}&status=active`)) {
    if (!dryRun) await call("PATCH", `/prices/${p.id}`, { status: "archived" });
    rows.push({ kind: "retired", plan: product.name, key: null, interval: p.name ?? "", id: p.id, action: dryRun ? "would archive" : "archived" });
  }
  if (!dryRun) await call("PATCH", `/products/${product.id}`, { status: "archived" });
  rows.push({ kind: "retired", plan: product.name, key: null, interval: "product", id: product.id, action: dryRun ? "would archive" : "archived" });
}

if (mapPlans) {
  if (!process.env.UMS_DATABASE_URL) die("--map needs UMS_DATABASE_URL (run it in the ums container)");
  const { default: pg } = await import("pg");
  const db = new pg.Client({ connectionString: process.env.UMS_DATABASE_URL });
  await db.connect();
  const plans = new Set((await db.query(`select code from plan where tier = 'paid' and active`)).rows.map((r) => r.code));
  for (const r of rows) {
    if (r.kind === "retired") {
      if (!dryRun) await db.query(`update plan_price set active = false where paddle_price_id = $1`, [r.id]);
      continue;
    }
    if (r.kind !== "price") continue;
    if (!plans.has(r.key)) { r.action += `, no UMS plan '${r.key}'`; continue; }
    if (r.id === "(new)") { r.action += `, would map to ${r.key}`; continue; }
    if (!dryRun) {
      await db.query(
        `insert into plan_price (paddle_price_id, plan_code, label, active) values ($1,$2,$3,true)
         on conflict (paddle_price_id) do update set plan_code = excluded.plan_code, label = excluded.label, active = true`,
        [r.id, r.key, r.interval]);
    }
    r.action += `, ${dryRun ? "would map" : "mapped"} to ${r.key}`;
  }
  await db.end();
}

console.log(`Paddle ${env}${dryRun ? " (dry run: nothing changed)" : ""}. Tax added on top; no trial on prices.\n`);
const w = Math.max(...rows.map((r) => r.plan.length));
for (const r of rows) {
  console.log(r.kind === "price"
    ? `${r.plan.padEnd(w)} ${r.interval.padEnd(8)} ${r.id.padEnd(32)} ${r.action}  ${r.amounts}`
    : `${r.plan.padEnd(w)} ${(r.kind === "product" ? "product" : r.interval).padEnd(8)} ${r.id.padEnd(32)} ${r.action}`);
}
