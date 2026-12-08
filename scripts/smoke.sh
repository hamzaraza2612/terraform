#!/usr/bin/env bash
# After every deploy: checks the live site from the outside in about 10 seconds.
# Usage: scripts/smoke.sh https://your-domain
set -u
BASE="${1:?usage: scripts/smoke.sh https://your-domain}"; BASE="${BASE%/}"
fail=0
check() { # name, command that must succeed
  if eval "$2" >/dev/null 2>&1; then echo "PASS  $1"; else echo "FAIL  $1"; fail=$((fail+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
hdrs=$(curl -sI --max-time 15 "$BASE/")

check "site answers over https"                 '[ "$(code "$BASE/")" = 200 ]'
check "server is alive (/healthz)"               '[ "$(code "$BASE/healthz")" = 200 ]'
check "database is reachable (/readyz)"          '[ "$(code "$BASE/readyz")" = 200 ]'
check "app page loads"                           'curl -s --max-time 15 "$BASE/" | grep -q "Bunyaad"'
check "API refuses anonymous access"             '[ "$(code "$BASE/api/me")" = 401 ]'
check "unknown API path is a clean 404"          '[ "$(code "$BASE/api/does-not-exist")" = 404 ]'
check "terms page"                               '[ "$(code "$BASE/legal/terms")" = 200 ]'
check "privacy page"                             '[ "$(code "$BASE/legal/privacy")" = 200 ]'
check "refund page"                              '[ "$(code "$BASE/legal/refunds")" = 200 ]'
check "legal pages have no placeholders left"    '! curl -s --max-time 15 "$BASE/legal/terms" "$BASE/legal/privacy" "$BASE/legal/refunds" | grep -q "\[COMPANY\|\[SUPPORT EMAIL"'
check "HSTS header"                              'grep -qi "^strict-transport-security" <<<"$hdrs"'
check "content security policy header"           'grep -qi "^content-security-policy" <<<"$hdrs"'
check "http redirects to https"                  'case "$(code "${BASE/https:/http:}/")" in 301|302|307|308) true;; *) false;; esac'
check "OIDC discovery published"                 '[ "$(code "$BASE/.well-known/openid-configuration")" = 200 ]'
check "price data available"                     'curl -s --max-time 15 "$BASE/api/prices" | grep -q generated_at'

echo; [ $fail = 0 ] && echo "LIVE SITE OK" || echo "$fail check(s) failed"
exit $fail
