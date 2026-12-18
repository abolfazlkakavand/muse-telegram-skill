#!/usr/bin/env bash
# Update an EXISTING file-bot server, without re-asking any secret
# (unlike file-bot-setup.sh):
#   DOMAIN=file.example.com sudo -E bash hooks/file-bot-server-update.sh
# 1. Bot API prune cron: media subdirectories only, never db/session.
# 2. TLS renewal via nginx webroot + deploy reload hook, so renewal
#    never needs port 80 free (standalone silently failed then).
# 3. Copies the current file-gateway.py and restarts the gateway.
#
# Stage-2 safety: every replaced file is backed up first under
# /var/backups/muse-file-bot/<timestamp>/, the gateway is
# health-checked after restart, and any failure automatically
# restores the previous version and restarts it. The env file with
# the secrets (/etc/muse-file-bot/env) and the Bot API data/state
# directory are never touched. Manual rollback:
#   sudo bash hooks/file-bot-server-update.sh --rollback [backup-dir]
# Dry run (prints the plan, writes nothing):  DRY_RUN=1 ...
# Optional: CERTBOT_DRY_RUN=1 also runs `certbot renew --dry-run`
# for this cert after the update; its failure rolls back too.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=server-rollback-lib.sh
. "$SCRIPT_DIR/server-rollback-lib.sh"

DOMAIN="${DOMAIN:-}"
GATEWAY_PORT="${GATEWAY_PORT:-2054}"
GATEWAY_SRC="${GATEWAY_SRC:-$SCRIPT_DIR/../bin/file-gateway.py}"
GATEWAY_DST="/usr/local/bin/file-gateway.py"
HEALTH_URL="http://127.0.0.1:$GATEWAY_PORT/health"

restart_gateway() { run systemctl restart muse-file-gateway; }

if [ "${1:-}" = "--rollback" ]; then
  dir="${2:-$ROOT/var/backups/muse-file-bot/latest}"
  [ -e "$dir" ] || die "no backup found at $dir"
  dir="$(cd "$dir" && pwd)"
  log "Rolling back file-bot server from $dir"
  restore_backup "$dir"
  restart_gateway
  health_check "$HEALTH_URL" '"ok": true' || \
    die "gateway still unhealthy after rollback; check journalctl -u muse-file-gateway"
  log "Rollback done."
  exit 0
fi

[ -n "$DOMAIN" ] || die "set DOMAIN=file.example.com"
CERT_FILE="$ROOT/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
[ -f "$CERT_FILE" ] || die "no certificate for $DOMAIN; run file-bot-setup.sh first."
[ -f "$GATEWAY_SRC" ] || die "gateway source not found: $GATEWAY_SRC"
python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' \
  "$GATEWAY_SRC" 2>/dev/null || \
  die "new file-gateway.py does not compile; refusing to install it."

backup_init muse-file-bot
for f in "$GATEWAY_DST" \
         /etc/cron.daily/muse-file-bot-prune \
         /etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh \
         /etc/nginx/sites-available/muse-file-bot-acme \
         /etc/nginx/sites-enabled/muse-file-bot-acme; do
  backup_file "$f"
done
log "Previous version backed up to $BACKUP_DIR"

fail() { rollback_and_die "$BACKUP_DIR" systemctl restart muse-file-gateway -- "$*"; }

# 1. Scoped prune cron.
run install -d -m 755 "$ROOT/etc/cron.daily"
if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT/etc/cron.daily/muse-file-bot-prune" <<'EOF'
#!/bin/sh
for d in documents photos videos animations audio voice video_notes stickers temp; do
  find /var/lib/telegram-bot-api -type d -name "$d" \
    -exec find {} -type f -mtime +1 -delete \; 2>/dev/null || true
done
EOF
chmod 755 "$ROOT/etc/cron.daily/muse-file-bot-prune"
fi
echo "Prune cron scoped to Bot API media directories."

# 2. Webroot renewal + reload hook.
ACME_WEBROOT=/var/www/acme
run install -d -m 755 "$ROOT$ACME_WEBROOT/.well-known/acme-challenge"
run install -d -m 755 "$ROOT/etc/letsencrypt/renewal-hooks/deploy"
if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT/etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh" <<'HOOK'
#!/bin/sh
nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
HOOK
chmod 755 "$ROOT/etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh"
fi
PORT80_LINE="$(ss -tlnp 2>/dev/null | awk '$4 ~ /:80$/ {print}' | head -1 || true)"
case "$PORT80_LINE" in
  ""|*nginx*)
    run install -d -m 755 "$ROOT/etc/nginx/sites-available" \
      "$ROOT/etc/nginx/sites-enabled"
    if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT/etc/nginx/sites-available/muse-file-bot-acme" <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_WEBROOT; }
    location / { return 404; }
}
EOF
    ln -sf "$ROOT/etc/nginx/sites-available/muse-file-bot-acme" \
      "$ROOT/etc/nginx/sites-enabled/"
    fi
    run nginx -t || fail "nginx config test failed"
    run systemctl reload nginx || run systemctl restart nginx || \
      fail "nginx reload/restart failed"
    run certbot reconfigure --cert-name "$DOMAIN" --webroot \
      -w "$ACME_WEBROOT" --non-interactive || \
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
run systemctl enable --now certbot.timer >/dev/null 2>&1 || true

# 3. Current gateway (periodic spool retention/cap lives there).
run install -d -m 755 "$ROOT/usr/local/bin"
run cp "$GATEWAY_SRC" "$ROOT$GATEWAY_DST"
run chmod 755 "$ROOT$GATEWAY_DST"
restart_gateway || fail "gateway restart failed"
health_check "$HEALTH_URL" '"ok": true' || \
  fail "new gateway failed its health check"

if [ "${CERTBOT_DRY_RUN:-0}" = "1" ]; then
  run certbot renew --dry-run --cert-name "$DOMAIN" || \
    fail "certbot renew --dry-run failed"
  echo "Certificate renewal dry-run OK."
fi
echo "Done. Backup of previous version: $BACKUP_DIR"
echo "Verify renewal with: sudo certbot renew --dry-run"
