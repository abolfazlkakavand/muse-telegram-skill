#!/usr/bin/env bash
# Update an EXISTING browser-relay server with backup + automatic
# rollback (language-exec stage 2):
#   sudo bash connectors/telegram/hooks/browser-relay-update.sh
# Records the current git commit, backs up the unit/env/deploy
# hook/cert copy under /var/backups/muse-browser-relay-update/
# <timestamp>/, pulls the new code (fast-forward only), runs
# `npm ci`, verifies the prebuilt JS artifact against
# ARTIFACT.sha256 (stage 13; no compiler on this server),
# restarts the relay and health-checks /health. Any
# failure restores the previous commit + files, reinstalls
# dependencies, restarts, and exits nonzero. The relay secret, the
# panel HMAC secret and the Chrome profile (logins) are preserved.
# Manual rollback:
#   sudo bash connectors/telegram/hooks/browser-relay-update.sh --rollback [dir]
# Dry run: DRY_RUN=1 ... (prints the plan, writes nothing)
# PORT must match the installed relay (default 2053) for the
# health check; it is read from the unit when not given.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=server-rollback-lib.sh
. "$SCRIPT_DIR/server-rollback-lib.sh"

REPO_DIR="${REPO_DIR:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
RELAY_DIR="${RELAY_DIR:-$REPO_DIR/connectors/telegram/server-relay}"
UNIT="/etc/systemd/system/muse-browser-relay.service"
ENV_FILE="/etc/muse-browser-relay.env"
HOOK="/etc/letsencrypt/renewal-hooks/deploy/browser-relay.sh"
CERT_DIR="/etc/ssl/browser-relay"
PORT="${PORT:-}"
if [ -z "$PORT" ] && [ -f "$ROOT$UNIT" ]; then
  PORT="$(sed -n 's/.*RELAY_PORT=\([0-9]*\).*/\1/p' "$ROOT$UNIT" | head -1)"
fi
PORT="${PORT:-2053}"
HEALTH_URL="https://127.0.0.1:$PORT/health"

restart_relay() { run systemctl restart muse-browser-relay; }
health() {
  health_check "$HEALTH_URL" '"ok":true' -k || \
    health_check "$HEALTH_URL" '"ok": true' -k
}

# restore_code <backup-dir>: check the recorded commit back out and
# reinstall dependencies. No-op when no commit was recorded.
restore_code() {
  local prev=""
  [ -f "$1/git-head" ] && prev="$(cat "$1/git-head")"
  [ -n "$prev" ] || return 0
  log "Restoring relay code to commit $prev"
  run git -C "$REPO_DIR" checkout --detach "$prev" || \
    echo "WARNING: git checkout $prev failed" >&2
  if [ "${MUSE_SKIP_NPM:-0}" != "1" ]; then
    (cd "$RELAY_DIR" && run npm ci) || \
      echo "WARNING: npm ci after rollback failed" >&2
  fi
}

if [ "${1:-}" = "--rollback" ]; then
  dir="${2:-$ROOT/var/backups/muse-browser-relay-update/latest}"
  [ -e "$dir" ] || die "no backup found at $dir"
  dir="$(cd "$dir" && pwd)"
  log "Rolling back browser relay from $dir"
  restore_backup "$dir"
  restore_code "$dir"
  run systemctl daemon-reload
  restart_relay
  health || die "relay still unhealthy after rollback; check journalctl -u muse-browser-relay"
  log "Rollback done."
  exit 0
fi

[ -f "$RELAY_DIR/server.js" ] || die "relay code not found in $RELAY_DIR"
[ -f "$ROOT$UNIT" ] || die "relay unit not found: $UNIT; run browser-relay-setup.sh first."

backup_init muse-browser-relay-update
for f in "$UNIT" "$ENV_FILE" "$HOOK" \
         "$CERT_DIR/fullchain.pem" "$CERT_DIR/privkey.pem"; do
  backup_file "$f"
done
if [ "$DRY_RUN" != "1" ] && [ -d "$REPO_DIR/.git" ]; then
  git -C "$REPO_DIR" rev-parse HEAD > "$BACKUP_DIR/git-head" 2>/dev/null || true
fi
log "Previous version backed up to $BACKUP_DIR"

fail() {
  echo "ERROR: $* — rolling back to $BACKUP_DIR" >&2
  restore_backup "$BACKUP_DIR"
  restore_code "$BACKUP_DIR"
  run systemctl daemon-reload || true
  restart_relay || echo "WARNING: restart after rollback failed" >&2
  echo "Rolled back. Previous version restored from $BACKUP_DIR" >&2
  exit 1
}

if [ "${MUSE_SKIP_GIT:-0}" != "1" ]; then
  [ -d "$REPO_DIR/.git" ] || die "$REPO_DIR is not a git checkout; cannot pull the update."
  run git -C "$REPO_DIR" pull --ff-only || \
    fail "git pull --ff-only failed (local changes or diverged branch?)"
fi
if [ "${MUSE_SKIP_NPM:-0}" != "1" ]; then
  (cd "$RELAY_DIR" && run npm ci) || fail "npm ci failed in $RELAY_DIR"
fi
# Stage 13: the shipped JS is a prebuilt artifact. Verify it
# against ARTIFACT.sha256 BEFORE restarting into it; a mismatch
# rolls back to the previous commit like any other failure.
# (Skipped only for a pre-stage-13 checkout with no manifest.)
if [ -f "$RELAY_DIR/ARTIFACT.sha256" ] \
    && [ -f "$RELAY_DIR/scripts/verify-artifact.mjs" ]; then
  (cd "$RELAY_DIR" && run node scripts/verify-artifact.mjs) || \
    fail "prebuilt relay artifact checksum verification failed"
fi
run systemctl daemon-reload || fail "systemctl daemon-reload failed"
restart_relay || fail "relay restart failed"
health || fail "updated relay failed its health check"

echo "Done. Backup of previous version: $BACKUP_DIR"
echo "Health: curl -sk $HEALTH_URL"
