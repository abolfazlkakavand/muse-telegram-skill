#!/usr/bin/env bash
# Install the stage 7 Rust core binary (read-only + state) from the
# immutable GitHub Release asset, with a pinned SHA256.
#
# Prepared in stage 7, NOT run live: CORE_PREBUILT_URL and
# CORE_PREBUILT_SHA256 below are empty placeholders until the first
# core release is cut and the pin lands in a reviewed commit (the
# stage 3 distribution channel: static musl binary, immutable
# release, checksum pinned in reviewed code). With an empty pin
# this script refuses and changes nothing.
#
#   bash connectors/telegram/hooks/core-rust-install.sh --confirm --confirm
#
# Two explicit confirmations are required (owner double-confirm,
# same rule as update-install). The binary installs NEXT TO the
# state as telegram-core; Python (bin/telegram.py, the watchman,
# the hook) is never replaced or stopped by this script. Rollback
# is deleting the binary:
#
#   bash connectors/telegram/hooks/core-rust-install.sh --rollback
#
# Overrides for tests/sandbox only: CORE_INSTALL_DIR (default
# ~/workspace/telegram-state/bin), CORE_ASSET_FILE (a local tarball
# instead of downloading; the pinned checksum is still verified).
set -euo pipefail

CORE_PREBUILT_URL=""
CORE_PREBUILT_SHA256=""

INSTALL_DIR="${CORE_INSTALL_DIR:-$HOME/workspace/telegram-state/bin}"
BIN_DST="$INSTALL_DIR/telegram-core"

die() { echo "core-rust-install: $*" >&2; exit 1; }

if [ "${1:-}" = "--rollback" ]; then
  rm -f "$BIN_DST"
  echo "Rolled back: $BIN_DST removed. Python watchman/hook untouched."
  exit 0
fi

# Two explicit confirmations, nothing implicit.
confirms=0
for arg in "$@"; do
  [ "$arg" = "--confirm" ] && confirms=$((confirms + 1))
done
[ "$confirms" -ge 2 ] || die "refusing: pass --confirm twice (owner double-confirm). Nothing changed."

[ -n "$CORE_PREBUILT_URL" ] && [ -n "$CORE_PREBUILT_SHA256" ] || \
  die "refusing: no pinned release yet (CORE_PREBUILT_URL/SHA256 are empty). Nothing changed."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ASSET="$TMP_DIR/telegram-core.tar.gz"
if [ -n "${CORE_ASSET_FILE:-}" ]; then
  cp "$CORE_ASSET_FILE" "$ASSET"
else
  curl -fsSL --retry 3 -o "$ASSET" "$CORE_PREBUILT_URL" || \
    die "download failed from $CORE_PREBUILT_URL. Nothing changed."
fi

# Checksum first, before anything is installed or replaced: a
# mismatch leaves any previous binary exactly as it was.
echo "$CORE_PREBUILT_SHA256  $ASSET" | sha256sum -c - >/dev/null || \
  die "checksum mismatch against the pinned SHA256. Nothing changed."

tar -xzf "$ASSET" -C "$TMP_DIR"
[ -f "$TMP_DIR/telegram-core" ] || die "asset has no telegram-core binary. Nothing changed."
chmod 755 "$TMP_DIR/telegram-core"
"$TMP_DIR/telegram-core" core-info >/dev/null || \
  die "downloaded core does not run here. Nothing changed."

mkdir -p "$INSTALL_DIR"
# Atomic replace beside the state; Python stays the live watchman.
cp "$TMP_DIR/telegram-core" "$BIN_DST.tmp.$$"
chmod 755 "$BIN_DST.tmp.$$"
mv "$BIN_DST.tmp.$$" "$BIN_DST"
"$BIN_DST" core-info
echo "Done: Rust core installed at $BIN_DST (read-only, stage 7)."
echo "Python watchman and hook are untouched; rollback: $0 --rollback"
