# Production checks (run from your Mac)

Two read-only scripts for the live service. They only send GET requests (and a few
unauthenticated POSTs that must be refused) plus TCP connects. No logins, no writes,
so they are safe to run against production at any time.

Both use only what macOS ships with: bash 3.2, curl, LibreSSL `openssl`, `nc`, `dig`,
`xargs`, `sort`, `awk`. Nothing to install.

## Fetch and run

```sh
cd ~/path/to/dino-ums && git pull
bash deploy/checks/security-check.sh
bash deploy/checks/performance-check.sh
```

## security-check.sh

Certificates (trusted, more than 14 days left), TLS 1.0/1.1 refused, HTTP redirects to
HTTPS, only ports 80, 443 and the SSH port open, Keycloak admin console, admin API,
master realm and management endpoints not public, UMS API and `/mcp` refuse requests
without a token or with a forged one, OIDC discovery issuer and https endpoints,
security headers (HSTS, nosniff, Referrer-Policy, no Server header, login page not
frameable), and a CAA record.

Exit code is 0 only when nothing FAILs. WARN lines are worth a look but not errors.
If you run it from an IP in `KC_ADMIN_ALLOW_IPS`, the admin console checks will WARN,
which is expected.

Settings (environment variables): `AUTH`, `UMS`, `REALM`, `SSH_PORT` (223),
`CERT_MIN_DAYS` (14).

## performance-check.sh

1. One request per endpoint, split into DNS, connect, TLS and server time.
2. `N` requests per endpoint (default 300), `C` at a time (default 4), each on a new
   connection: mean, p50, p95, p99, max and errors.
3. 100 requests per endpoint on one reused connection, counting only server wait time,
   which is closer to the app's own speed.

Endpoints: UMS `/health` (runs a DB query), UMS JWKS, Keycloak OIDC discovery and
Keycloak signing keys. Keep `C` low: it is one small server, and this is a check,
not a stress test.

```sh
N=500 C=8 bash deploy/checks/performance-check.sh
```
