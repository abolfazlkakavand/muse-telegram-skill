#!/usr/bin/env bash
# Chrome egress firewall for the browser relay (v3.9.27).
#
# The relay's SSRF guard checks hostnames before navigation and pauses
# in-page requests, but Chrome resolves DNS itself: a name that flips
# from a public to a private address between check and connect (DNS
# rebinding), or a WebSocket the Fetch guard cannot pause, can still
# reach the server's own network. The only layer that cannot be raced
# is a kernel egress filter on the user Chrome runs as.
#
# SAFE BY DEFAULT: without --apply this script only prints the rules.
# It refuses to apply when CHROME_USER is the same user as the relay
# service (blocking that user would also block relay -> Chrome CDP on
# loopback and break the browser). Run Chrome as a dedicated user
# first (see docs/server-browser-setup.md, "Egress firewall"), then:
#
#   sudo CHROME_USER=muse-chrome bash browser-egress-firewall.sh --apply
#
# After applying, set EGRESS_FIREWALL_ACTIVE=1 in the relay service
# environment and restart the relay so `doctor` reports it honestly.
# On AWS also set the instance metadata hop limit to 1 and require
# IMDSv2 (docs/server-browser-setup.md) so a container/browser cannot
# reach instance credentials through a forwarded hop.
set -euo pipefail

CHROME_USER="${CHROME_USER:-muse-chrome}"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

if ! id "$CHROME_USER" >/dev/null 2>&1; then
  echo "user '$CHROME_USER' does not exist; create the dedicated Chrome user first" >&2
  exit 1
fi
CHROME_UID="$(id -u "$CHROME_USER")"

RELAY_USER=""
if command -v systemctl >/dev/null 2>&1; then
  RELAY_USER="$(systemctl show muse-browser-relay -p User --value 2>/dev/null || true)"
fi
if [ -n "$RELAY_USER" ] && [ "$RELAY_USER" = "$CHROME_USER" ]; then
  echo "refusing: CHROME_USER ($CHROME_USER) is the relay service user;" >&2
  echo "blocking its egress would block relay -> Chrome CDP and break the browser." >&2
  echo "Run Chrome as a dedicated user different from the relay user first." >&2
  exit 1
fi

RULES="$(cat <<EOF
table inet muse_browser_egress {
  chain output {
    type filter hook output priority 0; policy accept;
    # The systemd-resolved stub is the one loopback service Chrome
    # legitimately needs (DNS only, port 53).
    meta skuid $CHROME_UID ip daddr 127.0.0.53 udp dport 53 accept
    meta skuid $CHROME_UID ip daddr 127.0.0.53 tcp dport 53 accept
    meta skuid $CHROME_UID ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4 } drop
    meta skuid $CHROME_UID ip6 daddr { ::1/128, ::/128, fe80::/10, fc00::/7, ff00::/8, 64:ff9b::/96, 2001::/32, 2002::/16 } drop
  }
}
EOF
)"

if [ "$APPLY" != "1" ]; then
  echo "# dry run (pass --apply as root to install). Chrome user: $CHROME_USER (uid $CHROME_UID)"
  printf '%s\n' "$RULES"
  exit 0
fi

if [ "$(id -u)" != "0" ]; then
  echo "--apply needs root (sudo)" >&2
  exit 1
fi
command -v nft >/dev/null 2>&1 || { echo "nftables (nft) is not installed" >&2; exit 1; }

# Replace only our own table; never flush the operator's other rules.
nft delete table inet muse_browser_egress 2>/dev/null || true
printf '%s\n' "$RULES" | nft -f -

# Persist across reboot when the nftables service layout is present.
if [ -d /etc/nftables.d ] || [ -f /etc/nftables.conf ]; then
  mkdir -p /etc/nftables.d
  printf '%s\n' "$RULES" > /etc/nftables.d/muse-browser-egress.nft
  if [ -f /etc/nftables.conf ] && ! grep -q 'muse-browser-egress' /etc/nftables.conf; then
    echo 'include "/etc/nftables.d/muse-browser-egress.nft"' >> /etc/nftables.conf
  fi
  systemctl enable nftables >/dev/null 2>&1 || true
  echo "persisted to /etc/nftables.d/muse-browser-egress.nft"
else
  echo "warning: no /etc/nftables.conf layout found; rules are live but may not survive reboot" >&2
fi
echo "egress firewall applied for user $CHROME_USER (uid $CHROME_UID)"
echo "now set EGRESS_FIREWALL_ACTIVE=1 in the relay service environment and restart muse-browser-relay"
