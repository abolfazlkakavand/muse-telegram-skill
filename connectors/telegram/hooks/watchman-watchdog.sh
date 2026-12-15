#!/usr/bin/env bash
# Watchdog hook for the Telegram watchman (Muse hook runtime).
# All decisions live in `telegram.py hook-check` (unit-tested). This file only
# maps its answer to log/silent/wake. It never disables itself: recovery
# retries forever with backoff inside telegram.py hook-check.
# Install: copy to ~/hooks/scripts/ and replace __SKILL_DIR__ on the SKILL_DIR
# line with the absolute path of this skill (see "Telegram mode ON" in SKILL.md).
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

SKILL_DIR="__SKILL_DIR__"
HOOK_STATE="${WATCHDOG_STATE_DIR:-$HOME/hooks/state}"
DRY=""
[ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ] && DRY="--dry-run"

# Scrub token-like strings from captured stderr and return a safe JSON object.
scrub_detail() {
  python3 -c '
import json, re, sys
raw = sys.stdin.read().strip()
raw = re.sub(
    r"(hsurr:[A-Za-z0-9:_-]+(?:\.[A-Za-z0-9:_-]+)*|bot\d{5,}:[A-Za-z0-9_-]{20,}|\b\d{6,}:[A-Za-z0-9_-]{30,}\b)",
    "[redacted]",
    raw,
)
raw = " ".join(raw.split())[:200]
print(json.dumps({"stderr": raw} if raw else {}))' 2>/dev/null || echo '{}'
}

# Configuration or runtime problems must not be silent, and must not burn
# tokens either: wake at most once per day (always visible in a dry run).
alert() {
  local reason="$1" details="${2-}" f="$HOOK_STATE/telegram-hook-alert" now last=0
  # Not "${2:-{}}": bash ends that expansion at the first "}", which leaves a
  # stray "}" after any value and turns the details into invalid JSON.
  [ -n "$details" ] || details='{}'
  now=$(date +%s)
  log "$reason" "$details"
  if [ -n "$DRY" ]; then
    wake "$reason" "$details"
  fi
  if [ -f "$f" ]; then
    last=$(cat "$f" 2>/dev/null || echo 0)
  fi
  case "$last" in
    ''|*[!0-9]*) last=0 ;;
  esac
  if [ $((now - last)) -ge 86400 ]; then
    mkdir -p "$HOOK_STATE"
    chmod 700 "$HOOK_STATE" 2>/dev/null || true
    (umask 077 && printf '%s\n' "$now" > "$f")
    wake "$reason" "$details"
  fi
  silent "$reason" "$details"
}

case "$SKILL_DIR" in __SKILL_D*) alert "hook-not-configured" '{}' ;; esac

ERR_FILE="$(umask 077 && mktemp)"
trap 'rm -f "$ERR_FILE"' EXIT

if ! RESULT="$(python3 "$SKILL_DIR/bin/telegram.py" hook-check $DRY 2>"$ERR_FILE")"; then
  DETAIL="$(scrub_detail < "$ERR_FILE")"
  alert "hook-check-failed" "$DETAIL"
fi

if ! PARSED="$(printf '%s' "$RESULT" | python3 -c '
import json, sys
d = json.load(sys.stdin)
if not isinstance(d, dict) or not all(k in d for k in ("action", "reason", "details")):
    sys.exit(1)
act = d["action"]
rsn = d["reason"]
det = d["details"]
if not isinstance(act, str) or not isinstance(rsn, str) or not isinstance(det, dict):
    sys.exit(1)
print(act)
print(rsn)
print(json.dumps(det))
' 2>>"$ERR_FILE")"; then
  DETAIL="$(scrub_detail < "$ERR_FILE")"
  alert "hook-check-failed" "$DETAIL"
fi

ACTION="$(printf '%s\n' "$PARSED" | sed -n '1p')"
REASON="$(printf '%s\n' "$PARSED" | sed -n '2p')"
DETAILS="$(printf '%s\n' "$PARSED" | sed -n '3p')"
log "$REASON" "$DETAILS"

case "$ACTION" in
  wake) wake "$REASON" "$DETAILS" ;;
  # Legacy actions from an older telegram.py must never disable the
  # watchdog; treat them as a wake so recovery instructions run.
  disable_and_wake) wake "$REASON" "$DETAILS" ;;
  *) silent "$REASON" "$DETAILS" ;;
esac
