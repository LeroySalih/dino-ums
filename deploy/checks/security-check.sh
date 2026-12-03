#!/usr/bin/env bash
# Read-only security checks for the live UMS + Keycloak, run from your Mac.
#   bash deploy/checks/security-check.sh
# Uses only tools macOS ships with (bash 3.2, curl, LibreSSL openssl, nc).
# It sends GET requests and TCP connects only: no logins, no writes.
set -u
AUTH=${AUTH:-auth.mr-salih.org}
UMS=${UMS:-ums.mr-salih.org}
REALM=${REALM:-mrsalih}
SSH_PORT=${SSH_PORT:-223}
CERT_MIN_DAYS=${CERT_MIN_DAYS:-14}

FAILS=0; WARNS=0
pass(){ printf '  PASS  %s\n' "$*"; }
fail(){ printf '  FAIL  %s\n' "$*"; FAILS=$((FAILS+1)); }
warn(){ printf '  WARN  %s\n' "$*"; WARNS=$((WARNS+1)); }
code(){ curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$@"; }
headers(){ curl -s -D - -o /dev/null --max-time 10 "$1" | tr -d '\r'; }
tls_ok(){ echo | openssl s_client -connect "$1:443" -servername "$1" "$2" >/dev/null 2>&1; }

echo "== 1. Certificates and TLS"
for h in $AUTH $UMS; do
  cert=$(echo | openssl s_client -connect "$h:443" -servername "$h" 2>/dev/null)
  if [ -z "$(echo "$cert" | openssl x509 -noout -subject 2>/dev/null)" ]; then fail "$h: no certificate"; continue; fi
  echo "$cert" | openssl x509 -noout -enddate -issuer 2>/dev/null | sed "s/^/        $h /"
  if echo "$cert" | openssl x509 -noout -checkend $((CERT_MIN_DAYS*86400)) >/dev/null 2>&1; then
    pass "$h certificate valid for more than $CERT_MIN_DAYS days"
  else fail "$h certificate expires within $CERT_MIN_DAYS days"; fi
  if curl -s -o /dev/null --max-time 10 "https://$h/"; then pass "$h certificate trusted by this Mac"
  else fail "$h certificate not trusted (curl verification failed)"; fi
  tls_ok "$h" -tls1   && fail "$h accepts TLS 1.0" || pass "$h refuses TLS 1.0"
  tls_ok "$h" -tls1_1 && fail "$h accepts TLS 1.1" || pass "$h refuses TLS 1.1"
  tls_ok "$h" -tls1_2 && pass "$h accepts TLS 1.2" || warn "$h does not accept TLS 1.2"
done

echo "== 2. HTTP redirects to HTTPS"
for h in $AUTH $UMS; do
  r=$(curl -s -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' "http://$h/")
  case $r in 30[178]\ https://*) pass "http://$h -> $r";; *) fail "http://$h -> $r";; esac
done

echo "== 3. Only the expected ports are open"
for h in $AUTH; do
  for p in 80 443 $SSH_PORT; do
    nc -z -w 5 "$h" "$p" >/dev/null 2>&1 && pass "$h:$p open (expected)" || fail "$h:$p closed (expected open)"
  done
  for p in 22 5432 8080 8443 9000 4000 4100 3000 2375 2376; do
    nc -z -w 3 "$h" "$p" >/dev/null 2>&1 && fail "$h:$p is open (should be closed)" || pass "$h:$p closed"
  done
done

echo "== 4. Locked-down paths (from this Mac's IP)"
c=$(code "https://$AUTH/admin/");                        [ "$c" = 404 ] && pass "Keycloak admin console -> 404" || warn "Keycloak admin console -> $c (fine only if this Mac's IP is in KC_ADMIN_ALLOW_IPS)"
c=$(code "https://$AUTH/realms/master");                 [ "$c" = 404 ] && pass "Keycloak master realm -> 404" || warn "Keycloak master realm -> $c (fine only if this Mac's IP is in KC_ADMIN_ALLOW_IPS)"
c=$(code "https://$AUTH/admin/realms/$REALM/users");     [ "$c" = 404 ] || [ "$c" = 401 ] && pass "Keycloak admin API -> $c" || fail "Keycloak admin API -> $c"
for p in /health /health/ready /metrics; do
  c=$(code "https://$AUTH$p"); [ "$c" = 404 ] && pass "Keycloak $p not public -> 404" || warn "Keycloak $p -> $c (management endpoints should not be public)"
done

echo "== 5. Endpoints refuse requests without a token"
for p in /v1/me /v1/me/groups /v1/me/person /v1/admin/overview; do
  c=$(code "https://$UMS$p"); case $c in 401|403|404) pass "UMS $p -> $c";; *) fail "UMS $p -> $c (expected 401)";; esac
