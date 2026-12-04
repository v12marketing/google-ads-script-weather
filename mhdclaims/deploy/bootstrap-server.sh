#!/usr/bin/env bash
#
# Prepares a fresh Ubuntu 24.04 or 26.04 server for the HomeDeliveryClaims.com service.
# Run it once as root; running it again is safe (it only fixes what is missing):
#
#   bash bootstrap-server.sh
#
# What it does:
#   - installs Ubuntu updates and turns on automatic security updates
#     (with an automatic reboot at 04:30 server time when an update needs one)
#   - sets the time zone and adds a swap file (Docker builds need the memory)
#   - firewall (ufw): only SSH (22), HTTP (80) and HTTPS (443 TCP and UDP) in
#   - fail2ban: blocks addresses that keep failing SSH logins
#   - SSH: key logins only, but only if root already logs in with a key
#   - Docker Engine and the Compose plugin, from Docker's own apt repository
#   - the user "hdc" (in the docker group, with root's SSH keys) and /opt/hdc
#
# It contains no secrets. The next steps are in docs/GO-LIVE.md.
#
# Settings (optional), e.g.:  TIMEZONE=America/Los_Angeles bash bootstrap-server.sh

set -euo pipefail

DEPLOY_USER="${DEPLOY_USER:-hdc}"
APP_DIR="${APP_DIR:-/opt/hdc}"
TIMEZONE="${TIMEZONE:-America/New_York}"
# Local time for the automatic reboot after updates that need one. Empty: never.
AUTO_REBOOT_TIME="${AUTO_REBOOT_TIME:-04:30}"
SWAP_SIZE="${SWAP_SIZE:-2G}"

