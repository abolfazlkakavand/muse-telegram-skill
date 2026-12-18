#!/usr/bin/env bash
# Single-command browser-relay installer, on par with
# file-bot-setup.sh (precheck, hidden secret, backup + automatic
# rollback). Run ON the browser server as root/sudo, from the
# cloned repo:
#   DOMAIN=browser.example.com PORT=2053 \
#     sudo -E bash connectors/telegram/hooks/browser-relay-setup.sh
# PORT is the public HTTPS port (default 2053; 443/8443 also fine).
# Open it AND port 80 in the provider panel firewall first (80 is
# needed for the TLS certificate). The Cloudflare record must be
# DNS-only while the first certificate is issued, then Proxied.
#
# What it does, in order: precheck (port, DNS, port owners, node,
# chrome) BEFORE any change or prompt; packages (nginx, certbot,
# xvfb, fonts; Node 22 / Chrome are checked and reported, install
# steps stay in docs/server-browser-setup.md because their apt
# sources differ per image); certificate via nginx webroot (never
# standalone, so renewal never needs port 80 free) + deploy hook
# that refreshes the relay's cert copy and restarts it; relay
# secret typed HIDDEN (empty = generate one and print it once);
# systemd unit; restart; /health check. Every replaced file is
# backed up under /var/backups/muse-browser-relay/<timestamp>/
# first, and any failure after changes begin restores the previous
# unit/env/hook and restarts. An existing relay secret is always
# preserved — rerunning never re-asks or overwrites it. The Chrome
# profile (logins) is never touched.
# Manual rollback:
#   sudo bash connectors/telegram/hooks/browser-relay-setup.sh --rollback [dir]
# Dry run: DRY_RUN=1 ... (precheck + plan, writes nothing)
# Panel secret + egress firewall stay a separate step:
# hooks/browser-relay-hardening.sh (see the setup guide).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=server-rollback-lib.sh
. "$SCRIPT_DIR/server-rollback-lib.sh"

DOMAIN="${DOMAIN:-}"
PORT="${PORT:-2053}"
RELAY_USER="${RELAY_USER:-${SUDO_USER:-$(id -un)}}"
CHROME_TIMEZONE="${CHROME_TIMEZONE:-America/New_York}"
RELAY_DIR="${RELAY_DIR:-$SCRIPT_DIR/../server-relay}"
RELAY_DIR="$(cd "$RELAY_DIR" && pwd)"
UNIT="/etc/systemd/system/muse-browser-relay.service"
ENV_FILE="/etc/muse-browser-relay.env"
HOOK="/etc/letsencrypt/renewal-hooks/deploy/browser-relay.sh"
ACME_SITE="/etc/nginx/sites-available/muse-browser-relay-acme"
ACME_LINK="/etc/nginx/sites-enabled/muse-browser-relay-acme"
CERT_DIR="/etc/ssl/browser-relay"
HEALTH_URL="https://127.0.0.1:$PORT/health"

restart_relay() { run systemctl restart muse-browser-relay; }

if [ "${1:-}" = "--rollback" ]; then
  dir="${2:-$ROOT/var/backups/muse-browser-relay/latest}"
  [ -e "$dir" ] || die "no backup found at $dir"
  dir="$(cd "$dir" && pwd)"
  log "Rolling back browser relay from $dir"
  restore_backup "$dir"
  run systemctl daemon-reload
  restart_relay
  health_check "$HEALTH_URL" '"ok":true' -k || \
    health_check "$HEALTH_URL" '"ok": true' -k || \
    die "relay still unhealthy after rollback; check journalctl -u muse-browser-relay"
  log "Rollback done."
  exit 0
fi

# --- Precheck: fail clearly BEFORE prompts and changes. ---
[ -n "$DOMAIN" ] || die "set DOMAIN=browser.example.com"
case "$PORT" in
  ''|*[!0-9]*) die "PORT must be a number, got '$PORT'." ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "PORT $PORT is out of range."
