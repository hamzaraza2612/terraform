#!/bin/sh
# Network policy for Bunyaad job containers (customer OpenTofu code). Run as root on the Docker host.
# Installed as a boot service by scripts/install-runner-firewall.sh. The orchestrator verifies it from
# inside the job network before every claim and keeps checking while jobs run; each job also checks it
# before customer code starts and while it runs. Without it, no customer code runs (fail closed).
#
#   ./scripts/runner-firewall.sh [job-ip-range] [job-subnet] [bridge] [api-ip] [api-port]   install or replace
#   ./scripts/runner-firewall.sh --remove                    remove; refused while job containers exist
#   ./scripts/runner-firewall.sh --remove --stop-jobs        kill job containers first, then remove
#
# From the job IP range (one disposable container per run):
#   allowed  -> API_IP:API_PORT/tcp and its replies; the public internet and its replies; DNS (Docker's
#               resolver inside each container)
#   rejected -> every other address or port on the job network (other customers' jobs), the host,
#               169.254.0.0/16 (metadata), 10/8, 172.16/12, 192.168/16, 100.64/10
# Job-to-job and job-to-private rules come *before* any "established" acceptance, so a connection that
# existed before the policy was installed (or slipped through during a change) is cut on its next packet.
# Rejections use ICMP "administratively prohibited": the canaries use that as proof the policy is live.
#
# Replacing the policy is make-before-break: a new chain (new generation) is built and hooked in front of
# the old one, then the old one is removed. There is never a moment without a complete policy.
set -eu
TAG=bunyaad-jobs
fail() { echo "runner-firewall: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "must run as root"
command -v iptables >/dev/null || fail "iptables is required"
ipv6_on() { [ -f /proc/net/if_inet6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = 0 ]; }

# delete our rules (all generations, or all but $2) from the built-in chains, then our job chains.
# iptables -S prints the comment as "bunyaad-jobs:<gen>" (quoted); older versions used a bare bunyaad-jobs.
purge() { # $1 = iptables|ip6tables, $2 = generation to keep (optional)
  keep="${2:-none}"
  for chain in DOCKER-USER INPUT FORWARD; do
    "$1" -S "$chain" 2>/dev/null | grep -- "--comment \"\?$TAG" | grep -v -- "$TAG:$keep\"" | sed "s/^-A /-D /" | while read -r rule; do
      eval "$1 $rule"
    done
  done
  for ch in $("$1" -S 2>/dev/null | sed -n 's/^-N \(BNY-JOBS-[0-9a-z]*\|BUNYAAD-JOBS\)$/\1/p'); do
    [ "$ch" = "BNY-JOBS-$keep" ] && continue
    "$1" -F "$ch" 2>/dev/null || true; "$1" -X "$ch" 2>/dev/null || true
  done
}

job_containers() { docker ps -q --filter label=bunyaad.role=job 2>/dev/null; }

if [ "${1:-}" = "--remove" ]; then
  if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    running=$(job_containers)
    if [ -n "$running" ]; then
      [ "${2:-}" = "--stop-jobs" ] || fail "job containers are running ($(echo "$running" | wc -l)); refusing to remove their network policy. Use --remove --stop-jobs to stop them first."
      echo "$running" | xargs docker kill >/dev/null 2>&1 || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(job_containers)" ] && break; sleep 1; done
      [ -z "$(job_containers)" ] || fail "job containers are still running; policy left in place"
    fi
  elif [ "${2:-}" != "--stop-jobs" ]; then
    fail "cannot ask Docker whether job containers are running (with live-restore they outlive the daemon); refusing. Use --remove --stop-jobs once you are sure."
  fi
  purge iptables
  if command -v ip6tables >/dev/null; then purge ip6tables; fi
  echo "Bunyaad job network rules removed."; exit 0
fi

JOBS="${1:-172.29.0.128/25}"; SUBNET="${2:-172.29.0.0/24}"; BRIDGE="${3:-bny-jobs0}"
API_IP="${4:-172.29.0.2}"; API_PORT="${5:-8080}"

modprobe br_netfilter 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-iptables=1 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-ip6tables=1 2>/dev/null || true
[ "$(cat /proc/sys/net/bridge/bridge-nf-call-iptables 2>/dev/null || echo 0)" = 1 ] || fail "br_netfilter is not active: traffic between jobs on the bridge would not be filtered"
if ipv6_on; then command -v ip6tables >/dev/null || fail "IPv6 is enabled but ip6tables is missing: refusing to leave an IPv6 path open"; fi

GEN=$(date +%s | tail -c 7)$$; GEN=$(echo "$GEN" | tr -cd '0-9' | tail -c 12)
CHAIN="BNY-JOBS-$GEN"; C="-m comment --comment $TAG:$GEN"; R="$C -j REJECT --reject-with icmp-admin-prohibited"

# if anything below fails, take out only the half-built new generation; the old one stays in force
drop_new() {
  for t in iptables ip6tables; do
    command -v "$t" >/dev/null || continue
    for chain in DOCKER-USER INPUT FORWARD; do
      "$t" -S "$chain" 2>/dev/null | grep -- "$TAG:$GEN\"" | sed "s/^-A /-D /" | while read -r rule; do eval "$t $rule"; done
    done
    "$t" -F "$CHAIN" 2>/dev/null || true; "$t" -X "$CHAIN" 2>/dev/null || true
  done
}
trap 'rc=$?; [ $rc = 0 ] || drop_new; exit $rc' EXIT

# 1. build the complete new chain (not yet hooked in)
iptables -N DOCKER-USER 2>/dev/null || true
iptables -N "$CHAIN"
iptables -A "$CHAIN" -s "$JOBS" -d "$API_IP" -p tcp --dport "$API_PORT" $C -j ACCEPT
iptables -A "$CHAIN" -s "$API_IP" -p tcp --sport "$API_PORT" -d "$JOBS" -m conntrack --ctstate ESTABLISHED $C -j ACCEPT
iptables -A "$CHAIN" -s "$JOBS" -d "$SUBNET" $R               # other jobs, anything else on the job network: any state
iptables -A "$CHAIN" -s "$SUBNET" -d "$JOBS" $R               # and the other direction, any state
for net in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  iptables -A "$CHAIN" -s "$JOBS" -d "$net" $R                # host networks, metadata, private ranges: any state
done
iptables -A "$CHAIN" -d "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED $C -j ACCEPT   # replies from the internet
iptables -A "$CHAIN" -d "$JOBS" $R                            # nothing else may open a connection to a job
iptables -A "$CHAIN" $C -j RETURN                             # job -> public internet: Docker's own rules
[ "$(iptables -S "$CHAIN" | grep -c -- "$TAG:$GEN\"")" -eq 12 ] || fail "new job chain incomplete"

# 2. hook it in front of everything we had (old generations stay active until step 3)
iptables -I DOCKER-USER 1 -d "$JOBS" $C -j "$CHAIN"
iptables -I DOCKER-USER 1 -s "$JOBS" $C -j "$CHAIN"
iptables -I INPUT 1 -s "$JOBS" $R                             # the host itself: any state
if ipv6_on; then
  for chain in FORWARD INPUT; do ip6tables -I "$chain" 1 -i "$BRIDGE" -m comment --comment "$TAG:$GEN" -j REJECT --reject-with icmp6-adm-prohibited; done
  ip6tables -I FORWARD 1 -o "$BRIDGE" -m comment --comment "$TAG:$GEN" -j REJECT --reject-with icmp6-adm-prohibited
fi

# 3. verify the new generation, then remove the old ones
[ "$(iptables -S DOCKER-USER | grep -c -- "-j $CHAIN")" -eq 2 ] || fail "DOCKER-USER does not jump to the job chain"
iptables -S DOCKER-USER | head -3 | grep -q -- "-j $CHAIN" || fail "job chain is not first in DOCKER-USER"
iptables -S INPUT | grep -q -- "$TAG:$GEN\"" || fail "INPUT rule missing"
if ipv6_on; then ip6tables -S FORWARD | grep -q -- "$TAG:$GEN\"" || fail "IPv6 rules missing"; fi
purge iptables "$GEN"
if command -v ip6tables >/dev/null; then purge ip6tables "$GEN"; fi

# 4. cut any job-to-job or job-to-private flow the kernel still tracks (belt and braces: the rules above
#    already reject them on their next packet, whatever their state)
if command -v conntrack >/dev/null; then
  conntrack -D -s "$JOBS" -d "$SUBNET" >/dev/null 2>&1 || true
  conntrack -D -s "$SUBNET" -d "$JOBS" >/dev/null 2>&1 || true
fi
echo "Jobs $JOBS: only $API_IP:$API_PORT on $SUBNET; no job-to-job, host, metadata, private ranges or IPv6; internet allowed. (generation $GEN)"
