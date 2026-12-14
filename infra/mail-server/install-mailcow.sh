#!/usr/bin/env bash
# Installs Mailcow (open-source mail server, GPLv3) for topsuppliesonline.com.
#
#   sudo bash install-mailcow.sh --check   # only checks the server, changes nothing
#   sudo bash install-mailcow.sh           # checks, then installs and starts Mailcow
#
# What it does: checks the server, downloads Mailcow from GitHub into /opt/mailcow-dockerized,
# runs Mailcow's own generate_config.sh with the answers filled in, and starts it with docker compose.
# The domain, mailboxes and DKIM key are then created in the Mailcow web interface (see README.md).
#
# Optional settings (environment variables):
#   MAIL_DOMAIN  the domain people write to           (default: topsuppliesonline.com)
#   MAIL_HOST    the name of this mail server         (default: mail.<MAIL_DOMAIN>)
#   TIMEZONE     server time zone                     (default: America/New_York)
#   SKIP_CLAMD   y = no antivirus scan (saves ~1.5 GB RAM), n = keep it (default: decided from RAM)
#   INSTALL_DIR  where Mailcow goes                   (default: /opt/mailcow-dockerized)
#   IGNORE_CHECKS=1  install even if a check fails (not recommended)

set -euo pipefail
umask 0022 # Mailcow needs this

MAIL_DOMAIN="${MAIL_DOMAIN:-topsuppliesonline.com}"
MAIL_HOST="${MAIL_HOST:-mail.${MAIL_DOMAIN}}"
TIMEZONE="${TIMEZONE:-America/New_York}"
INSTALL_DIR="${INSTALL_DIR:-/opt/mailcow-dockerized}"
IGNORE_CHECKS="${IGNORE_CHECKS:-0}"
CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*"; problems=$((problems + 1)); }
problems=0

echo "Mail server: ${MAIL_HOST} (mail for @${MAIL_DOMAIN})"

if [ "$(id -u)" -ne 0 ]; then
  echo "Please run as root: sudo bash install-mailcow.sh" >&2
  exit 1
fi

if [ -d "${INSTALL_DIR}/.git" ]; then
  echo "Mailcow is already installed in ${INSTALL_DIR}."
  echo "To update it:  cd ${INSTALL_DIR} && ./update.sh"
  exit 0
fi

echo
echo "Checking this server ..."

# --- tools -----------------------------------------------------------------
missing=()
for bin in git curl openssl jq awk sha1sum docker; do
  command -v "$bin" >/dev/null 2>&1 || missing+=("$bin")
done
if [ "${#missing[@]}" -eq 0 ]; then
  ok "required tools found"
else
  fail "missing: ${missing[*]}  (Debian/Ubuntu: apt-get install -y git curl openssl jq gawk coreutils; Docker: https://docs.docker.com/engine/install/)"
fi

# --- docker ----------------------------------------------------------------
if command -v docker >/dev/null 2>&1; then
  docker_version="$(docker version --format '{{.Server.Version}}' 2>/dev/null || true)"
  if [ -z "$docker_version" ]; then
    fail "Docker is installed but not running"
  elif [ "${docker_version%%.*}" -ge 24 ] 2>/dev/null; then
    ok "Docker ${docker_version}"
  else
    fail "Docker ${docker_version} is too old (Mailcow needs 24 or newer)"
  fi
  if docker compose version >/dev/null 2>&1; then
    ok "docker compose found"
  else
    fail "the 'docker compose' plugin (v2) is missing"
  fi
fi

# --- memory and disk -------------------------------------------------------
ram_mb="$(awk '/MemTotal/ {printf "%d", $2 / 1024}' /proc/meminfo)"
clamav_default=y
if [ "$ram_mb" -ge 5500 ]; then
  ok "memory ${ram_mb} MB"
  clamav_default=n
elif [ "$ram_mb" -ge 3500 ]; then
  warn "memory ${ram_mb} MB is enough, but the antivirus (ClamAV) will be switched off to avoid running out of memory"
else
  fail "memory ${ram_mb} MB is too small (about 4 GB or more is needed)"
fi
SKIP_CLAMD="${SKIP_CLAMD:-$clamav_default}"