case "$PORT" in
  80|9222) die "PORT $PORT conflicts with certbot/Chrome CDP; pick another (e.g. 2053, 8443 or 443)." ;;
esac
[ -f "$RELAY_DIR/server.js" ] || die "relay code not found in $RELAY_DIR; run from the cloned repo."
echo "Precheck: domain=$DOMAIN public HTTPS port=$PORT relay user=$RELAY_USER"

if [ "${MUSE_SKIP_DNS:-0}" != "1" ]; then
  DNS_IPS="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true)"
  [ -n "$DNS_IPS" ] || die "DNS for $DOMAIN does not resolve yet. Add the A record (DNS-only for first issuance) and wait, then rerun."
  PUBLIC_IP="$(curl -fsS --max-time 10 https://ifconfig.me 2>/dev/null || true)"
  if [ -n "$PUBLIC_IP" ]; then
    echo "$DNS_IPS" | grep -qx "$PUBLIC_IP" || \
      die "DNS for $DOMAIN points to $(echo "$DNS_IPS" | tr '\n' ' ') but this server's public IP is $PUBLIC_IP. Set the record DNS-only (grey cloud) for issuance, then rerun."
    echo "Precheck: DNS $DOMAIN -> $PUBLIC_IP OK"
  else
    echo "Precheck: WARNING could not detect public IP; DNS resolves to $(echo "$DNS_IPS" | tr '\n' ' ')"
  fi
fi

port_owner() { ss -tlnp 2>/dev/null | awk -v p=":$1" '$4 ~ p"$" {print}' | head -1; }
CERT_FILE="$ROOT/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
PORT80_LINE="$(port_owner 80 || true)"
ACME_NGINX=1
if [ -n "$PORT80_LINE" ]; then
  case "$PORT80_LINE" in
    *nginx*) ;;
    *) ACME_NGINX=0 ;;
  esac
fi
if [ "$ACME_NGINX" != "1" ] && [ ! -f "$CERT_FILE" ]; then
  die "port 80 is held by a non-nginx service ($PORT80_LINE) and no certificate exists for $DOMAIN; free port 80 (temporarily stop x-ui/xray) and rerun."
fi
line="$(port_owner "$PORT" || true)"
if [ -n "$line" ]; then
  case "$line" in
    *node*) echo "Precheck: port $PORT already held by node (rerun of this setup)" ;;
    *) die "Port $PORT is already in use: $line — free it or pick another PORT, then rerun." ;;
  esac
fi
echo "Precheck: needed ports free (panel firewall must also allow 80 and $PORT)"

NODE_MAJOR="$(node --version 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || true)"
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "Node.js not found; install Node 22 first (docs/server-browser-setup.md step 2), then rerun." ;;
esac
[ "$NODE_MAJOR" -ge 22 ] || \
  die "Node $NODE_MAJOR is too old; the relay needs Node 22+ (docs/server-browser-setup.md step 2)."
command -v google-chrome >/dev/null 2>&1 || \
  die "google-chrome not found; install Chrome first (docs/server-browser-setup.md step 1), then rerun."
echo "Precheck: node $(node --version), $(google-chrome --version 2>/dev/null || echo chrome) OK"

# Existing secret? Preserve it: never re-ask, never overwrite.
EXISTING_SECRET=""
if [ -f "$ROOT$ENV_FILE" ]; then
  EXISTING_SECRET="$(sed -n 's/^RELAY_SECRET=//p' "$ROOT$ENV_FILE" | head -1)"
fi

# --- Backup everything we may replace, before changing anything. ---
backup_init muse-browser-relay
for f in "$UNIT" "$ENV_FILE" "$HOOK" "$ACME_SITE" "$ACME_LINK" \
         "$CERT_DIR/fullchain.pem" "$CERT_DIR/privkey.pem"; do
  backup_file "$f"
done
log "Previous state backed up to $BACKUP_DIR"
fail() {
  rollback_and_die "$BACKUP_DIR" systemctl restart muse-browser-relay -- "$*"
}

