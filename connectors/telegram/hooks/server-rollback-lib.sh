#!/usr/bin/env bash
# Shared backup / health-check / rollback helpers for the two server
# scripts (file-bot-server-update.sh, browser-relay-setup.sh,
# browser-relay-update.sh). Sourced, never run directly.
#
# Contract (language-exec stage 2):
#   * Before a server script changes anything it backs up every file
#     it will replace (content + mode, or "was absent") under
#     $BACKUP_DIR with a manifest.
#   * After restart it health-checks the service; on failure it
#     restores the backup, restarts again, and exits nonzero.
#   * Secrets and state are never part of a backup set unless the
#     script itself owns that file (relay env); the file-bot env and
#     Bot API data directory are never touched by the update script.
#   * DRY_RUN=1 prints the plan and writes nothing.
#   * MUSE_SERVER_ROOT prefixes every absolute server path so the
#     whole flow is testable in a sandbox (tests stub systemctl /
#     curl / certbot / nginx via PATH). Unset on a real server.
# shellcheck shell=bash

ROOT="${MUSE_SERVER_ROOT:-}"
DRY_RUN="${DRY_RUN:-0}"
HEALTH_RETRIES="${HEALTH_RETRIES:-15}"
HEALTH_DELAY="${HEALTH_DELAY:-2}"

log() { echo "$*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

# run <cmd...>: execute, or only print under DRY_RUN.
run() {
  if [ "$DRY_RUN" = "1" ]; then echo "DRY-RUN: $*"; else "$@"; fi
}

# backup_init <name>: create $BACKUP_DIR (timestamped) + manifest.
# Sets BACKUP_DIR / MANIFEST globals. No-op paths under DRY_RUN.
backup_init() {
  local name="$1" ts
  ts="$(date +%Y%m%d%H%M%S)"
  BACKUP_DIR="$ROOT/var/backups/$name/$ts"
  MANIFEST="$BACKUP_DIR/manifest.tsv"
  if [ "$DRY_RUN" = "1" ]; then
    echo "DRY-RUN: would back up replaced files under $BACKUP_DIR"
    return 0
  fi
  install -d -m 700 "$BACKUP_DIR/files"
  : > "$MANIFEST"
  chmod 600 "$MANIFEST"
  # "latest" pointer for --rollback with no argument.
  ln -sfn "$BACKUP_DIR" "$ROOT/var/backups/$name/latest"
}

# backup_file <abs-path>: record current content+mode (or absence).
# The path is the REAL server path; $ROOT is applied for access and
# stripped again on restore, so a manifest stays meaningful.
backup_file() {
  local path="$1" real="$ROOT$1" slot
  [ "$DRY_RUN" = "1" ] && { echo "DRY-RUN: would back up $path"; return 0; }
  slot="$(printf '%s' "$path" | tr '/' '_')"
  if [ -L "$real" ]; then
    printf '%s\tlink\t%s\n' "$path" "$(readlink "$real")" >> "$MANIFEST"
  elif [ -f "$real" ]; then
    cp -p "$real" "$BACKUP_DIR/files/$slot"
    printf '%s\tfile\t%s\t%s\n' "$path" "$slot" \
      "$(stat -c %a "$real" 2>/dev/null || echo 644)" >> "$MANIFEST"
  else
    printf '%s\tabsent\t-\n' "$path" >> "$MANIFEST"
  fi
}

# restore_backup <backup-dir>: put every manifest entry back exactly
# (content, mode, symlink target, or removal if it was absent).
restore_backup() {
  local dir="$1" path kind a b real
  [ -f "$dir/manifest.tsv" ] || die "no manifest in $dir; cannot roll back."
  while IFS="$(printf '\t')" read -r path kind a b; do
    [ -n "$path" ] || continue
    real="$ROOT$path"
    case "$kind" in
      file)
        install -d -m 755 "$(dirname "$real")"
        cp -p "$dir/files/$a" "$real"
        chmod "${b:-644}" "$real"
        ;;
      link)
        install -d -m 755 "$(dirname "$real")"
        ln -sfn "$a" "$real"
        ;;
      absent)
        rm -f "$real"
        ;;
      *) die "unknown manifest entry kind '$kind' for $path" ;;
    esac
  done < "$dir/manifest.tsv"
}

# health_check <url> <needle> [curl-args...]: poll until the body
# contains <needle> (fixed string) or retries run out.
health_check() {
  local url="$1" needle="$2"; shift 2
  local i body
  if [ "$DRY_RUN" = "1" ]; then
    echo "DRY-RUN: would health-check $url for '$needle'"
    return 0
  fi
  for i in $(seq 1 "$HEALTH_RETRIES"); do
    body="$(curl -fsS --max-time 5 "$@" "$url" 2>/dev/null || true)"
    case "$body" in
      *"$needle"*) log "Health OK: $url"; return 0 ;;
    esac
    [ "$i" -lt "$HEALTH_RETRIES" ] && sleep "$HEALTH_DELAY"
  done
  echo "Health check FAILED: $url never returned '$needle'" >&2
  return 1
}

# rollback_and_die <backup-dir> <restart-cmd...> -- <message>
# Restores, restarts with the given command, reports, exits 1.
rollback_and_die() {
  local dir="$1"; shift
  local restart=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do restart+=("$1"); shift; done
  [ "$#" -gt 0 ] && shift
  echo "ERROR: $* — rolling back to $dir" >&2
  restore_backup "$dir"
  if [ "${#restart[@]}" -gt 0 ]; then
    "${restart[@]}" || echo "WARNING: restart after rollback failed" >&2
  fi
  echo "Rolled back. Previous version restored from $dir" >&2
  exit 1
}
