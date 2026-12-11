#!/usr/bin/env bash
#
# Sets up, or updates, the HomeDeliveryClaims.com TEST site on this server:
# https://demo.homedeliveryclaims.com in demo mode (no real emails or texts are
# sent; they are recorded and shown on the site), on the dev Monday board.
#
# Run as root, after deploy/bootstrap-server.sh:
#
#   bash setup-test-site.sh
#
# Before the first run, copy the board.json file (the dev board's column map)
# to /root/board.json. From PowerShell on your computer:
#
#   scp $env:USERPROFILE\Downloads\board.json root@<server>:/root/board.json
#
# The first run asks for your Monday API token and a password for /admin.
# Running it again is safe: it gets the latest code, rebuilds and restarts,
# and keeps the settings (.env) and board.json it already set up.
#
# Settings (optional), e.g.:  SITE=test.homedeliveryclaims.com bash setup-test-site.sh

set -euo pipefail

SITE="${SITE:-demo.homedeliveryclaims.com}"
REPO_URL="${REPO_URL:-https://github.com/v12marketing/google-ads-script-weather.git}"
BRANCH="${BRANCH:-claude/kind-franklin-plolmm}"
ROOT_DIR="${ROOT_DIR:-/opt/hdc}"
# In this repository the app lives in the mhdclaims/ folder.
APP_DIR="${APP_DIR:-$ROOT_DIR/mhdclaims}"
DEPLOY_USER="${DEPLOY_USER:-hdc}"
BOARD_SRC="${BOARD_SRC:-/root/board.json}"

ENV_FILE="$APP_DIR/.env"
BOARD_FILE="$APP_DIR/config/board.json"
DEPLOY_DIR="$APP_DIR/deploy"

step() { printf '\n==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
fail() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}
as_user() { sudo -u "$DEPLOY_USER" -H "$@"; }
compose() { (cd "$DEPLOY_DIR" && docker compose "$@"); }

# --- Checks -------------------------------------------------------------------

[ "$(id -u)" -eq 0 ] || fail "Run this as root (ssh root@<server>, then: bash setup-test-site.sh)."
command -v docker >/dev/null || fail "Docker isn't installed. Run bootstrap-server.sh first."
id "$DEPLOY_USER" >/dev/null 2>&1 || fail "User $DEPLOY_USER doesn't exist. Run bootstrap-server.sh first."
[[ "$SITE" =~ ^[a-z0-9.-]+$ ]] || fail "SITE must be a plain host name, like demo.homedeliveryclaims.com."
case "$SITE" in
  homedeliveryclaims.com | www.homedeliveryclaims.com)
    fail "This script is for the test site only; the live site follows docs/GO-LIVE.md step 8." ;;
esac

echo "Setting up the test site https://$SITE (demo mode)."

# --- 1. Code ----------------------------------------------------------------------

step "1/7 Getting the latest code"
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$ROOT_DIR"
if [ -d "$ROOT_DIR/.git" ]; then
  as_user git -C "$ROOT_DIR" fetch --quiet origin "$BRANCH"
  as_user git -C "$ROOT_DIR" checkout --quiet "$BRANCH"
  as_user git -C "$ROOT_DIR" merge --quiet --ff-only "origin/$BRANCH" ||
    fail "Couldn't update the code cleanly. Was a file in $ROOT_DIR edited by hand? 'git -C $ROOT_DIR status' shows which."
else
  if ! as_user git clone --quiet --branch "$BRANCH" "$REPO_URL" "$ROOT_DIR"; then
    fail "Couldn't download the code. If the GitHub repository is private now, add this server's deploy key (docs/GO-LIVE.md step 4) and set REPO_URL to the git@github.com:... address."
  fi
fi
note "Code: $(as_user git -C "$ROOT_DIR" log -1 --format='%h %s')"

# --- 2. Board settings ------------------------------------------------------------

step "2/7 Board settings (config/board.json)"
if [ -f "$BOARD_FILE" ]; then
  note "Already in place; kept as it is."
else
  [ -f "$BOARD_SRC" ] || fail "Copy board.json to $BOARD_SRC first. From PowerShell on your computer:
    scp \$env:USERPROFILE\\Downloads\\board.json root@<server>:$BOARD_SRC"
  python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$BOARD_SRC" || fail "$BOARD_SRC isn't valid JSON."
  install -m 640 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$BOARD_SRC" "$BOARD_FILE"
  note "Copied $BOARD_SRC to $BOARD_FILE."
fi

# --- 3. Settings (.env) -------------------------------------------------------------

step "3/7 Settings (.env)"
if [ -f "$ENV_FILE" ]; then
  note "Already in place; kept as it is. (Edit it with: nano $ENV_FILE)"
