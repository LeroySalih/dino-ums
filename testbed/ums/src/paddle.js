// Paddle Billing: webhook signatures and the one API call UMS makes
// (creating a checkout transaction). Docs:
//   https://developer.paddle.com/webhooks/about/signature-verification
//   https://developer.paddle.com/api-reference/transactions/create-transaction
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";

const API = { sandbox: "https://sandbox-api.paddle.com", production: "https://api.paddle.com" };

export const paddleConfigured = () => Boolean(config.paddle.apiKey && config.paddle.webhookSecret);

/**
 * Checks a Paddle-Signature header ("ts=...;h1=...[;h1=...]") against the raw
 * body. More than one h1 appears while a secret is being rotated: any match
 * is enough. Returns null when good, or the reason it is not.
 */
export function checkSignature(header, rawBody, secret, { now = Date.now(), toleranceSeconds = config.paddle.toleranceSeconds } = {}) {
  if (!header) return "no Paddle-Signature header";
  let ts = null;
  const h1 = [];
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "ts") ts = v;
    else if (k === "h1") h1.push(v);
  }
  if (!ts || !/^\d+$/.test(ts) || !h1.length) return "malformed Paddle-Signature header";
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSeconds) return "signature timestamp outside tolerance";
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? "", "utf8");
  const expected = createHmac("sha256", secret).update(`${ts}:`).update(body).digest();
  for (const sig of h1) {
    if (!/^[0-9a-f]{64}$/i.test(sig)) continue;
    if (timingSafeEqual(expected, Buffer.from(sig, "hex"))) return null;
  }
  return "signature does not match";
}

/** Calls the Paddle API. Throws with Paddle's error detail on failure. */
export async function paddleApi(method, path, body) {
  const base = API[config.paddle.env];
  if (!base) throw new Error(`PADDLE_ENV must be sandbox or production, not ${config.paddle.env}`);
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${config.paddle.apiKey}`, "Content-Type": "application/json", "Paddle-Version": "1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(`Paddle ${method} ${path}: ${res.status} ${json?.error?.code ?? ""} ${json?.error?.detail ?? ""}`.trim());
    e.paddleStatus = res.status;
    throw e;
  }
  return json.data;
}
