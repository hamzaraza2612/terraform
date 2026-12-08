#!/bin/sh
# Network policy for Bunyaad job containers (customer OpenTofu code). Run as root on the Docker host.
# Installed as a boot service by scripts/install-runner-firewall.sh. The orchestrator verifies the policy
# from inside the job network before every claim, so without it no customer code runs (fail closed).
#
#   ./scripts/runner-firewall.sh                                     # compose defaults
#   ./scripts/runner-firewall.sh <job-ip-range> <job-subnet> <bridge>
#   ./scripts/runner-firewall.sh --remove
#
# IPv4, job IP range only (the API keeps a fixed address outside it):
#   allowed  -> other addresses on the job network (the API), the public internet
#   rejected -> 169.254.0.0/16 (metadata), 10/8, 172.16/12, 192.168/16, 100.64/10, and the host itself
# Rejections use ICMP "administratively prohibited", which is how the canary proves the policy is live.
# IPv6: every packet from the job bridge is rejected, forwarded or to the host (the network has no IPv6).
set -eu
JOBS="${1:-172.29.0.128/25}"
SUBNET="${2:-172.29.0.0/24}"
BRIDGE="${3:-bny-jobs0}"
TAG=bunyaad-jobs

fail() { echo "runner-firewall: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "must run as root"
command -v iptables >/dev/null || fail "iptables is required"
ipv6_on() { [ -f /proc/net/if_inet6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = 0 ]; }

remove() { # $1 = iptables or ip6tables
  for chain in DOCKER-USER INPUT; do
    while "$1" -S "$chain" 2>/dev/null | grep -q -- "--comment $TAG"; do
      rule=$("$1" -S "$chain" | grep -- "--comment $TAG" | head -1 | sed "s/^-A /-D /")
      eval "$1 $rule"
    done
  done
}
remove iptables
if command -v ip6tables >/dev/null; then remove ip6tables; fi
[ "$JOBS" = "--remove" ] && { echo "Bunyaad job network rules removed."; exit 0; }

modprobe br_netfilter 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-iptables=1 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-ip6tables=1 2>/dev/null || true
iptables -N DOCKER-USER 2>/dev/null || true

R="-m comment --comment $TAG -j REJECT --reject-with icmp-admin-prohibited"
# inserted rules end up in reverse order: REJECTs first, then the allows that must come before them
for net in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  iptables -I DOCKER-USER -s "$JOBS" -d "$net" $R
done
iptables -I DOCKER-USER -s "$JOBS" -d "$SUBNET" -m comment --comment $TAG -j RETURN
iptables -I DOCKER-USER -s "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment $TAG -j RETURN
iptables -I INPUT -s "$JOBS" $R
iptables -I INPUT -s "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment $TAG -j ACCEPT

if ipv6_on; then
  command -v ip6tables >/dev/null || fail "IPv6 is enabled but ip6tables is missing: refusing to leave an IPv6 path open"
  ip6tables -N DOCKER-USER 2>/dev/null || true
  ip6tables -I DOCKER-USER -i "$BRIDGE" -m comment --comment $TAG -j REJECT --reject-with icmp6-adm-prohibited
  ip6tables -I INPUT -i "$BRIDGE" -m comment --comment $TAG -j REJECT --reject-with icmp6-adm-prohibited
fi

# verify what we installed; any gap is an error
n=$(iptables -S DOCKER-USER | grep -c -- "--comment $TAG" || true)
[ "$n" -ge 7 ] || fail "DOCKER-USER rules missing after install ($n)"
iptables -S INPUT | grep -q -- "--comment $TAG" || fail "INPUT rules missing after install"
if ipv6_on; then ip6tables -S INPUT | grep -q -- "--comment $TAG" || fail "IPv6 rules missing after install"; fi
echo "Jobs $JOBS (network $SUBNET, bridge $BRIDGE): metadata, private ranges, the host and IPv6 rejected; internet egress allowed."