else
  echo "    Paste your Monday API token (monday.com > your picture > Developers > My access tokens)."
  echo "    It isn't shown as you paste. Press Enter when done."
  read -rsp "    Monday API token: " MONDAY_TOKEN
  echo
  [ -n "$MONDAY_TOKEN" ] || fail "No token entered."
  umask 077
  cat >"$ENV_FILE" <<EOF
# Test site settings, written by setup-test-site.sh. Never commit this file.
PUBLIC_BASE_URL=https://$SITE
LOG_LEVEL=info

# Demo mode: nothing is emailed or texted; messages are recorded and shown on the
# site and in /admin. It refuses to run on the main domain.
DEMO_MODE=true

APP_SECRET=$(openssl rand -base64 48 | tr -d '\n')
WEBHOOK_SECRET=$(openssl rand -hex 24)

ADMIN_USER=admin
ADMIN_PASSWORD_HASH=''

MONDAY_API_TOKEN=$MONDAY_TOKEN
MONDAY_API_VERSION=2026-10
# A placeholder while the system runs on a person's Monday login instead of its
# own integration user (docs/SETUP.md): that person's "To claimant:" updates
# still reach claimants. The setup check reports this one problem; that's expected.
MONDAY_INTEGRATION_USER_ID=1

# HighLevel isn't connected yet: demo mode stands in for it.
HIGHLEVEL_API_TOKEN=
HIGHLEVEL_LOCATION_ID=
HIGHLEVEL_EMAIL_FROM=
HIGHLEVEL_SETTLEMENT_TEMPLATE_ID=
HIGHLEVEL_USER_ID=
SMS_ENABLED=false
EOF
  unset MONDAY_TOKEN
  chown "$DEPLOY_USER:$DEPLOY_USER" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  note "Written, with fresh secrets. Only $DEPLOY_USER and root can read it."
fi

# --- 4. Caddy for the test address ----------------------------------------------------

step "4/7 HTTPS for $SITE"
# The repository's Caddyfile serves the main domain. The test site uses a copy
# with its own address, mounted by an override file. Both files are left out of
# git (not committed), so updating the code never conflicts with them.
SERVER_IP="$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
DNS_IP="$(dig +short A "$SITE" | tail -n1)"
# www.<site> redirects to <site>, like www does on the live site. Caddy needs a
# certificate for it too, so it's only served once its DNS points here; until
# then asking for one would just fail over and over.
WWW_SITE="www.$SITE"
WWW_IP="$(dig +short A "$WWW_SITE" | tail -n1)"
SERVE_WWW=no
if [[ "$SITE" != www.* ]] && [ -n "$SERVER_IP" ] && [ "$WWW_IP" = "$SERVER_IP" ]; then
  SERVE_WWW=yes
  WWW_SED=(-e "s/^www\\.homedeliveryclaims\\.com {/$WWW_SITE {/"
    -e "s#redir https://homedeliveryclaims\\.com{uri}#redir https://$SITE{uri}#")
else
  WWW_SED=(-e '/^www\.homedeliveryclaims\.com {/,/^}/d')
fi
sed -e "s/^homedeliveryclaims\\.com {/$SITE {/" "${WWW_SED[@]}" \
  "$DEPLOY_DIR/Caddyfile" >"$DEPLOY_DIR/Caddyfile.test"
grep -q "^$SITE {" "$DEPLOY_DIR/Caddyfile.test" || fail "Couldn't set the site address in Caddyfile.test."
if [ "$SERVE_WWW" = yes ]; then
  grep -q "^$WWW_SITE {" "$DEPLOY_DIR/Caddyfile.test" &&
    grep -qF "redir https://$SITE{uri}" "$DEPLOY_DIR/Caddyfile.test" ||
    fail "Couldn't set up the $WWW_SITE redirect in Caddyfile.test."
fi
cat >"$DEPLOY_DIR/docker-compose.override.yml" <<'EOF'
# Written by setup-test-site.sh: the test site's Caddy config.
services:
  caddy:
    volumes:
      - ./Caddyfile.test:/etc/caddy/Caddyfile:ro
EOF
chown "$DEPLOY_USER:$DEPLOY_USER" "$DEPLOY_DIR/Caddyfile.test" "$DEPLOY_DIR/docker-compose.override.yml"
note "Caddy will get a certificate for $SITE by itself."
if [ -n "$SERVER_IP" ] && [ "$DNS_IP" != "$SERVER_IP" ]; then
  note "WARNING: $SITE points to '${DNS_IP:-nothing}', not this server ($SERVER_IP)."
  note "Fix the A record in Cloudflare (DNS only, grey cloud), or HTTPS won't work."
fi
if [ "$SERVE_WWW" = yes ]; then
  note "$WWW_SITE will redirect to $SITE (it gets its own certificate too)."
