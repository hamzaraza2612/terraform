#!/bin/sh
# Install the job-container network policy as a boot service (systemd). Run once as root on the Docker
# host from the repository checkout:  sudo ./scripts/install-runner-firewall.sh
set -eu
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd not found: run scripts/runner-firewall.sh from your init system at boot, after Docker" >&2; exit 1; }
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p /opt/bunyaad/scripts
install -m 0755 "$here/scripts/runner-firewall.sh" /opt/bunyaad/scripts/runner-firewall.sh
[ -f /etc/default/bunyaad-runner-firewall ] || printf 'JOBS=172.29.0.128/25\nSUBNET=172.29.0.0/24\nBRIDGE=bny-jobs0\nAPI_IP=172.29.0.2\nAPI_PORT=8080\n' > /etc/default/bunyaad-runner-firewall
install -m 0644 "$here/deploy/systemd/bunyaad-runner-firewall.service" /etc/systemd/system/bunyaad-runner-firewall.service
systemctl daemon-reload
systemctl enable --now bunyaad-runner-firewall.service
systemctl --no-pager status bunyaad-runner-firewall.service | head -5
echo "Installed. The orchestrator verifies the policy before every claim and runs nothing without it."
