#!/usr/bin/env bash
# One-step browser-relay hardening: panel initData secret + dedicated
# Chrome user/service + egress firewall.
#
# Run on the BROWSER server only, from the cloned repo:
#   cd ~/browser-relay && git pull
#   sudo OWNER_ID=<your Telegram user id> \
#     bash connectors/telegram/hooks/browser-relay-hardening.sh
#
# It asks for the MAIN bot token with hidden terminal input, computes
# only HMAC-SHA256(key="WebAppData", msg=token), stores that 64-hex
# value in the root-only relay env file, and never prints or stores
# the token. Do not paste the token in chat. The env file is
# discovered from the unit/drop-ins (EnvironmentFile=); installs
# whose settings are all Environment= in the unit and have no env
# file get a new root-only /etc/muse-browser-relay.env referenced
# from the hardening drop-in, with existing settings untouched.
# Read-only layout check: --discover-env
#
# Chrome moves to muse-chrome.service running as the dedicated
# muse-chrome user. The existing profile is COPIED (the original is
# left untouched for rollback), preserving logins. The relay gets
# CHROME_EXTERNAL=1 so it attaches to that Chrome and can never spawn
# a fallback Chrome as the relay user outside the firewall.
#
# Safety: every replaced file is backed up under
# /var/backups/muse-browser-relay-hardening/<timestamp>/ first. Any
# failure after changes begin triggers an automatic rollback to the
# previous unit/env/firewall state. Manual rollback:
#   sudo bash connectors/telegram/hooks/browser-relay-hardening.sh --rollback
# Verification only:
#   sudo bash connectors/telegram/hooks/browser-relay-hardening.sh --verify
set -euo pipefail

MODE="${1:-setup}"
case "$MODE" in
  setup|--rollback|--verify|--discover-env) ;;
  *) echo "usage: $0 [--rollback|--verify|--discover-env]" >&2; exit 2 ;;
esac

# --discover-env is read-only diagnostics (also used by tests), so it
# does not need root. Everything that changes the server does.
if [ "$MODE" != "--discover-env" ] && [ "$(id -u)" != "0" ]; then
  echo "run with sudo: sudo OWNER_ID=<id> bash $0" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
RELAY_DIR="$REPO_DIR/connectors/telegram/server-relay"
FIREWALL_SCRIPT="$SCRIPT_DIR/browser-egress-firewall.sh"
RELAY_UNIT="${RELAY_UNIT_FILE:-/etc/systemd/system/muse-browser-relay.service}"
RELAY_DROPIN_DIR="${RELAY_DROPIN_DIR_OVERRIDE:-/etc/systemd/system/muse-browser-relay.service.d}"
RELAY_DROPIN="$RELAY_DROPIN_DIR/hardening.conf"
CHROME_UNIT="${CHROME_UNIT_FILE:-/etc/systemd/system/muse-chrome.service}"
DEFAULT_ENV_FILE="${RELAY_DEFAULT_ENV_FILE:-/etc/muse-browser-relay.env}"
CHROME_USER="${CHROME_USER:-muse-chrome}"
CHROME_HOME="/home/$CHROME_USER"
CHROME_PROFILE_TARGET="$CHROME_HOME/chrome-profile"
DOWNLOAD_TARGET="$CHROME_HOME/downloads"
BACKUP_ROOT="${HARDENING_BACKUP_ROOT:-/var/backups/muse-browser-relay-hardening}"
LATEST_LINK="$BACKUP_ROOT/latest"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing command: $1" >&2; exit 1; }; }
if [ "$MODE" != "--discover-env" ]; then
  for c in systemctl curl python3 nft runuser; do need "$c"; done
fi
[ -f "$RELAY_UNIT" ] || { echo "relay unit not found: $RELAY_UNIT" >&2; exit 1; }
[ -f "$FIREWALL_SCRIPT" ] || { echo "firewall script not found: $FIREWALL_SCRIPT" >&2; exit 1; }

