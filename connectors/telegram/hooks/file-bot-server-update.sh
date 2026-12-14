#!/usr/bin/env bash
# Apply stage-4 server-side fixes to an EXISTING file-bot server,
# without re-asking any secret (unlike file-bot-setup.sh):
#   DOMAIN=file.example.com sudo -E bash hooks/file-bot-server-update.sh
# 1. Bot API prune cron: media subdirectories only, never db/session.
# 2. TLS renewal via nginx webroot + deploy reload hook, so renewal
#    never needs port 80 free (standalone silently failed then).
# 3. Copies the current file-gateway.py and restarts the gateway.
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
echo "Done. Verify renewal with: sudo certbot renew --dry-run"
