#!/usr/bin/env bash
# Light, read-only performance check for the live UMS + Keycloak, run from your Mac.
#   bash deploy/checks/performance-check.sh             (300 requests per endpoint, 4 at a time)
#   N=500 C=8 bash deploy/checks/performance-check.sh
# Uses only tools macOS ships with (bash 3.2, curl, xargs, sort, awk).
# GET requests to public endpoints only. Keep C small: it is one small server.
set -u
AUTH=${AUTH:-auth.mr-salih.org}
UMS=${UMS:-ums.mr-salih.org}
REALM=${REALM:-mrsalih}
N=${N:-300}
C=${C:-4}
TMP=$(mktemp -t umsperf.XXXXXX)
trap 'rm -f "$TMP"' EXIT

ENDPOINTS="https://$UMS/health|UMS health (queries DB)
https://$UMS/.well-known/jwks.json|UMS JWKS
https://$AUTH/realms/$REALM/.well-known/openid-configuration|Keycloak OIDC discovery
https://$AUTH/realms/$REALM/protocol/openid-connect/certs|Keycloak signing keys"

stats(){ # reads "code seconds" lines; prints a summary row
  sort -n -k2 | awk -v l="$1" '
    { t[NR]=$2*1000; s+=$2*1000; if ($1 != 200) e++ }
    function pct(p,  i){ i=int(NR*p+0.5); if(i<1)i=1; if(i>NR)i=NR; return t[i] }
    END { printf "  %-28s %5d %6d %7.1f %7.1f %7.1f %7.1f %7.1f\n", l, NR, e+0, s/NR, pct(.50), pct(.95), pct(.99), t[NR] }'
}

echo "Target: $UMS and $AUTH   ($N requests per endpoint, $C at a time)"
echo
echo "== 1. One request, broken down (seconds)"
echo "$ENDPOINTS" | while IFS='|' read -r url label; do
  printf '  %-28s ' "$label"
  curl -s -o /dev/null --max-time 15 -w 'dns=%{time_namelookup} connect=%{time_connect} tls=%{time_appconnect} first-byte=%{time_starttransfer} total=%{time_total} (%{http_code})\n' "$url"
done

echo
echo "== 2. Load: new connection per request (like many separate users), times in ms"
printf '  %-28s %5s %6s %7s %7s %7s %7s %7s\n' endpoint n errors mean p50 p95 p99 max
echo "$ENDPOINTS" | while IFS='|' read -r url label; do
  seq "$N" | xargs -P "$C" -I{} curl -s -o /dev/null --max-time 15 -w '%{http_code} %{time_total}\n' "$url" > "$TMP"
  stats "$label" < "$TMP"
done

echo
echo "== 3. Server time only: reused connection, times in ms"
echo "   (removes TLS handshake and most network distance, so this is closer to the app's own speed)"
printf '  %-28s %5s %6s %7s %7s %7s %7s %7s\n' endpoint n errors mean p50 p95 p99 max
echo "$ENDPOINTS" | while IFS='|' read -r url label; do
  args=""; i=0; while [ $i -lt 100 ]; do args="$args -o /dev/null $url"; i=$((i+1)); done
  # time_starttransfer minus time_pretransfer = wait for the server, per request on one keep-alive connection
  curl -s --max-time 60 -w '%{http_code} %{time_pretransfer} %{time_starttransfer}\n' $args \
    | awk '{ printf "%s %.6f\n", $1, $3-$2 }' | stats "$label"
done

echo
echo "Note: sections 1 and 2 include the network distance from this Mac to the server."
