#!/usr/bin/env bash
# Sets up the collector on an always-on Linux machine. Safe to run again.
# Needs git and Node 20 or newer. Does not need root.
#
#   install.sh             set everything up
#   install.sh --remove    stop the timer again (keeps the folder and the key)
set -euo pipefail

REPO="${REPO:-wcter/Security-Department-Statistics}"
DIR="${DIR:-$HOME/security-department-statistics}"
KEY="$HOME/.ssh/security-stats-deploy"
UNITS="$HOME/.config/systemd/user"
NAME=security-stats

if [ "${1:-}" = "--remove" ]; then
  systemctl --user disable --now "$NAME.timer" 2>/dev/null || true
  rm -f "$UNITS/$NAME.service" "$UNITS/$NAME.timer"
  systemctl --user daemon-reload
  echo "Timer removed. GitHub takes over again within 90 minutes."
  exit 0
fi

for tool in git node ssh-keygen flock; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool. On Debian: sudo apt install git nodejs openssh-client"; exit 1; }
done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || { echo "Node 20 or newer is needed, found $(node -v)."; exit 1; }

# A key that can write to this one repository and nothing else.
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N "" -C "$NAME" -f "$KEY"
export GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

if ! git ls-remote "git@github.com:$REPO.git" main >/dev/null 2>&1; then
  cat <<MSG

One step in the browser, then run this script again:

  1. Open https://github.com/$REPO/settings/keys/new
  2. Title: $NAME
  3. Paste this public key:

$(cat "$KEY.pub")

  4. Tick "Allow write access" and add the key.

MSG
  exit 0
fi

[ -d "$DIR/.git" ] || git clone -q --depth 1 --branch main "git@github.com:$REPO.git" "$DIR"
git -C "$DIR" config core.sshCommand "$GIT_SSH_COMMAND"
git -C "$DIR" config user.name "$NAME"
git -C "$DIR" config user.email "$NAME@users.noreply.github.com"

mkdir -p "$UNITS"
cat > "$UNITS/$NAME.service" <<UNIT
[Unit]
Description=Check the Security Department roster

[Service]
Type=oneshot
ExecStart="$DIR/self-host/collect.sh"
TimeoutStartSec=15min
Nice=10
UNIT
cat > "$UNITS/$NAME.timer" <<UNIT
[Unit]
Description=Check the Security Department roster every 10 minutes

[Timer]
OnCalendar=*:0/10
RandomizedDelaySec=60
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl --user daemon-reload
systemctl --user enable --now "$NAME.timer"
echo "Running the first check, which takes about a minute..."
systemctl --user start "$NAME.service" && echo "Done. It now runs every 10 minutes." \
  || { echo "The first check failed:"; journalctl --user -u "$NAME" -n 20 --no-pager; exit 1; }

if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
  echo
  echo "Last step, so it keeps running while you are logged out:"
  echo "  sudo loginctl enable-linger $(id -un)"
fi