export DEBIAN_FRONTEND=noninteractive
# Restart services after library updates without asking.
export NEEDRESTART_MODE=a
# Keep our existing config files when a package update ships new ones (no prompts).
APT=(apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

step() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
fail() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

# --- Checks -----------------------------------------------------------------

[ "$(id -u)" -eq 0 ] || fail "Run this as root: ssh root@<server>, then: bash bootstrap-server.sh"
[ -r /etc/os-release ] || fail "Can't tell which system this is (no /etc/os-release)."
# shellcheck disable=SC1091
. /etc/os-release
if [ "${ID:-}" != "ubuntu" ] || { [ "${VERSION_ID:-}" != "24.04" ] && [ "${VERSION_ID:-}" != "26.04" ]; }; then
  fail "This script is for Ubuntu 24.04 or 26.04; this server runs ${PRETTY_NAME:-something else}."
fi
[[ "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || fail "DEPLOY_USER must be a plain lower-case user name."
CODENAME="${UBUNTU_CODENAME:-${VERSION_CODENAME:-noble}}"

echo "Preparing this server for HomeDeliveryClaims.com (user: $DEPLOY_USER, folder: $APP_DIR)."

# --- 1. System updates --------------------------------------------------------

step "1/9 Installing Ubuntu updates (this can take a few minutes)"
"${APT[@]}" update
"${APT[@]}" full-upgrade
"${APT[@]}" install ca-certificates curl git rsync ufw fail2ban python3-systemd \
  unattended-upgrades bind9-dnsutils
note "Updates installed."

# --- 2. Automatic security updates ---------------------------------------------

step "2/9 Turning on automatic security updates"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
if [ -n "$AUTO_REBOOT_TIME" ]; then
  cat >/etc/apt/apt.conf.d/52hdc-auto-reboot <<EOF
// Set by bootstrap-server.sh: reboot when an update needs it (e.g. a new kernel).
// The service comes back by itself (restart: unless-stopped in docker-compose.yml).
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "$AUTO_REBOOT_TIME";
EOF
  note "Security updates install daily; the server reboots at $AUTO_REBOOT_TIME if one needs it."
else
  rm -f /etc/apt/apt.conf.d/52hdc-auto-reboot
  note "Security updates install daily; reboots are left to you (AUTO_REBOOT_TIME is empty)."
fi
systemctl enable --now unattended-upgrades >/dev/null
note "Docker itself is not updated automatically: run 'apt update && apt upgrade' monthly."

# --- 3. Time zone and swap ------------------------------------------------------

step "3/9 Time zone and swap"
if timedatectl set-timezone "$TIMEZONE"; then
  note "Time zone: $TIMEZONE"
else
  note "Could not set the time zone to $TIMEZONE; left as it was."
fi
if [ -n "$(swapon --show --noheadings)" ]; then
  note "Swap is already on."
else
  if [ ! -f /swapfile ]; then
    fallocate -l "$SWAP_SIZE" /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
  note "Added a $SWAP_SIZE swap file (/swapfile)."
fi
if [ -f /swapfile ] && ! grep -q '^/swapfile ' /etc/fstab; then
  echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

# --- 4. Firewall ----------------------------------------------------------------

step "4/9 Firewall (ufw): allowing SSH, HTTP and HTTPS only"
# Docker publishes its ports (80 and 443 here) past ufw, so ufw guards everything
# else on the server. Keep the Hetzner cloud firewall too (docs/GO-LIVE.md step 2).
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp comment 'SSH' >/dev/null
ufw allow 80/tcp comment 'HTTP: certificates and redirect to HTTPS' >/dev/null
ufw allow 443/tcp comment 'HTTPS' >/dev/null
ufw allow 443/udp comment 'HTTPS over HTTP/3' >/dev/null
ufw --force enable >/dev/null
ufw status | sed 's/^/    /'

# --- 5. fail2ban ----------------------------------------------------------------

step "5/9 fail2ban: blocking repeated failed SSH logins"
cat >/etc/fail2ban/jail.d/hdc-sshd.local <<'EOF'
# Set by bootstrap-server.sh: 5 failed SSH logins in 10 minutes = blocked for 1 hour.
[sshd]
enabled  = true
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
systemctl enable fail2ban >/dev/null 2>&1
systemctl restart fail2ban
note "fail2ban is $(systemctl is-active fail2ban || true)."

# --- 6. SSH: key logins only ------------------------------------------------------

step "6/9 SSH: key logins only"
SSHD_DROPIN=/etc/ssh/sshd_config.d/10-hdc.conf
if [ -s /root/.ssh/authorized_keys ]; then
  cat >"$SSHD_DROPIN" <<'EOF'
# Set by bootstrap-server.sh: log in with an SSH key, never a password.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
  # sshd -t needs this folder, which Ubuntu only creates once sshd has run.
  install -d -m 0755 /run/sshd
  if sshd -t; then
    systemctl try-reload-or-restart ssh
    note "Password logins are off; root and $DEPLOY_USER log in with SSH keys."
  else
    rm -f "$SSHD_DROPIN"
    note "The SSH check failed, so the SSH settings were left unchanged."
  fi
else
  note "root has no SSH key (/root/.ssh/authorized_keys), so SSH settings were left as they are."
  note "Add your key to the server in the Hetzner console, then run this script again."
fi

# --- 7. Docker ------------------------------------------------------------------

step "7/9 Docker Engine and the Compose plugin (from Docker's apt repository)"
# Ubuntu's own Docker packages clash with Docker's; remove any that are installed.
for pkg in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
  if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q 'install ok installed'; then
    note "Removing Ubuntu's $pkg"
    "${APT[@]}" remove "$pkg"
  fi
done
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# An older one-line entry for the same repository (e.g. from get.docker.com).
rm -f /etc/apt/sources.list.d/docker.list
cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
"${APT[@]}" update
"${APT[@]}" install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now containerd docker >/dev/null 2>&1
DOCKER_VERSION="$(docker version --format '{{.Server.Version}}')"
note "Docker $DOCKER_VERSION, $(docker compose version)"
# deploy/docker-compose.yml turns on IPv6 for its network, which needs Docker 27+.
if [ "${DOCKER_VERSION%%.*}" -lt 27 ]; then
  note "WARNING: Docker 27 or later is needed for IPv6 visitors (docs/SETUP.md section 3)."
fi

# --- 8. The deploy user -------------------------------------------------------------

step "8/9 User '$DEPLOY_USER' for running the service"
if id "$DEPLOY_USER" >/dev/null 2>&1; then
  note "User $DEPLOY_USER already exists."
else
  # Password '*': none that works, but (unlike a locked one) SSH keys are accepted.
  useradd --create-home --user-group --shell /bin/bash --password '*' "$DEPLOY_USER"
  note "Created user $DEPLOY_USER (no password: SSH key logins only)."
fi
# Membership of the docker group is as powerful as root: only give it to people
# who may see claim data.
usermod -aG docker "$DEPLOY_USER"
DEPLOY_HOME="$(getent passwd "$DEPLOY_USER" | cut -d: -f6)"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$DEPLOY_HOME/.ssh"
if [ -s /root/.ssh/authorized_keys ]; then
  KEYS="$DEPLOY_HOME/.ssh/authorized_keys"
  touch "$KEYS"
  # Add root's keys that the user doesn't have yet; keep any already there.
  cat "$KEYS" /root/.ssh/authorized_keys | awk 'NF && !seen[$0]++' >"$KEYS.new"
  mv "$KEYS.new" "$KEYS"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$KEYS"
  chmod 600 "$KEYS"
  note "Your SSH key(s) work for $DEPLOY_USER too: ssh $DEPLOY_USER@<server>"
fi

# --- 9. Folder for the code -----------------------------------------------------------

step "9/9 Folder $APP_DIR for the code"
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$APP_DIR"
note "$APP_DIR belongs to $DEPLOY_USER (the code, .env and config/board.json go here)."

# --- Done ------------------------------------------------------------------------------

step "Done"
if [ -f /var/run/reboot-required ]; then
  echo "Reboot needed to finish the updates. Run:  reboot"
  echo "then log in again as $DEPLOY_USER."
fi
cat <<EOF
Next (docs/GO-LIVE.md, step 4): log in as $DEPLOY_USER and get the code:
  ssh $DEPLOY_USER@<server>
  ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 -C hdc-server
  cat ~/.ssh/id_ed25519.pub     # add as a read-only Deploy key on the GitHub repo
  git clone git@github.com:<owner>/<repo>.git $APP_DIR
EOF
