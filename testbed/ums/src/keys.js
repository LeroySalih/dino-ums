// The RS256 key UMS signs context tokens with. Made on first start and kept
// in a file so restarting UMS does not invalidate tokens in flight.
// (Production: a managed key with rotation; this is a testbed.)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { exportJWK, generateKeyPair, importJWK, calculateJwkThumbprint } from "jose";
import { config } from "./config.js";

let loaded;

export async function signingKey() {
  if (loaded) return loaded;
  let jwk;
  try {
    jwk = JSON.parse(await readFile(config.keyFile, "utf8"));
  } catch {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    jwk = await exportJWK(privateKey);
    jwk.kid = await calculateJwkThumbprint(jwk);
    jwk.alg = "RS256";
    await mkdir(dirname(config.keyFile), { recursive: true });
    await writeFile(config.keyFile, JSON.stringify(jwk), { mode: 0o600 });
  }
  const { d, p, q, dp, dq, qi, ...pub } = jwk;
  loaded = {
    kid: jwk.kid,
    privateKey: await importJWK(jwk, "RS256"),
    publicKey: await importJWK(pub, "RS256"),
    publicJwk: { ...pub, use: "sig" },
  };
  return loaded;
}