done
c=$(code -X POST -H 'content-type: application/json' -d '{}' "https://$UMS/mcp")
case $c in 401|403) pass "MCP /mcp without token -> $c";; *) fail "MCP /mcp without token -> $c (expected 401)";; esac
c=$(code -X POST -H 'content-type: application/json' -d '{}' "https://$UMS/v1/context")
case $c in 401|403) pass "UMS /v1/context without token -> $c";; *) fail "UMS /v1/context without token -> $c";; esac
c=$(code -H 'Authorization: Bearer not-a-real-token' "https://$UMS/v1/me")
[ "$c" = 401 ] && pass "UMS rejects a forged token -> 401" || fail "UMS forged token -> $c"

echo "== 6. OIDC configuration"
oidc=$(curl -s --max-time 10 "https://$AUTH/realms/$REALM/.well-known/openid-configuration")
echo "$oidc" | grep -q "\"issuer\":\"https://$AUTH/realms/$REALM\"" && pass "issuer is https://$AUTH/realms/$REALM" || fail "issuer mismatch or discovery unavailable"
eps=$(echo "$oidc" | grep -o '"[a-z_]*_endpoint":"[^"]*"')
if [ -z "$eps" ]; then fail "no endpoints advertised"
elif echo "$eps" | grep -v '"https://' >/dev/null; then fail "an endpoint is not https"
else pass "all advertised endpoints are https"; fi
echo "$oidc" | grep -q '"S256"' && pass "PKCE S256 supported" || warn "PKCE S256 not advertised"

echo "== 7. Security headers"
for u in "https://$UMS/health" "https://$AUTH/realms/$REALM/.well-known/openid-configuration" "https://$AUTH/realms/$REALM/protocol/openid-connect/auth"; do
  h=$(headers "$u"); echo "  -- $u"
  hsts=$(echo "$h" | grep -i '^strict-transport-security:' | grep -o 'max-age=[0-9]*' | cut -d= -f2)
  [ -n "$hsts" ] && [ "$hsts" -ge 15552000 ] && pass "HSTS max-age=$hsts" || fail "HSTS missing or under 180 days (${hsts:-none})"
  echo "$h" | grep -qi '^x-content-type-options: *nosniff' && pass "X-Content-Type-Options nosniff" || fail "X-Content-Type-Options missing"
  echo "$h" | grep -qi '^referrer-policy:' && pass "Referrer-Policy set" || warn "Referrer-Policy missing"
  s=$(echo "$h" | grep -iE '^(server|x-powered-by):'); [ -z "$s" ] && pass "no Server / X-Powered-By header" || warn "exposes: $(echo $s)"
  aco=$(echo "$h" | grep -i '^access-control-allow-origin:'); echo "$aco" | grep -q '\*' && warn "CORS allows any origin" || true
done
h=$(headers "https://$AUTH/realms/$REALM/protocol/openid-connect/auth")
echo "$h" | grep -qiE '^(x-frame-options:|content-security-policy:.*frame-ancestors)' && pass "Keycloak login page blocks framing" || fail "Keycloak login page can be framed (clickjacking)"

echo "== 8. DNS"
for h in $AUTH $UMS; do
  ip=$(dig +short "$h" A 2>/dev/null | tail -1); echo "        $h -> ${ip:-?}"
done
caa=$(dig +short mr-salih.org CAA 2>/dev/null)
[ -n "$caa" ] && pass "CAA record set: $(echo $caa)" || warn "no CAA record on mr-salih.org (optional: limits which CAs can issue certs)"

echo
echo "Done: $FAILS failed, $WARNS warnings."
[ $FAILS -eq 0 ]