# Unit + drop-ins in systemd's load order (drop-ins sorted by name,
# later assignments win). Existing installs differ: some keep every
# setting as Environment= in the unit and have NO env file at all,
# others use EnvironmentFile= in the unit or a drop-in. Discover the
# real layout instead of assuming /etc/muse-browser-relay.env exists.
UNIT_FILES=("$RELAY_UNIT")
if [ -d "$RELAY_DROPIN_DIR" ]; then
  for f in "$RELAY_DROPIN_DIR"/*.conf; do
    [ -e "$f" ] && UNIT_FILES+=("$f")
  done
fi

# Every EnvironmentFile= path referenced by the unit/drop-ins, in
# load order. A leading "-" (optional file) and quotes are stripped.
DISCOVERED_ENV_FILES=()
while IFS= read -r p; do
  [ -n "$p" ] && DISCOVERED_ENV_FILES+=("$p")
done <<EOF
$(awk '
  /^EnvironmentFile=/ {
    v = substr($0, length("EnvironmentFile=") + 1)
    sub(/^-/, "", v)
    gsub(/^"|"$/, "", v)
    if (v != "") print v
  }' "${UNIT_FILES[@]}")
EOF

ENV_FILE=""
ENV_SOURCE=""
ENV_NEEDS_DROPIN=0
if [ -n "${RELAY_ENV_FILE:-}" ]; then
  ENV_FILE="$RELAY_ENV_FILE"
  ENV_SOURCE="explicit"
elif [ "${#DISCOVERED_ENV_FILES[@]}" -gt 0 ]; then
  # Last referenced file wins for duplicate keys, so the panel
  # secret goes there; earlier files keep their settings untouched.
  ENV_FILE="${DISCOVERED_ENV_FILES[$((${#DISCOVERED_ENV_FILES[@]} - 1))]}"
  ENV_SOURCE="unit"
else
  # No env file anywhere: settings live as Environment= in the
  # unit. Create the default root-only env file and reference it
  # from our hardening drop-in; the unit itself is not modified,
  # so every existing setting is preserved exactly as-is.
  ENV_FILE="$DEFAULT_ENV_FILE"
  ENV_SOURCE="create"
fi
# The hardening drop-in must reference the env file unless the
# unit/drop-ins already do.
ENV_REFERENCED=0
for p in "${DISCOVERED_ENV_FILES[@]}"; do
  [ "$p" = "$ENV_FILE" ] && ENV_REFERENCED=1
done
[ "$ENV_REFERENCED" = "1" ] || ENV_NEEDS_DROPIN=1

if [ "$MODE" = "--discover-env" ]; then
  printf 'env_file=%s\n' "$ENV_FILE"
  printf 'env_source=%s\n' "$ENV_SOURCE"
  printf 'env_exists=%s\n' "$([ -f "$ENV_FILE" ] && echo yes || echo no)"
  printf 'env_needs_dropin=%s\n' "$ENV_NEEDS_DROPIN"
  exit 0
fi

unit_value() {
  # Last simple KEY=value assignment across unit + drop-ins
  # (Environment= handled separately). Enough for
  # User=/WorkingDirectory= in our template and its variants.
  awk -F= -v k="$1" '$1==k {v=substr($0,length(k)+2)} END {print v}' "${UNIT_FILES[@]}"
}
env_value() {
  # Environment=KEY=value in unit/drop-ins (last wins), else
  # KEY=value in the discovered env files (last wins), else the
  # target env file.
  local key="$1" value="" f
  value="$(awk -v k="Environment=$key=" 'index($0,k)==1 {v=substr($0,length(k)+1)} END {print v}' "${UNIT_FILES[@]}")"
  if [ -z "$value" ]; then
    for f in "${DISCOVERED_ENV_FILES[@]}" "$ENV_FILE"; do
      if [ -f "$f" ]; then
        local v
        v="$(awk -F= -v k="$key" '$1==k {v=substr($0,length(k)+2)} END {print v}' "$f")"
        [ -n "$v" ] && value="$v"
      fi
    done
  fi
  printf '%s' "$value"
}

RELAY_USER="$(unit_value User)"
RELAY_USER="${RELAY_USER:-root}"
WORK_DIR="$(unit_value WorkingDirectory)"
WORK_DIR="${WORK_DIR:-$RELAY_DIR}"
CHROME_BIN_VALUE="$(env_value CHROME_BIN)"
CHROME_BIN_VALUE="${CHROME_BIN_VALUE:-google-chrome}"
CHROME_PORT_VALUE="$(env_value CHROME_PORT)"
CHROME_PORT_VALUE="${CHROME_PORT_VALUE:-9222}"
CHROME_TZ="$(env_value CHROME_TIMEZONE)"
CHROME_TZ="${CHROME_TZ:-America/New_York}"
RELAY_PORT_VALUE="$(env_value RELAY_PORT)"
RELAY_PORT_VALUE="${RELAY_PORT_VALUE:-2053}"
TLS_CERT_VALUE="$(env_value RELAY_TLS_CERT)"
OLD_PROFILE="$(env_value CHROME_PROFILE)"
OLD_PROFILE="${OLD_PROFILE:-$WORK_DIR/chrome-profile}"
OLD_DOWNLOAD_DIR="$(env_value DOWNLOAD_DIR)"

health_url() {
  if [ -n "$TLS_CERT_VALUE" ]; then
    printf 'https://127.0.0.1:%s/health' "$RELAY_PORT_VALUE"
  else
    printf 'http://127.0.0.1:%s/health' "$RELAY_PORT_VALUE"
  fi
}

verify_all() {
  local health
  health="$(curl -sk --max-time 5 "$(health_url)")" || {
    echo "relay /health did not answer at $(health_url)" >&2; return 1; }
  HEALTH_JSON="$health" python3 - <<'PY'
import json, os, sys
try:
    h = json.loads(os.environ["HEALTH_JSON"])
except Exception:
    print("relay /health returned invalid JSON", file=sys.stderr); raise SystemExit(1)
checks = {
    "ok": h.get("ok") is True,
    "chrome": h.get("chrome") is True,
    "panel_initdata_configured": h.get("panel_initdata_configured") is True,
    "egress_firewall_configured": h.get("egress_firewall_configured") is True,
}
for name, ok in checks.items():
    print(f"{name}: {'yes' if ok else 'NO'}")
if not all(checks.values()):
    raise SystemExit(1)
print(f"relay version: {h.get('version')}  chrome_mode: {h.get('chrome_mode')}")
PY
  systemctl is-active --quiet muse-chrome.service || {
    echo "muse-chrome.service is not active" >&2; return 1; }
  CHROME_USER="$CHROME_USER" bash "$FIREWALL_SCRIPT" --verify >/dev/null || {
    echo "egress firewall table is not live" >&2; return 1; }
  # The dedicated user must not reach loopback services itself. CDP
  # listening is inbound and unaffected; this is Chrome's egress.
  if runuser -u "$CHROME_USER" -- curl -s --max-time 2 \
       "http://127.0.0.1:$CHROME_PORT_VALUE/json/version" >/dev/null 2>&1; then
    echo "WARNING: $CHROME_USER could still reach loopback CDP; firewall not effective" >&2
    return 1
  fi
  echo "dedicated Chrome user cannot reach loopback (egress blocked) ✓"
}

restore_from() {
  local backup="$1"
  echo "rolling back from $backup" >&2
  systemctl stop muse-browser-relay.service 2>/dev/null || true
  systemctl stop muse-chrome.service 2>/dev/null || true
  bash "$FIREWALL_SCRIPT" --rollback >/dev/null 2>&1 || true
  if [ -f "$backup/muse-browser-relay.service" ]; then
    cp -a "$backup/muse-browser-relay.service" "$RELAY_UNIT"
  fi
  if [ -f "$backup/relay.env" ]; then
    mkdir -p "$(dirname "$ENV_FILE")"
    cp -a "$backup/relay.env" "$ENV_FILE"
    chown root:root "$ENV_FILE"; chmod 600 "$ENV_FILE"
  elif [ -f "$backup/relay.env.absent" ]; then
    # The env file did not exist before hardening (settings were
    # Environment= in the unit); remove the one we created. The
    # hardening drop-in referencing it is removed below.
    rm -f "$ENV_FILE"
  fi
  if [ -f "$backup/hardening.conf" ]; then
    mkdir -p "$RELAY_DROPIN_DIR"
    cp -a "$backup/hardening.conf" "$RELAY_DROPIN"
  else
    rm -f "$RELAY_DROPIN"
  fi
  if [ -f "$backup/muse-chrome.service" ]; then
    cp -a "$backup/muse-chrome.service" "$CHROME_UNIT"
  else
    rm -f "$CHROME_UNIT"
  fi
  systemctl daemon-reload
  # Original Chrome profile was copied, never moved, so the old relay
  # configuration starts exactly as before.
  systemctl restart muse-browser-relay.service || true
  echo "rollback finished; original profile was left untouched" >&2
}

if [ "$MODE" = "--verify" ]; then
  verify_all
  exit 0
fi

if [ "$MODE" = "--rollback" ]; then
  [ -L "$LATEST_LINK" ] || { echo "no hardening backup found under $BACKUP_ROOT" >&2; exit 1; }
  restore_from "$(readlink -f "$LATEST_LINK")"
  exit 0
fi

# ---- setup ----
for c in Xvfb xvfb-run; do need "$c"; done
CHROME_BIN_PATH="$(command -v "$CHROME_BIN_VALUE" || true)"
[ -n "$CHROME_BIN_PATH" ] || { echo "Chrome binary not found: $CHROME_BIN_VALUE" >&2; exit 1; }
if [ "$RELAY_USER" = "$CHROME_USER" ]; then
  echo "relay already runs as $CHROME_USER; choose another CHROME_USER" >&2
  exit 1
fi

OWNER_ID_VALUE="${OWNER_ID:-$(env_value TELEGRAM_OWNER_ID)}"
if [ -z "$OWNER_ID_VALUE" ]; then
  printf 'Telegram owner user id: '
  read -r OWNER_ID_VALUE
fi
case "$OWNER_ID_VALUE" in
  ''|*[!0-9]*) echo "owner id must be numeric" >&2; exit 1 ;;
esac

# Hidden token entry. The token exists only in this shell variable,
# is piped to the HMAC computation, then unset. Only the derived
# 64-hex value is written, to the root-only env file.
printf 'Paste the MAIN bot token from BotFather (hidden, then Enter): '
IFS= read -r -s BOT_TOKEN
printf '\n'
if [ -z "$BOT_TOKEN" ]; then
  echo "empty token; nothing changed" >&2
  exit 1
fi
INITDATA_HEX="$(printf '%s' "$BOT_TOKEN" | python3 -c '
import hashlib, hmac, sys
token = sys.stdin.read().strip().encode()
print(hmac.new(b"WebAppData", token, hashlib.sha256).hexdigest())
')"
unset BOT_TOKEN
case "$INITDATA_HEX" in
  *[!0-9a-f]*|'') echo "could not derive panel secret" >&2; exit 1 ;;
esac
[ "${#INITDATA_HEX}" = "64" ] || { echo "derived panel secret has wrong length" >&2; exit 1; }

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/$STAMP"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_ROOT" "$BACKUP_DIR"
cp -a "$RELAY_UNIT" "$BACKUP_DIR/muse-browser-relay.service"
if [ -f "$ENV_FILE" ]; then
  cp -a "$ENV_FILE" "$BACKUP_DIR/relay.env"
  chmod 600 "$BACKUP_DIR/relay.env"
else
  # Remember it was absent so rollback removes the created file
  # instead of leaving a secret behind.
  touch "$BACKUP_DIR/relay.env.absent"
  echo "no env file yet; will create root-only $ENV_FILE and reference it from the hardening drop-in (existing unit settings untouched)"
fi
[ -f "$RELAY_DROPIN" ] && cp -a "$RELAY_DROPIN" "$BACKUP_DIR/hardening.conf" || true
[ -f "$CHROME_UNIT" ] && cp -a "$CHROME_UNIT" "$BACKUP_DIR/muse-chrome.service" || true
ln -sfn "$BACKUP_DIR" "$LATEST_LINK"
echo "backup: $BACKUP_DIR"

CHANGES_STARTED=0
on_error() {
  local rc=$?
  if [ "$CHANGES_STARTED" = "1" ]; then
    echo "hardening failed (exit $rc); automatic rollback" >&2
    restore_from "$BACKUP_DIR" || true
  fi
  exit "$rc"
}
trap on_error ERR

CHANGES_STARTED=1

# Dedicated user + profile copy (original untouched).
if ! id "$CHROME_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$CHROME_HOME" \
    --shell /usr/sbin/nologin "$CHROME_USER"
fi
mkdir -p "$CHROME_HOME"
chown "$CHROME_USER:$CHROME_USER" "$CHROME_HOME"
chmod 750 "$CHROME_HOME"

systemctl stop muse-browser-relay.service || true
# Stop only Chrome processes using the old profile, so the copy is
# consistent. Sessions end; logins in the profile are preserved.
pkill -f "user-data-dir=$OLD_PROFILE" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  pgrep -f "user-data-dir=$OLD_PROFILE" >/dev/null 2>&1 || break
  sleep 1
done

if [ -d "$OLD_PROFILE" ] && [ "$OLD_PROFILE" != "$CHROME_PROFILE_TARGET" ]; then
  if [ -d "$CHROME_PROFILE_TARGET" ] && \
     [ -n "$(find "$CHROME_PROFILE_TARGET" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ] && \
     [ ! -f "$CHROME_HOME/.profile-migrated" ]; then
    echo "$CHROME_PROFILE_TARGET already has data and was not created by this script; refusing to overwrite" >&2
    false
  fi
  mkdir -p "$CHROME_PROFILE_TARGET"
  cp -a "$OLD_PROFILE/." "$CHROME_PROFILE_TARGET/"
  rm -f "$CHROME_PROFILE_TARGET/SingletonLock" \
        "$CHROME_PROFILE_TARGET/SingletonSocket" \
        "$CHROME_PROFILE_TARGET/SingletonCookie"
  touch "$CHROME_HOME/.profile-migrated"
else
  mkdir -p "$CHROME_PROFILE_TARGET"
fi
mkdir -p "$DOWNLOAD_TARGET"
chown -R "$CHROME_USER:$CHROME_USER" "$CHROME_HOME"
chmod 750 "$CHROME_PROFILE_TARGET"
# Relay must read/delete browser downloads; Chrome writes them.
# Group-shared download dir only — the profile stays private.
chmod 2770 "$DOWNLOAD_TARGET"
if [ "$RELAY_USER" != "root" ]; then
  usermod -a -G "$CHROME_USER" "$RELAY_USER" || true
fi

# Panel secret into the root-only env file, preserving other values.
# Create it (and its directory) first when this install never had
# one; the drop-in below references it in that case.
mkdir -p "$(dirname "$ENV_FILE")"
[ -f "$ENV_FILE" ] || touch "$ENV_FILE"
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"
python3 - "$ENV_FILE" "$INITDATA_HEX" <<'PY'
import os, sys
path, value = sys.argv[1], sys.argv[2]
lines = []
if os.path.exists(path):
    with open(path, encoding="utf-8") as fh:
        lines = [ln for ln in fh.read().splitlines()
                 if not ln.startswith("TELEGRAM_INITDATA_SECRET_HEX=")]
lines.append(f"TELEGRAM_INITDATA_SECRET_HEX={value}")
tmp = path + ".tmp-hardening"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write("\n".join(lines) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
unset INITDATA_HEX
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# Chrome as its own service/user. Flags mirror the relay's headed
# launch exactly (1280x900 window, stock compositing, 2 raster
# threads) so browser size/touch/zoom behaviour does not change.
cat > "$CHROME_UNIT" <<EOF
[Unit]
Description=Muse dedicated Chrome for the Telegram browser relay
After=network.target

[Service]
Type=simple
User=$CHROME_USER
Group=$CHROME_USER
WorkingDirectory=$CHROME_HOME
Environment=HOME=$CHROME_HOME
Environment=TZ=$CHROME_TZ
ExecStart=/usr/bin/xvfb-run -a -s "-screen 0 1366x1024x24 -nolisten tcp" $CHROME_BIN_PATH --remote-debugging-address=127.0.0.1 --remote-debugging-port=$CHROME_PORT_VALUE --disable-dev-shm-usage --user-data-dir=$CHROME_PROFILE_TARGET --window-size=1280,900 --window-position=0,0 --no-first-run --no-default-browser-check --hide-crash-restore-bubble --disable-gpu-compositing --num-raster-threads=2 about:blank
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$CHROME_HOME

[Install]
WantedBy=multi-user.target
EOF

mkdir -p "$RELAY_DROPIN_DIR"
cat > "$RELAY_DROPIN" <<EOF
[Unit]
Wants=muse-chrome.service
After=muse-chrome.service

[Service]
Environment=CHROME_EXTERNAL=1
Environment=CHROME_PROFILE=$CHROME_PROFILE_TARGET
Environment=TELEGRAM_OWNER_ID=$OWNER_ID_VALUE
Environment=EGRESS_FIREWALL_ACTIVE=1
EOF
if [ "$ENV_NEEDS_DROPIN" = "1" ]; then
  # The unit never referenced an env file (settings are
  # Environment= in the unit); point systemd at the root-only
  # file we created so the panel secret is actually loaded.
  echo "EnvironmentFile=$ENV_FILE" >> "$RELAY_DROPIN"
fi
if [ -n "$OLD_DOWNLOAD_DIR" ]; then
  echo "Environment=DOWNLOAD_DIR=$DOWNLOAD_TARGET" >> "$RELAY_DROPIN"
fi
if [ "$RELAY_USER" != "root" ]; then
  echo "SupplementaryGroups=$CHROME_USER" >> "$RELAY_DROPIN"
fi

systemctl daemon-reload
systemctl enable muse-chrome.service >/dev/null
systemctl restart muse-chrome.service

# Wait for CDP before applying egress rules / starting the relay.
for _ in $(seq 1 40); do
  curl -s --max-time 2 "http://127.0.0.1:$CHROME_PORT_VALUE/json/version" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -s --max-time 2 "http://127.0.0.1:$CHROME_PORT_VALUE/json/version" >/dev/null

CHROME_USER="$CHROME_USER" bash "$FIREWALL_SCRIPT" --apply
echo "restarting relay (can take up to ~90s; do not Ctrl-C unless it exceeds 3 minutes)…"
timeout 120 systemctl restart muse-browser-relay.service
echo "relay restarted; verifying… (up to ~2 minutes)"

for i in $(seq 1 40); do
  curl -sk --max-time 2 "$(health_url)" >/dev/null 2>&1 && break
  [ $((i % 10)) -eq 0 ] && echo "waiting for relay /health… ${i}/40"
  sleep 0.5
done
verify_all

trap - ERR
echo
echo "hardening complete ✓"
echo "panel secret configured, Chrome runs as $CHROME_USER, egress firewall live"
echo "now test in Telegram: /panel, then open the server browser and check zoom"
echo "rollback if needed: sudo bash connectors/telegram/hooks/browser-relay-hardening.sh --rollback"
