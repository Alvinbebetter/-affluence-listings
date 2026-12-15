#!/usr/bin/env bash
# One-shot installer for Ubuntu 22.04/24.04 (Azure for Students B1s / B2ats v2, Oracle Always Free, or any VPS).
# Usage (as root, e.g. from cloud-init):
#   curl -fsSL https://raw.githubusercontent.com/Alvinbebetter/-affluence-listings/main/deploy/install.sh | ADMIN_PASSWORD='choose-one' REPO=https://github.com/Alvinbebetter/-affluence-listings.git bash
# Or from an unpacked copy of the code:  sudo ADMIN_PASSWORD='...' bash deploy/install.sh
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
# Azure "Run command" and cloud-init run as root without HOME; npm needs it
export HOME="${HOME:-/root}"
export npm_config_cache=/root/.npm
APP_DIR=/opt/affluence
: "${ADMIN_PASSWORD:?set ADMIN_PASSWORD}"

# Small machines (1 GB RAM, e.g. Azure B1s): add 2 GB swap so builds and WhatsApp sync don't run out of memory
if [ "$(awk '/MemTotal/{print $2}' /proc/meminfo)" -lt 3000000 ] && ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=20 >/dev/null || true
fi
apt-get update -y
apt-get install -y curl ca-certificates gnupg git build-essential debian-keyring debian-archive-keyring apt-transport-https iptables-persistent || \
  apt-get install -y curl ca-certificates gnupg git build-essential

# Node.js 22
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Caddy (automatic HTTPS)
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -y && apt-get install -y caddy
fi

# Oracle's Ubuntu images reject 80/443 in iptables by default
for p in 80 443; do
  iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || { iptables -I INPUT 5 -p tcp --dport $p -m state --state NEW -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport $p -j ACCEPT; } || true
done
command -v netfilter-persistent >/dev/null && netfilter-persistent save || true

# Code
id affluence >/dev/null 2>&1 || useradd -r -m -d "$APP_DIR" -s /usr/sbin/nologin affluence
if [ -n "${REPO:-}" ]; then
  if [ -d "$APP_DIR/app/.git" ]; then git -C "$APP_DIR/app" pull --ff-only; else rm -rf "$APP_DIR/app"; git clone --depth 1 "$REPO" "$APP_DIR/app"; fi
else
  SRC="$(cd "$(dirname "$0")/.." && pwd)"; mkdir -p "$APP_DIR/app"; cp -r "$SRC"/{src,public,deploy,package.json,package-lock.json} "$APP_DIR/app/"
fi
cd "$APP_DIR/app"
npm ci --omit=dev --no-audit --no-fund
mkdir -p "$APP_DIR/data"

MEM_KB=$(awk '/MemTotal/{print $2}' /proc/meminfo)
if [ "$MEM_KB" -lt 3000000 ]; then MEM_MAX=650M; else MEM_MAX=900M; fi

# Address: own domain if DOMAIN is set, otherwise <ip>.sslip.io (free, works with HTTPS)
if [ -z "${DOMAIN:-}" ]; then
  IP=$(curl -fsS https://api.ipify.org)
  DOMAIN="${IP//./-}.sslip.io"
fi
if [ ! -f "$APP_DIR/app/.env" ]; then
  cat > "$APP_DIR/app/.env" <<ENV
PUBLIC_URL=https://$DOMAIN
ADMIN_PASSWORD=$ADMIN_PASSWORD
SESSION_SECRET=$(openssl rand -hex 24)
DATA_DIR=$APP_DIR/data
PORT=3000
TZ=Asia/Kuching
ENV
fi
chown -R affluence:affluence "$APP_DIR"
chmod 600 "$APP_DIR/app/.env"

cat > /etc/systemd/system/affluence.service <<UNIT
[Unit]
Description=Affluence listings
After=network-online.target
Wants=network-online.target
[Service]
User=affluence
WorkingDirectory=$APP_DIR/app
Environment=TZ=Asia/Kuching
ExecStart=/usr/bin/node src/index.js
Restart=always
RestartSec=5
MemoryMax=$MEM_MAX
[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/caddy/Caddyfile <<CADDY
$DOMAIN {
  encode zstd gzip
  reverse_proxy 127.0.0.1:3000
}
CADDY

# Nightly backup of the database and WhatsApp session (keeps 14 days)
cat > /etc/cron.daily/affluence-backup <<'BK'
#!/bin/sh
D=/opt/affluence/backups; mkdir -p $D
sqlite3 /opt/affluence/data/listings.db ".backup $D/listings-$(date +%F).db" 2>/dev/null || cp /opt/affluence/data/listings.db $D/listings-$(date +%F).db
find $D -name 'listings-*.db' -mtime +14 -delete
BK
chmod +x /etc/cron.daily/affluence-backup
apt-get install -y sqlite3 || true

systemctl daemon-reload
systemctl enable --now affluence
systemctl restart caddy
echo "DONE: https://$DOMAIN  (admin: https://$DOMAIN/admin)"