# --- Packages (skippable in test environments). ---
if [ "${MUSE_SKIP_PACKAGES:-0}" != "1" ]; then
  run apt-get update
  run apt-get install -y nginx certbot xvfb curl iproute2 ca-certificates \
    fonts-dejavu-core fonts-dejavu-mono fonts-liberation fonts-noto-core \
    fonts-noto-color-emoji fonts-noto-mono fonts-ubuntu \
    fonts-freefont-ttf fonts-opensymbol fonts-urw-base35
  run ufw allow 80/tcp || true
  run ufw allow "$PORT"/tcp || true
fi

# --- Certificate via nginx webroot + deploy hook (file-server parity).
ACME_WEBROOT=/var/www/acme
run install -d -m 755 "$ROOT$ACME_WEBROOT/.well-known/acme-challenge"
run install -d -m 755 "$ROOT/etc/letsencrypt/renewal-hooks/deploy" \
  "$ROOT$CERT_DIR" "$ROOT/etc/nginx/sites-available" \
  "$ROOT/etc/nginx/sites-enabled"
if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT$HOOK" <<EOF
#!/bin/sh
# After every successful renewal, refresh the relay's cert copy
# (the relay user cannot read the root-only letsencrypt files)
# and restart the relay so it serves the new certificate.
cp /etc/letsencrypt/live/$DOMAIN/fullchain.pem $CERT_DIR/
cp /etc/letsencrypt/live/$DOMAIN/privkey.pem $CERT_DIR/
chown -R $RELAY_USER $CERT_DIR
chmod 600 $CERT_DIR/privkey.pem
systemctl restart muse-browser-relay
EOF
chmod 755 "$ROOT$HOOK"
fi
if [ "$ACME_NGINX" = "1" ]; then
  if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT$ACME_SITE" <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_WEBROOT; }
    location / { return 404; }
}
EOF
  ln -sf "$ROOT$ACME_SITE" "$ROOT$ACME_LINK"
  fi
  run nginx -t >/dev/null 2>&1 || fail "nginx config test failed with the ACME site"
  run systemctl enable nginx >/dev/null 2>&1 || true
  run systemctl restart nginx || fail "nginx restart failed"
  if [ ! -f "$CERT_FILE" ]; then
    run certbot certonly --webroot -w "$ACME_WEBROOT" -d "$DOMAIN" \
      --non-interactive --agree-tos --register-unsafely-without-email || \
      fail "certificate failed for $DOMAIN (DNS-only A record here? port 80 open in panel firewall?)"
  else
    # Existing cert (maybe issued standalone): move renewal to
    # webroot so it never needs a free port 80 again.
    run certbot reconfigure --cert-name "$DOMAIN" --webroot \
      -w "$ACME_WEBROOT" --non-interactive >/dev/null 2>&1 || \
      echo "WARNING: could not reconfigure renewal to webroot; check 'certbot renew --dry-run'."
  fi
else
  echo "WARNING: port 80 is held by a non-nginx service: $PORT80_LINE"
  echo "Webroot renewal cannot answer on :80 until it is freed or"
  echo "proxies /.well-known/acme-challenge/ to $ACME_WEBROOT."
  echo "Deploy hook installed anyway; existing certificate is used."
fi
run systemctl enable --now certbot.timer >/dev/null 2>&1 || true
if [ "$DRY_RUN" != "1" ]; then
  [ -f "$CERT_FILE" ] || fail "certificate files missing for $DOMAIN after certbot"
  cp "$ROOT/etc/letsencrypt/live/$DOMAIN/fullchain.pem" "$ROOT$CERT_DIR/"
  cp "$ROOT/etc/letsencrypt/live/$DOMAIN/privkey.pem" "$ROOT$CERT_DIR/"
  chown -R "$RELAY_USER" "$ROOT$CERT_DIR" 2>/dev/null || true
  chmod 600 "$ROOT$CERT_DIR/privkey.pem"