elif [[ "$SITE" != www.* ]]; then
  note "$WWW_SITE isn't served: it points to '${WWW_IP:-nothing}', not this server."
  note "To add it: in Cloudflare add a CNAME named www.${SITE%%.homedeliveryclaims.com}" \
    "with target $SITE, DNS only (grey cloud), then run this script again."
fi

# --- 5. Build -----------------------------------------------------------------------

step "5/7 Building the app (the first time takes a few minutes)"
compose build --pull app
compose pull --quiet caddy

# --- 6. Admin password -----------------------------------------------------------------

step "6/7 Password for the admin page (/admin)"
if grep -q "^ADMIN_PASSWORD_HASH='scrypt" "$ENV_FILE"; then
  note "Already set; kept as it is."
else
  while :; do
    read -rsp "    New admin password (at least 12 characters): " PW1
    echo
    read -rsp "    Same password again: " PW2
    echo
    if [ "$PW1" != "$PW2" ]; then
      echo "    They don't match; try again."
    elif [ "${#PW1}" -lt 12 ]; then
      echo "    Too short; use at least 12 characters."
    else
      break
    fi
  done
  HASH="$(printf '%s' "$PW1" | compose run --rm --no-deps -T app node dist/scripts/hash-password.js)"
  unset PW1 PW2
  [[ "$HASH" == scrypt* ]] || fail "Couldn't make the password hash."
  # Swap the line in place, keeping the file's owner and permissions.
  python3 - "$ENV_FILE" "$HASH" <<'PY'
import sys
path, value = sys.argv[1], sys.argv[2]
lines = open(path).read().splitlines()
out = [f"ADMIN_PASSWORD_HASH='{value}'" if l.startswith("ADMIN_PASSWORD_HASH=") else l for l in lines]
open(path, "w").write("\n".join(out) + "\n")
PY
  unset HASH
  note "Saved. Sign in to https://$SITE/admin as 'admin' with this password."
fi

# --- 7. Start, check, connect Monday --------------------------------------------------------

step "7/7 Starting the site"
compose up -d --remove-orphans
# A Caddy that was already running keeps its old settings; load the new ones.
compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 ||
  compose restart caddy
note "Waiting for the app to report healthy..."
for _ in $(seq 1 30); do
  STATUS="$(docker inspect --format '{{.State.Health.Status}}' "$(compose ps -q app)" 2>/dev/null || echo starting)"
  [ "$STATUS" = healthy ] && break
  sleep 3
done
if [ "$STATUS" != healthy ]; then
  compose logs --tail 40 app
  fail "The app didn't start. The lines above usually name the missing or wrong setting."
fi
note "App is healthy."

note "Waiting for HTTPS on https://$SITE (Caddy gets the certificate on first use)..."
HTTPS_OK=no
for _ in $(seq 1 24); do
  if curl -fsS --max-time 5 "https://$SITE/healthz" >/dev/null 2>&1; then
    HTTPS_OK=yes
    break
  fi
  sleep 5
done
if [ "$HTTPS_OK" = yes ]; then
  note "https://$SITE is up."
  if [ "$SERVE_WWW" = yes ]; then
    WWW_CODE=000
    for _ in $(seq 1 12); do
      WWW_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "https://$WWW_SITE/" 2>/dev/null || true)"
      case "$WWW_CODE" in 301 | 308) break ;; esac
      sleep 5
    done
    case "$WWW_CODE" in
      301 | 308) note "https://$WWW_SITE redirects to https://$SITE." ;;
      *) note "https://$WWW_SITE isn't answering yet; Caddy may still be getting its certificate." ;;
    esac
  fi
  echo
  echo "    Checking the Monday board setup (one known problem is expected: the integration user):"
  compose exec -T app node dist/scripts/monday-setup.js check || true
  echo
  echo "    Connecting the Monday board to the test site (webhooks):"
  # The script first checks it can reach the site itself; from inside Docker that
  # can fail even though the site is up (checked just above), so retry without it.
  compose exec -T app node dist/scripts/monday-setup.js webhooks ||
    compose exec -T app node dist/scripts/monday-setup.js webhooks --skip-preflight
else
  note "HTTPS isn't answering yet (DNS can take a few minutes). Run this script again shortly;"
  note "it will then connect the Monday board. Caddy's messages: cd $DEPLOY_DIR && docker compose logs caddy"
fi

step "Done"
cat <<EOF
Test site:    https://$SITE
Admin page:   https://$SITE/admin   (user: admin)
Update later: bash $(realpath "$0")   (gets the latest code and restarts)
App logs:     cd $DEPLOY_DIR && docker compose logs --tail 100 app
EOF
