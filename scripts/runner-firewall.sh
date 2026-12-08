#!/bin/sh
# Network policy for Bunyaad job containers (customer OpenTofu code). Run on the Docker host as root,
# after `docker compose up` and after every reboot (or install as a systemd unit).
#
#   ./scripts/runner-firewall.sh                          # compose defaults: jobs 172.29.0.128/25 on 172.29.0.0/24
#   ./scripts/runner-firewall.sh <job-ip-range> <job-network-subnet>
#   ./scripts/runner-firewall.sh --remove
# Job containers get addresses from the job ip-range only; the API has a fixed address outside it, so
# these rules never limit the API itself.
#
# Allowed:  job -> other addresses on the job network (the API is attached there), DNS, public internet
#           (cloud APIs, provider registry).
# Blocked:  job -> cloud metadata (169.254.0.0/16), private ranges (10/8, 172.16/12, 192.168/16,
#           100.64/10), and any service on the Docker host itself.
set -eu
JOBS="${1:-172.29.0.128/25}"
SUBNET="${2:-172.29.0.0/24}"
REMOVE=no; [ "$JOBS" = "--remove" ] && REMOVE=yes
command -v iptables >/dev/null || { echo "iptables is required"; exit 1; }
modprobe br_netfilter 2>/dev/null || true
sysctl -qw net.bridge.bridge-nf-call-iptables=1 2>/dev/null || true

# Remove our previous rules (idempotent), then add them again.
for chain in DOCKER-USER INPUT; do
  while iptables -S "$chain" 2>/dev/null | grep -q "bunyaad-jobs"; do
    rule=$(iptables -S "$chain" | grep "bunyaad-jobs" | head -1 | sed "s/^-A /-D /")
    eval "iptables $rule"
  done
done

[ "$REMOVE" = yes ] && { echo "Bunyaad job network rules removed."; exit 0; }
iptables -N DOCKER-USER 2>/dev/null || true
# order matters: inserted rules end up in reverse order, so insert the DROPs first, then the ACCEPT
for net in 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  iptables -I DOCKER-USER -s "$JOBS" -d "$net" -m comment --comment bunyaad-jobs -j DROP
done
iptables -I DOCKER-USER -s "$JOBS" -d "$SUBNET" -m comment --comment bunyaad-jobs -j RETURN
iptables -I DOCKER-USER -s "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment bunyaad-jobs -j RETURN
# nothing on the host itself (sshd, Docker API, databases) is reachable from a job
iptables -I INPUT -s "$JOBS" -m comment --comment bunyaad-jobs -j DROP
iptables -I INPUT -s "$JOBS" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment bunyaad-jobs -j ACCEPT
echo "Jobs $JOBS (network $SUBNET): metadata, private ranges and the host are blocked; internet egress allowed."
