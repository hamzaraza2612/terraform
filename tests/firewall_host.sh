#!/bin/bash
# Host-level checks of the job network policy that need a real host: the systemd unit, Docker restarts and
# IPv6. Run as root on a disposable Docker host (CI does). Prints PASS / FAIL / NOT VERIFIED; exit 1 on FAIL.
# Never run this on a production host: it restarts Docker.
set -u
cd "$(dirname "$0")/.."
FAILS=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAILS=$((FAILS + 1)); }
nv()   { echo "NOT VERIFIED $*"; }
rules() { iptables -S 2>/dev/null | grep -c 'bunyaad-jobs' || true; }
IMG=${ISO_IMAGE:-node:22-alpine}

if [ "$(ps -p 1 -o comm=)" != systemd ]; then
  nv "systemd unit: this host does not run systemd"
else
  ./scripts/install-runner-firewall.sh >/dev/null 2>&1 && pass "installer ran" || fail "installer failed"
  [ "$(systemctl is-enabled bunyaad-runner-firewall)" = enabled ] && pass "unit enabled at boot" || fail "unit not enabled"
  [ "$(systemctl is-active bunyaad-runner-firewall)" = active ] && pass "unit active" || fail "unit not active"
  [ "$(rules)" -ge 10 ] && pass "policy installed by the unit ($(rules) rules)" || fail "policy missing after install"
  systemctl show -p WantedBy,After bunyaad-runner-firewall | grep -q docker.service && pass "unit is ordered after, and wanted by, docker.service" || fail "unit not tied to docker.service"
  gen1=$(iptables -S DOCKER-USER | grep -o 'BNY-JOBS-[0-9]*' | head -1)
  systemctl restart docker; sleep 5
  gen2=$(iptables -S DOCKER-USER | grep -o 'BNY-JOBS-[0-9]*' | head -1)
  [ -n "$gen2" ] && [ "$(rules)" -ge 10 ] && pass "policy present after a Docker restart ($gen1 -> $gen2)" || fail "policy missing after a Docker restart"
  iptables -S FORWARD | sed -n 2p | grep -q 'DOCKER-USER' && pass "FORWARD still sends traffic through DOCKER-USER first" || fail "DOCKER-USER is not first in FORWARD"
  systemctl stop bunyaad-runner-firewall
  [ "$(rules)" -ge 10 ] && pass "stopping the unit leaves the policy in place (no ExecStop)" || fail "stopping the unit removed the policy"
  systemctl reload-or-restart bunyaad-runner-firewall
  [ "$(systemctl is-active bunyaad-runner-firewall)" = active ] && [ "$(rules)" -ge 10 ] && pass "unit restarts and replaces the policy" || fail "unit restart failed"
  # boot: rules are gone after a reboot; the enabled unit puts them back once Docker is up
  ./scripts/runner-firewall.sh --remove --stop-jobs >/dev/null
  [ "$(rules)" = 0 ] || fail "could not clear rules to simulate a boot"
  systemctl restart docker; sleep 5
  [ "$(rules)" -ge 10 ] && pass "after a cold start of Docker with no rules, the unit installs the policy (boot path)" || fail "policy not installed when Docker starts"
  nv "a real host reboot (not possible in CI); the boot path above is the same unit start"
fi

# IPv6: jobs must not reach each other (or anything) over IPv6 on the job bridge
if [ ! -f /proc/net/if_inet6 ] || [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 1)" != 0 ]; then
  nv "IPv6 route: this kernel has IPv6 disabled"
else
  docker image inspect "$IMG" >/dev/null 2>&1 || docker pull -q "$IMG" >/dev/null 2>&1
  srv="require('net').createServer(s=>s.end('hi')).listen(7777,'::')"
  try="const s=require('net').connect({host:process.argv[1],port:7777,family:6,timeout:3000});s.on('data',()=>{console.log('OPEN');process.exit(0)});s.on('error',e=>{console.log('BLOCKED '+e.code);process.exit(0)});s.on('timeout',()=>{console.log('BLOCKED timeout');process.exit(0)})"
  v6pair() { # $1 network, $2 bridge name, $3 subnet
    docker network rm "$1" >/dev/null 2>&1
    docker network create --ipv6 --subnet "$3" --subnet 172.30.77.0/24 -o com.docker.network.bridge.name="$2" "$1" >/dev/null || return 1
    docker run -d --name "$1-b" --network "$1" "$IMG" node -e "$srv" >/dev/null
    sleep 2
    ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.GlobalIPv6Address}}{{end}}' "$1-b")
    docker run --rm --network "$1" "$IMG" node -e "$try" "$ip"
    docker rm -f "$1-b" >/dev/null; docker network rm "$1" >/dev/null
  }
  ctl=$(v6pair bny_v6_ctl bny-v6ctl0 fd00:dead:1::/64)
  [ "$ctl" = OPEN ] && pass "IPv6 control: on another bridge, containers do reach each other over IPv6" || nv "IPv6 control could not reach a peer ($ctl): Docker IPv6 not usable here"
  [ "$(rules)" -ge 10 ] || ./scripts/runner-firewall.sh >/dev/null
  res=$(v6pair bny_v6_jobs bny-jobs0 fd00:dead:2::/64)
  case "$res" in BLOCKED*) pass "IPv6 on the job bridge is rejected ($res)";; OPEN) fail "IPv6 on the job bridge is open";; *) nv "IPv6 on the job bridge: $res";; esac
fi
echo "$FAILS failed"
exit $((FAILS > 0))
