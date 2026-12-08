#!/bin/sh
# Network policy for Bunyaad job containers (customer OpenTofu code). Run as root on the Docker host.
# Installed as a boot service by scripts/install-runner-firewall.sh. The orchestrator verifies it from
# inside the job network before every claim; without it, no customer code runs (fail closed).
#
#   ./scripts/runner-firewall.sh [job-ip-range] [job-subnet] [bridge] [api-ip] [api-port]
#   ./scripts/runner-firewall.sh --remove
#
# From the job IP range (one disposable container per run):
#   allowed  -> the API, and only API_IP:API_PORT/tcp; replies; the public internet; DNS (Docker's
#               resolver inside each container, which forwards from the host side)
#   rejected -> any other address or port on the job network (other customers' jobs), the host,
#               169.254.0.0/16 (metadata), 10/8, 172.16/12, 192.168/16, 100.64/10
#   new connections *to* jobs are rejected too. The job network also has inter-container
#   communication switched off (enable_icc=false) and jobs run with IPv6 disabled.
# Rejections use ICMP "administratively prohibited": the canary uses that as proof the policy is live.
set -eu
JOBS="${1:-172.29.0.128/25}"; SUBNET="${2:-172.29.0.0/24}"; BRIDGE="${3:-bny-jobs0}"
API_IP="${4:-172.29.0.2}"; API_PORT="${5:-8080}"
TAG=bunyaad-jobs; CHAIN=BUNYAAD-JOBS
fail() { echo "runner-firewall: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "must run as root"
command -v iptables >/dev/null || fail "iptables is required"
ipv6_on() { [ -f /proc/net/if_inet6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = 0 ]; }

remove() { # $1 = iptables or ip6tables
  for chain in DOCKER-USER INPUT FORWARD; do
    while "$1" -S "$chain" 2>/dev/null | grep -q -- "--comment $TAG"; do
      rule=$("$1" -S "$chain" | grep -- "--comment $TAG" | head -1 | sed "s/^-A /-D /")
      eval "$1 $rule"
    done
  done
  "$1" -F "$CHAIN" 2>/dev/null || true; "$1" -X "$CHAIN" 2>/dev/null || true
}
remove iptables
if command -v ip6tables >/dev/null; then remove ip6tables; fi
[ "$JOBS" = "--remove" ] && { echo "Bunyaad job network rules removed."; exit 0; }

modprobe br_netfilter 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-iptables=1 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-ip6tables=1 2>/dev/null || true
[ "$(cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || echo 0)" = 1 ] || fail "br_netfilter is not active: traffic between jobs on the bridge would not be filtered"

C="-m comment --comment $TAG"; R="$C -j REJECT --reject-with icmp-admin-prohibited"
iptables -N DOCKER-USER 2>/dev/null || true
iptables -N "$CHAIN"
iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED $C -j ACCEPT
iptables -A "$CHAIN" -s "$JOBS" -d "$API_IP" -p tcp --dport "$API_PORT" $C -j ACCEPT
iptables -A "$CHAIN" -s "$JOBS" -d "$SUBNET" $R
iptables -A "$CHAIN" -d "$JOBS" $R
for net in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  iptables -A "$CHAIN" -s "$JOBS" -d "$net" $R
done
iptables -A "$CHAIN" $C -j RETURN
iptables -I DOCKER-USER -d "$JOBS" $C -j "$CHAIN"
iptables -I DOCKER-USER -s "$JOBS" $C -j "$CHAIN"
iptables -I INPUT -s "$JOBS" $R
iptables -I INPUT -s "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED $C -j ACCEPT

if ipv6_on; then
  command -v ip6tables >/dev/null || fail "IPv6 is enabled but ip6tables is missing: refusing to leave an IPv6 path open"
  for chain in FORWARD INPUT; do ip6tables -I "$chain" -i "$BRIDGE" -m comment --comment $TAG -j REJECT --reject-with icmp6-adm-prohibited; done
  ip6tables -I FORWARD -o "$BRIDGE" -m comment --comment $TAG -j REJECT --reject-with icmp6-adm-prohibited
fi

# verify what we installed; any gap is an error
[ "$(iptables -S "$CHAIN" | grep -c -- "--comment $TAG")" -ge 10 ] || fail "job chain incomplete"
[ "$(iptables -S DOCKER-USER | grep -c -- "-j $CHAIN")" -ge 2 ] || fail "DOCKER-USER does not jump to the job chain"
iptables -S INPUT | grep -q -- "--comment $TAG" || fail "INPUT rules missing"
if ipv6_on; then ip6tables -S FORWARD | grep -q -- "--comment $TAG" || fail "IPv6 rules missing"; fi
echo "Jobs $JOBS: only $API_IP:$API_PORT on $SUBNET; no job-to-job, host, metadata, private ranges or IPv6; internet allowed."
