#!/usr/bin/env bash
# Apply stage-4 server-side fixes to an EXISTING file-bot server,
# without re-asking any secret (unlike file-bot-setup.sh):
#   DOMAIN=file.example.com sudo -E bash hooks/file-bot-server-update.sh
# 1. Bot API prune cron: media subdirectories only, never db/session.
# 2. TLS renewal via nginx webroot + deploy reload hook, so renewal
#    never needs port 80 free (standalone silently failed then).
# 3. Copies the current file-gateway.py and restarts the gateway.
# 4. Updates the local Bot API binary to the fast-upload build
#    (v3.9.60: 32 MiB in-flight window, 512 KiB upload parts,
#    8 upload sessions), SHA256-pinned, with backup + rollback.
set -euo pipefail
DOMAIN="${DOMAIN:-}"
[ -n "$DOMAIN" ] || { echo "ERROR: set DOMAIN=file.example.com" >&2; exit 1; }
CERT_FILE="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
[ -f "$CERT_FILE" ] || { echo "ERROR: no certificate for $DOMAIN; run file-bot-setup.sh first." >&2; exit 1; }

# 1. Scoped prune cron.
cat > /etc/cron.daily/muse-file-bot-prune <<'EOF'
#!/bin/sh
for d in documents photos videos animations audio voice video_notes stickers temp; do
  find /var/lib/telegram-bot-api -type d -name "$d" \
    -exec find {} -type f -mtime +1 -delete \; 2>/dev/null || true
done
EOF
chmod 755 /etc/cron.daily/muse-file-bot-prune
echo "Prune cron scoped to Bot API media directories."

# 2. Webroot renewal + reload hook.
ACME_WEBROOT=/var/www/acme
install -d -m 755 "$ACME_WEBROOT/.well-known/acme-challenge"
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh <<'HOOK'
#!/bin/sh
nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh
PORT80_LINE="$(ss -tlnp 2>/dev/null | awk '$4 ~ /:80$/ {print}' | head -1 || true)"
case "$PORT80_LINE" in
  ""|*nginx*)
    cat > /etc/nginx/sites-available/muse-file-bot-acme <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_WEBROOT; }
    location / { return 404; }
}
EOF
    ln -sf /etc/nginx/sites-available/muse-file-bot-acme /etc/nginx/sites-enabled/
    nginx -t
    systemctl reload nginx || systemctl restart nginx
    certbot reconfigure --cert-name "$DOMAIN" --webroot -w "$ACME_WEBROOT" \
      --non-interactive || \
      echo "WARNING: certbot reconfigure failed; check 'certbot renew --dry-run'."
    echo "Renewal moved to webroot; deploy hook reloads nginx."
    ;;
  *)
    echo "WARNING: port 80 is held by a non-nginx service: $PORT80_LINE"
    echo "Webroot renewal cannot answer on :80 until it is freed or"
    echo "proxies /.well-known/acme-challenge/ to $ACME_WEBROOT."
    echo "Deploy reload hook installed anyway."
    ;;
esac
systemctl enable --now certbot.timer >/dev/null 2>&1 || true

# 3. Current gateway (periodic spool retention/cap lives there).
cp "$(dirname "$0")/../bin/file-gateway.py" /usr/local/bin/file-gateway.py
chmod 755 /usr/local/bin/file-gateway.py
systemctl restart muse-file-gateway
# 4. Fast-upload Bot API binary (v3.9.60). Stock TDLib caps in-flight
# upload at 4 MiB / 64 KiB parts / 4 upload sessions on DC2/DC4,
# which throttles large sends to ~1.5-3 MB/s on a high-RTT path
# even on a gigabit server. The pinned build raises the window to
# 32 MiB, uses 512 KiB upload parts and 8 upload sessions.
BOT_API_URL="https://github.com/abolfazlmsr/muse-telegram-skill/releases/download/v3.9.60/telegram-bot-api-ubuntu24.04-x86_64.tar.gz"
BOT_API_SHA256="6f1987a7e91814cc4a2096b2181ad8e4f049984ff226566ae28dbe874e707122"
BOT_API_MARKER=/usr/local/bin/.telegram-bot-api.sha256
if [ "$(uname -m)" = "x86_64" ] && grep -qs '^VERSION_ID="24.04"' /etc/os-release; then
  if [ -f "$BOT_API_MARKER" ] && [ "$(cat "$BOT_API_MARKER")" = "$BOT_API_SHA256" ]; then
    echo "Bot API fast-upload build already installed."
  else
    TMP_TAR="$(mktemp /tmp/telegram-bot-api.XXXXXX.tar.gz)"
    TMP_DIR="$(mktemp -d /tmp/telegram-bot-api.XXXXXX)"
    trap 'rm -rf "$TMP_TAR" "$TMP_DIR"' EXIT
    curl -fsSL --retry 3 -o "$TMP_TAR" "$BOT_API_URL" || {
      echo "ERROR: Bot API download failed; nothing changed." >&2; exit 1; }
    echo "$BOT_API_SHA256  $TMP_TAR" | sha256sum -c - >/dev/null || {
      echo "ERROR: Bot API checksum mismatch; refusing to install." >&2; exit 1; }
    tar -xzf "$TMP_TAR" -C "$TMP_DIR" telegram-bot-api
    chmod 755 "$TMP_DIR/telegram-bot-api"
    "$TMP_DIR/telegram-bot-api" --help >/dev/null 2>&1 || {
      echo "ERROR: new Bot API binary does not run; nothing changed." >&2; exit 1; }
    BACKUP="/usr/local/bin/telegram-bot-api.bak-$(date +%Y%m%d%H%M%S)"
    [ -x /usr/local/bin/telegram-bot-api ] && cp -a /usr/local/bin/telegram-bot-api "$BACKUP"
    install -m 755 "$TMP_DIR/telegram-bot-api" /usr/local/bin/telegram-bot-api
    systemctl restart telegram-bot-api
    sleep 3
    if systemctl is-active --quiet telegram-bot-api; then
      echo "$BOT_API_SHA256" > "$BOT_API_MARKER"
      echo "Bot API fast-upload build installed (backup: $BACKUP)."
    else
      echo "ERROR: Bot API did not stay up; rolling back to $BACKUP." >&2
      install -m 755 "$BACKUP" /usr/local/bin/telegram-bot-api
      systemctl restart telegram-bot-api
      exit 1
    fi
    rm -rf "$TMP_TAR" "$TMP_DIR"; trap - EXIT
  fi
else
  echo "WARNING: fast-upload Bot API prebuilt is Ubuntu 24.04 x86_64 only; skipped."
fi
echo "Done. Verify renewal with: sudo certbot renew --dry-run"
