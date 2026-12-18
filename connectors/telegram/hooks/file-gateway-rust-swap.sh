#!/usr/bin/env bash
# Swap the live file gateway from Python to the Rust binary (stage 6),
# with health-check and automatic rollback to Python on any failure.
#
#   sudo bash connectors/telegram/hooks/file-gateway-rust-swap.sh
#
# What it does, in order:
#   1. Preflight (no changes): the Rust binary exists, runs, passes
#      its TLS check, matches GATEWAY_BIN_SHA256 when that pin is
#      set, the systemd unit and env file exist, and no large
#      transfer is active in the spool (swap in a quiet window;
#      FORCE=1 overrides that one check).
#   2. Backs up everything it replaces (Rust binary path, systemd
#      drop-in) under /var/backups/muse-file-gateway-rust/<ts>/.
#   3. Installs the binary to /usr/local/bin/file-gateway-rust and a
#      systemd drop-in that runs it on the live port 2054 with the
#      SAME env file (secrets), spool and Bot API data — nothing
#      else on the server changes. Python gateway stays in place.
#   4. Restarts muse-file-gateway and health-checks for the Rust
#      implementation with fetch_send true. Any failure restores
#      the backup (drop-in removed = Python again), restarts, and
#      exits nonzero.
#
# Manual rollback to Python at any time:
#   sudo bash connectors/telegram/hooks/file-gateway-rust-swap.sh --rollback
# Dry run (prints the plan, writes nothing):
#   DRY_RUN=1 bash connectors/telegram/hooks/file-gateway-rust-swap.sh
#
# The binary is taken from GATEWAY_BIN_SRC, defaulting to the cargo
# release build in this checkout. Build it on the server first if
# needed (cargo build --release --offline --locked
# --manifest-path connectors/telegram/native/gateway/Cargo.toml)
# or copy a prebuilt binary there; this script never downloads one.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=server-rollback-lib.sh
. "$SCRIPT_DIR/server-rollback-lib.sh"

GATEWAY_PORT="${GATEWAY_PORT:-2054}"
GATEWAY_BIN_SRC="${GATEWAY_BIN_SRC:-$SCRIPT_DIR/../native/gateway/target/release/file-gateway-shadow}"
GATEWAY_BIN_DST="/usr/local/bin/file-gateway-rust"
DROPIN="/etc/systemd/system/muse-file-gateway.service.d/rust-gateway.conf"
UNIT="/etc/systemd/system/muse-file-gateway.service"
ENV_FILE="/etc/muse-file-bot/env"
HEALTH_URL="http://127.0.0.1:$GATEWAY_PORT/health"

restart_gateway() {
  run systemctl daemon-reload
  run systemctl restart muse-file-gateway
}

if [ "${1:-}" = "--rollback" ]; then
  dir="${2:-$ROOT/var/backups/muse-file-gateway-rust/latest}"
  [ -e "$dir" ] || die "no backup found at $dir"
  dir="$(cd "$dir" && pwd)"
  log "Rolling back file gateway to Python from $dir"
  restore_backup "$dir"
  restart_gateway
  health_check "$HEALTH_URL" 'file-gateway' || \
    die "gateway still unhealthy after rollback; check journalctl -u muse-file-gateway"
  log "Rollback done: Python gateway is live again."
  exit 0
fi

# --- 1. Preflight: change nothing until every check passes. --------
[ -f "$GATEWAY_BIN_SRC" ] || die "Rust gateway binary not found: $GATEWAY_BIN_SRC
Build it first: cargo build --release --offline --locked --manifest-path connectors/telegram/native/gateway/Cargo.toml"
[ -x "$GATEWAY_BIN_SRC" ] || die "Rust gateway binary is not executable: $GATEWAY_BIN_SRC"
if [ -n "${GATEWAY_BIN_SHA256:-}" ]; then
  actual="$(sha256sum "$GATEWAY_BIN_SRC" | awk '{print $1}')"
  [ "$actual" = "$GATEWAY_BIN_SHA256" ] || \
    die "binary SHA256 mismatch (got $actual); refusing to install it."
  log "Binary SHA256 pin OK."
