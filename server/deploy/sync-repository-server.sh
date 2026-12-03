#!/usr/bin/env bash
# Push the repository service to the VM and restart it. Git Bash, Twingate on.
# Same pattern as automation-server/deploy/sync-automation-server.sh.
#
#   server/deploy/sync-repository-server.sh            push server.js + restart + health check
#   server/deploy/sync-repository-server.sh --install  first time: user, dirs, unit, env
#
# Pushes server.js only (no npm packages). The data directory is never touched.
set -euo pipefail
REMOTE_HOST="root@192.168.0.123"
APP_DIR="/srv/app/capulongfarms-repository"
DATA_DIR="/srv/data/capulongfarms-repository"
ENV_FILE="/etc/capulongfarms-repository.env"
SERVICE="capulongfarms-repository"
SSH="ssh -i $HOME/.ssh/id_nas -o BatchMode=yes"
cd "$(dirname "$0")/.."

$SSH -o ConnectTimeout=8 "$REMOTE_HOST" "echo OK" > /dev/null \
  || { echo "Cannot reach the VM. Is Twingate connected?" >&2; exit 1; }

if [ "${1:-}" = "--install" ]; then
  echo "==> First-time install..."
  $SSH "$REMOTE_HOST" "id repository >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin repository
    install -d -o root -g root -m 755 '$APP_DIR'
    install -d -o repository -g repository -m 750 '$DATA_DIR'"
  $SSH "$REMOTE_HOST" "cat > /etc/systemd/system/$SERVICE.service" < deploy/capulongfarms-repository.service
  $SSH "$REMOTE_HOST" "[ -f '$ENV_FILE' ] || { cat > '$ENV_FILE' && chmod 600 '$ENV_FILE'; }" < deploy/capulongfarms-repository.env.example
  # Same Zero Trust team as the automation service.
  $SSH "$REMOTE_HOST" "T=\$(sed -n 's/^CF_ACCESS_TEAM=//p' /etc/capulongfarms-automation.env 2>/dev/null)
    if [ -n \"\$T\" ] && grep -q '^CF_ACCESS_TEAM=\$' '$ENV_FILE'; then sed -i \"s/^CF_ACCESS_TEAM=\$/CF_ACCESS_TEAM=\$T/\" '$ENV_FILE'; echo '  team copied from the automation service'; fi"
  $SSH "$REMOTE_HOST" "systemctl daemon-reload && systemctl enable '$SERVICE'"
fi

echo "==> Pushing server.js..."
$SSH "$REMOTE_HOST" "cat > '$APP_DIR/server.js.new' && mv '$APP_DIR/server.js.new' '$APP_DIR/server.js'" < server.js
$SSH "$REMOTE_HOST" "grep -q '^CF_ACCESS_AUD=.\+' '$ENV_FILE'" \
  || { echo "==> $ENV_FILE has no CF_ACCESS_AUD yet - not starting the service (publish-repository.sh --go-live fills it)." >&2; exit 0; }
echo "==> Restarting..."
$SSH "$REMOTE_HOST" "systemctl restart '$SERVICE' && sleep 2 && systemctl is-active '$SERVICE' && curl -s http://127.0.0.1:8083/api/health"
echo