disk_mb="$(df -Pm "$(dirname "$INSTALL_DIR")" 2>/dev/null | awk 'NR==2 {print $4}')"
if [ -n "$disk_mb" ] && [ "$disk_mb" -lt 20480 ]; then
  fail "only $((disk_mb / 1024)) GB of free disk space (need at least 20 GB, more for mailboxes)"
else
  ok "disk space"
fi

# --- ports that must be free ----------------------------------------------
if command -v ss >/dev/null 2>&1; then
  busy=()
  for port in 25 80 110 143 443 465 587 993 995 4190; do
    if ss -ltnH "sport = :${port}" 2>/dev/null | grep -q .; then busy+=("$port"); fi
  done
  if [ "${#busy[@]}" -eq 0 ]; then
    ok "mail and web ports are free"
  else
    fail "these ports are already used by another program: ${busy[*]} (stop it, e.g. apache2, nginx or postfix)"
  fi
fi

# --- DNS -------------------------------------------------------------------
public_ip="$(curl -4 -fsS --max-time 10 https://api.ipify.org 2>/dev/null || true)"
dns_ip="$(getent ahostsv4 "$MAIL_HOST" 2>/dev/null | awk 'NR==1 {print $1}' || true)"
if [ -z "$public_ip" ]; then
  warn "could not detect this server's public IP address"
elif [ -z "$dns_ip" ]; then
  fail "no DNS A record for ${MAIL_HOST} yet. Add:  ${MAIL_HOST}  A  ${public_ip}  (new records can take a few minutes)"
elif [ "$dns_ip" != "$public_ip" ]; then
  fail "${MAIL_HOST} points to ${dns_ip}, but this server is ${public_ip}"
else
  ok "${MAIL_HOST} points to this server (${public_ip})"
  ptr="$(getent hosts "$public_ip" 2>/dev/null | awk 'NR==1 {print $2}' || true)"
  if [ "$ptr" = "$MAIL_HOST" ]; then
    ok "reverse DNS (PTR) is ${ptr}"
  else
    warn "reverse DNS of ${public_ip} is '${ptr:-not set}', it should be ${MAIL_HOST} (set it in your server provider's panel; Gmail and others reject mail without it)"
  fi
fi

# --- outgoing port 25 ------------------------------------------------------
if timeout 10 bash -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
  ok "outgoing port 25 is open (needed to send mail)"
else
  warn "outgoing port 25 looks blocked by the provider: you could receive mail but not send it directly. Ask the provider to unblock it, or send through a relay (see README.md)"
fi

echo
if [ "$problems" -gt 0 ]; then
  if [ "$IGNORE_CHECKS" = "1" ] && [ "$CHECK_ONLY" -eq 0 ]; then
    warn "${problems} check(s) failed, continuing because IGNORE_CHECKS=1"
  else
    echo "Fix the items marked ✗ above, then run this script again." >&2
    exit 1
  fi
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "All checks passed. Run without --check to install."
  exit 0
fi

# --- install ---------------------------------------------------------------
echo "Installing Mailcow into ${INSTALL_DIR} (antivirus: $([ "$SKIP_CLAMD" = "y" ] && echo off || echo on)) ..."
git clone https://github.com/mailcow/mailcow-dockerized "$INSTALL_DIR"
cd "$INSTALL_DIR"

# Mailcow's own config generator, with every question answered.
# If it asks about IPv6 / Docker's daemon.json, press Enter to accept the default.
MAILCOW_HOSTNAME="$MAIL_HOST" MAILCOW_TZ="$TIMEZONE" MAILCOW_BRANCH=master SKIP_CLAMD="$SKIP_CLAMD" ./generate_config.sh
chmod 600 mailcow.conf

docker compose pull
docker compose up -d

cat <<EOF

Mailcow is starting (the first start takes a few minutes).

  Admin panel : https://${MAIL_HOST}      login: admin / moohoo   <- change this password right away
  Webmail     : https://${MAIL_HOST}/SOGo

Next: add the domain ${MAIL_DOMAIN}, create the info@ mailbox, generate the DKIM key and add the
DNS records Mailcow shows you. All the steps are in README.md.
EOF