fi
"$GATEWAY_BIN_SRC" version >/dev/null || \
  die "Rust gateway binary does not run on this server (wrong arch/glibc?)."
"$GATEWAY_BIN_SRC" tls-check >/dev/null || \
  die "Rust gateway TLS check failed (libssl.so.3 missing?); fetch would not work."
log "Binary runs and TLS is available: $("$GATEWAY_BIN_SRC" version)"
[ -f "$ROOT$UNIT" ] || die "systemd unit not found: $UNIT (run file-bot-setup.sh first)"
[ -f "$ROOT$ENV_FILE" ] || die "env file not found: $ENV_FILE (run file-bot-setup.sh first)"

# Quiet window: refuse while a large transfer is active in the
# spool, so the swap never cuts a download/send in half. The spool
# dir comes from the env file when set (value only, never printed
# secrets); default matches both gateways.
SPOOL_DIR="${FETCH_SPOOL_DIR:-}"
if [ -z "$SPOOL_DIR" ] && [ -f "$ROOT$ENV_FILE" ]; then
  SPOOL_DIR="$(grep -E '^FETCH_SPOOL_DIR=' "$ROOT$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
fi
SPOOL_DIR="${SPOOL_DIR:-/tmp/muse-fetch-spool}"
if [ "${FORCE:-0}" != "1" ]; then
  active="$(python3 - "$ROOT$SPOOL_DIR" <<'PYEOF'
import glob, json, os, sys
active = []
for path in glob.glob(os.path.join(sys.argv[1], "*.json")) + \
        glob.glob(os.path.join(sys.argv[1], "uploads", "*.json")):
    try:
        with open(path, encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError):
        continue
    if meta.get("state") in ("downloading", "fetching", "sending"):
        active.append(os.path.basename(path))
print(" ".join(active))
PYEOF
)"
  [ -z "$active" ] || die "a large transfer looks active in the spool ($active).
Wait for it to finish, then rerun. FORCE=1 swaps anyway."
  log "No active large transfer in the spool."
fi

# --- 2. Backup everything replaced. --------------------------------
backup_init muse-file-gateway-rust
backup_file "$GATEWAY_BIN_DST"
backup_file "$DROPIN"
log "Previous state backed up to $BACKUP_DIR"

fail() { rollback_and_die "$BACKUP_DIR" restart_gateway -- "$*"; }

# --- 3. Install binary + drop-in (same env/spool/port). ------------
run install -d -m 755 "$ROOT/usr/local/bin"
run install -m 755 "$GATEWAY_BIN_SRC" "$ROOT$GATEWAY_BIN_DST"
run install -d -m 755 "$ROOT$(dirname "$DROPIN")"
if [ "$DRY_RUN" != "1" ]; then
cat > "$ROOT$DROPIN" <<EOF
[Service]
ExecStart=
ExecStart=$GATEWAY_BIN_DST
Environment=GATEWAY_PORT=$GATEWAY_PORT
EOF
chmod 644 "$ROOT$DROPIN"
fi
log "Installed Rust gateway + systemd drop-in (live port $GATEWAY_PORT)."

# --- 4. Restart + health-check; failure rolls back to Python. ------
restart_gateway || fail "gateway restart failed"
health_check "$HEALTH_URL" '"implementation":"rust"' || \
  fail "Rust gateway failed its health check"
health_check "$HEALTH_URL" '"fetch_send":true' || \
  fail "Rust gateway does not report fetch_send"
log "Done: Rust gateway is live on port $GATEWAY_PORT (health OK, fetch_send true)."
log "Python gateway is untouched at /usr/local/bin/file-gateway.py."
log "Roll back any time: sudo bash $0 --rollback"
log "Backup of previous state: $BACKUP_DIR"