fi
echo "Certificate OK for $DOMAIN (webroot renewal + deploy hook)"

# --- Secret: hidden input, existing one preserved. ---
if [ -n "$EXISTING_SECRET" ]; then
  echo "Existing relay secret preserved (not re-asked)."
elif [ "$DRY_RUN" = "1" ]; then
  echo "DRY-RUN: would ask for the relay secret with hidden input (empty = generate)"
else
  echo "Note: the relay secret is typed HIDDEN — nothing appears on"
  echo "screen. Press Enter alone to generate a fresh one (printed once)."
  read -rsp "relay secret (empty = generate): " RELAY_SECRET; echo
  if [ -z "$RELAY_SECRET" ]; then
    RELAY_SECRET="$(openssl rand -hex 32)"
    echo "Generated relay secret (save it, paste it to Muse once):"
    echo "$RELAY_SECRET"
  fi
  run install -d -m 755 "$ROOT/etc"
  # Preserve any other keys already in the env file (hardening adds
  # TELEGRAM_INITDATA_SECRET_HEX / TELEGRAM_OWNER_ID there).
  if [ -f "$ROOT$ENV_FILE" ]; then
    grep -v '^RELAY_SECRET=' "$ROOT$ENV_FILE" > "$ROOT$ENV_FILE.tmp" || true
    mv "$ROOT$ENV_FILE.tmp" "$ROOT$ENV_FILE"
  fi
  printf 'RELAY_SECRET=%s\n' "$RELAY_SECRET" >> "$ROOT$ENV_FILE"
  unset RELAY_SECRET
fi
if [ "$DRY_RUN" != "1" ] && [ -f "$ROOT$ENV_FILE" ]; then
  chown root:root "$ROOT$ENV_FILE" 2>/dev/null || true
  chmod 600 "$ROOT$ENV_FILE"
fi

# --- Relay dependencies + systemd unit. ---
if [ "${MUSE_SKIP_NPM:-0}" != "1" ]; then
  (cd "$RELAY_DIR" && run npm ci) || fail "npm ci failed in $RELAY_DIR"
fi
PUBLIC_URL="https://$DOMAIN"
[ "$PORT" = "443" ] || PUBLIC_URL="https://$DOMAIN:$PORT"
run install -d -m 755 "$ROOT/etc/systemd/system"
if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT$UNIT" <<EOF
[Unit]
Description=Muse Telegram live browser relay
After=network.target

[Service]
Type=simple
User=$RELAY_USER
WorkingDirectory=$RELAY_DIR
Environment=RELAY_HOST=0.0.0.0
Environment=RELAY_PORT=$PORT
Environment=RELAY_PUBLIC_URL=$PUBLIC_URL
EnvironmentFile=$ENV_FILE
Environment=RELAY_TLS_CERT=$CERT_DIR/fullchain.pem
Environment=RELAY_TLS_KEY=$CERT_DIR/privkey.pem
Environment=CHROME_BIN=google-chrome
Environment=CHROME_TIMEZONE=$CHROME_TIMEZONE
ExecStart=$(command -v node) server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
fi
run systemctl daemon-reload || fail "systemctl daemon-reload failed"
run systemctl enable --now muse-browser-relay || fail "relay enable/start failed"
restart_relay || fail "relay restart failed"
health_check "$HEALTH_URL" '"ok":true' -k || \
  health_check "$HEALTH_URL" '"ok": true' -k || \
  fail "relay failed its health check"

if [ "${CERTBOT_DRY_RUN:-0}" = "1" ]; then
  run certbot renew --dry-run --cert-name "$DOMAIN" || \
    fail "certbot renew --dry-run failed"
  echo "Certificate renewal dry-run OK."
fi
echo "Done. Health: curl -sk $HEALTH_URL"
echo "Backup of previous state: $BACKUP_DIR"
echo "Next: set the Cloudflare record back to Proxied (orange cloud),"
echo "connect the skill (setup guide step 8), then run the hardening"
echo "step (hooks/browser-relay-hardening.sh)."
