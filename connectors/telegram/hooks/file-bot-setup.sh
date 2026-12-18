#!/usr/bin/env bash
# File-bot server setup. Run ON the file-bot server as root/sudo.
#   DOMAIN=file.example.com PORT=2096 sudo -E bash hooks/file-bot-setup.sh
# PORT is the public HTTPS port (default 2053); open it AND port 80 in the
# provider panel firewall first (80 is needed for the TLS certificate).
# Asks for api_id/api_hash/bot token/gateway secret interactively;
# api_hash, the bot token and the gateway secret are typed HIDDEN
# (nothing shows on screen) — type/paste, then press Enter.
# Nothing is printed back and secrets land in 0600 files only.
# On Ubuntu 24.04 x86_64 the local Bot API server is downloaded
# prebuilt from this repo's GitHub release (SHA256-verified, no
# hours-long compile); other OS/arch falls back to a source build.
# Layout: telegram-bot-api --local on 127.0.0.1:8081 (never public),
# file-gateway.py on 127.0.0.1:2054, nginx TLS on :$PORT in front.
set -euo pipefail
DOMAIN="${DOMAIN:-abolmsrp.cv}"
PORT="${PORT:-2053}"

die() { echo "ERROR: $*" >&2; exit 1; }

# --- Precheck: fail clearly BEFORE prompts and the heavy source build. ---
case "$PORT" in
  ''|*[!0-9]*) die "PORT must be a number, got '$PORT'." ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "PORT $PORT is out of range."
case "$PORT" in
  80|2054|8081) die "PORT $PORT conflicts with certbot/gateway/local Bot API; pick another (e.g. 2053 or 2096)." ;;
esac
[ -n "$DOMAIN" ] || die "DOMAIN is empty."
echo "Precheck: domain=$DOMAIN public HTTPS port=$PORT"

# DNS must already resolve to this server (DNS-only/grey cloud, never
# proxied — a proxy breaks big uploads and the certificate check).
DNS_IPS="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true)"
[ -n "$DNS_IPS" ] || die "DNS for $DOMAIN does not resolve yet. Add the A record (DNS-only) and wait, then rerun."
PUBLIC_IP="$(curl -fsS --max-time 10 https://ifconfig.me 2>/dev/null || true)"
if [ -n "$PUBLIC_IP" ]; then
  echo "$DNS_IPS" | grep -qx "$PUBLIC_IP" || \
    die "DNS for $DOMAIN points to $(echo "$DNS_IPS" | tr '\n' ' ') but this server's public IP is $PUBLIC_IP. Fix the A record (DNS-only) and rerun."
  echo "Precheck: DNS $DOMAIN -> $PUBLIC_IP OK"
else
  echo "Precheck: WARNING could not detect public IP; DNS resolves to $(echo "$DNS_IPS" | tr '\n' ' ')"
fi

# Ports: 80 (certificate), $PORT (gateway), 2054/8081 (loopback services).
# An already-running own service on rerun is fine; anything else is not.
port_owner() { ss -tlnp 2>/dev/null | awk -v p=":$1" '$4 ~ p"$" {print}' | head -1; }
CERT_FILE="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
PORTS_TO_CHECK="$PORT 2054 8081"
# Port 80 is only needed to ISSUE the certificate. If the cert already
# exists, whatever holds 80 (e.g. x-ui/xray) may keep running.
[ -f "$CERT_FILE" ] || PORTS_TO_CHECK="80 $PORTS_TO_CHECK"
for p in $PORTS_TO_CHECK; do
  line="$(port_owner "$p" || true)"
  [ -z "$line" ] && continue
  case "$p:$line" in
    80:*nginx*) ;;                       # stopped briefly for certbot below
    "$PORT":*nginx*) ;;                  # rerun of this setup
    2054:*python*) ;;                    # rerun: gateway already running
    8081:*telegram-bot-api*) ;;          # rerun: local Bot API running
    *) die "Port $p is already in use: $line — free it (for port 80, temporarily stop x-ui/xray, e.g. 'sudo systemctl stop x-ui', and start it again after setup) or pick another PORT, then rerun." ;;
  esac
done
echo "Precheck: needed ports free (panel firewall must also allow 80 and $PORT)"

# RAM/swap: building telegram-bot-api is RAM-heavy. If available memory +
# swap is under ~2.5 GB and the binary is not built yet, add a swapfile.
PREBUILT_OK=0
if [ "$(uname -m)" = "x86_64" ] && grep -qs '^VERSION_ID="24.04"' /etc/os-release; then
  PREBUILT_OK=1
fi
if [ ! -x /usr/local/bin/telegram-bot-api ] && [ "$PREBUILT_OK" != 1 ]; then
  AVAIL_KB="$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)"
  SWAP_KB="$(awk '/^SwapFree:/{print $2}' /proc/meminfo)"
  TOTAL_KB=$(( ${AVAIL_KB:-0} + ${SWAP_KB:-0} ))
  echo "Precheck: available RAM+swap $(( TOTAL_KB / 1024 )) MB"
  if [ "$TOTAL_KB" -lt 2621440 ] && [ ! -f /swapfile-muse ]; then
    echo "Precheck: adding 2 GB swapfile for the build..."
    fallocate -l 2G /swapfile-muse 2>/dev/null || dd if=/dev/zero of=/swapfile-muse bs=1M count=2048 status=none
    chmod 600 /swapfile-muse
    mkswap /swapfile-muse >/dev/null
    swapon /swapfile-muse || die "Could not enable swap; free RAM or add swap manually, then rerun."
  fi
fi

# --- Packages, then the certificate BEFORE the heavy build. ---
apt-get update
apt-get install -y nginx certbot python3 ufw curl iproute2 \
  ca-certificates tar libssl3 zlib1g
if [ "$PREBUILT_OK" != 1 ] && [ ! -x /usr/local/bin/telegram-bot-api ]; then
  apt-get install -y git cmake g++ gperf libssl-dev zlib1g-dev
fi
ufw allow 80/tcp || true
ufw allow "$PORT"/tcp || true
ufw deny 8081/tcp || true   # local Bot API: loopback only, never public
# Certificate via nginx webroot (ACME HTTP-01), NOT certbot
# standalone: renewal must never need port 80 free — nginx itself
# answers the challenge on :80, and a deploy hook reloads nginx so
# the renewed cert is actually served. Standalone renewal silently
# failed whenever anything held port 80.
ACME_WEBROOT=/var/www/acme
install -d -m 755 "$ACME_WEBROOT/.well-known/acme-challenge"
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh <<'HOOK'
#!/bin/sh
# After every successful renewal, make nginx serve the new cert.
nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/muse-file-bot-nginx-reload.sh
PORT80_LINE="$(port_owner 80 || true)"
ACME_NGINX=1
if [ -n "$PORT80_LINE" ]; then
  case "$PORT80_LINE" in
    *nginx*) ;;
    *) ACME_NGINX=0
       echo "WARNING: port 80 is held by a non-nginx service ($PORT80_LINE)."
       echo "ACME webroot renewal cannot answer on :80 until that service"
       echo "frees it or proxies /.well-known/acme-challenge/ to $ACME_WEBROOT." ;;
  esac
fi
if [ "$ACME_NGINX" = 1 ]; then
  # Temporary HTTP-only site so the FIRST certificate can be issued
  # by webroot too; replaced by the full config below.
  cat > /etc/nginx/sites-available/muse-file-bot-acme <<EOF
server {
    listen 80;
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $ACME_WEBROOT; }
    location / { return 404; }
}
EOF
  ln -sf /etc/nginx/sites-available/muse-file-bot-acme /etc/nginx/sites-enabled/
  nginx -t >/dev/null 2>&1 || die "nginx config test failed with the ACME site; fix nginx and rerun."
  systemctl enable nginx >/dev/null 2>&1 || true
  systemctl restart nginx
  if [ ! -f "$CERT_FILE" ]; then
    certbot certonly --webroot -w "$ACME_WEBROOT" -d "$DOMAIN" \
      --non-interactive --agree-tos --register-unsafely-without-email || \
      die "Certificate failed for $DOMAIN. Check: DNS-only A record points here, port 80 open in the provider panel firewall. Nothing heavy was built; fix and rerun."
  else
    # Existing cert (maybe issued standalone): move its renewal to
    # webroot so it never needs a free port 80 again.
    certbot reconfigure --cert-name "$DOMAIN" --webroot -w "$ACME_WEBROOT" \
      --non-interactive >/dev/null 2>&1 || \
      echo "WARNING: could not reconfigure renewal to webroot; check 'certbot renew --dry-run'."
  fi
elif [ ! -f "$CERT_FILE" ]; then
  die "No certificate for $DOMAIN and port 80 is not nginx's; free port 80 (temporarily stop x-ui/xray) and rerun."
fi
systemctl enable --now certbot.timer >/dev/null 2>&1 || true
[ -f "$CERT_FILE" ] || \
  die "Certificate files missing for $DOMAIN after certbot; not continuing."
echo "Certificate OK for $DOMAIN (webroot renewal + nginx reload hook)"

# --- Secrets (only after every cheap check passed). ---
echo "Note: api_hash, bot token and gateway secret are typed HIDDEN —"
echo "nothing appears on screen while typing/pasting; press Enter after each."
read -rp "api_id: " API_ID
read -rsp "api_hash: " API_HASH; echo
read -rsp "file bot token (BotFather): " BOT_TOKEN; echo
read -rsp "gateway secret (long random): " GATEWAY_SECRET; echo
read -rp "owner chat id (numeric): " OWNER_CHAT_ID
[ -n "$API_ID" ] && [ -n "$API_HASH" ] && [ -n "$BOT_TOKEN" ] && \
  [ -n "$GATEWAY_SECRET" ] && [ -n "$OWNER_CHAT_ID" ] || \
  die "All five values are required; rerun."

# --- Local Bot API server: prebuilt download, source-build fallback. ---
PREBUILT_URL="https://github.com/abolfazlmsr/muse-telegram-skill/releases/download/v3.9.2/telegram-bot-api-ubuntu24.04-x86_64.tar.gz"
# SHA256 pinned HERE, in the script the owner reviewed — never fetched
# from the same release as the binary (whoever controls that release
# would control both). Bump only with a new reviewed prebuilt.
PREBUILT_SHA256="b24722ad1f7903f87c869f38eabf353df78b0f403b9aa30fe5623e39ab7d76aa"
if [ ! -x /usr/local/bin/telegram-bot-api ]; then
  if [ "$PREBUILT_OK" = 1 ]; then
    echo "Downloading prebuilt telegram-bot-api (Ubuntu 24.04 x86_64)..."
    TMP_TAR="$(mktemp /tmp/telegram-bot-api.XXXXXX.tar.gz)"
    trap 'rm -f "$TMP_TAR"' EXIT
    curl -fsSL --retry 3 -o "$TMP_TAR" "$PREBUILT_URL" || \
      die "Prebuilt download failed from $PREBUILT_URL — check network and rerun."
    echo "$PREBUILT_SHA256  $TMP_TAR" | sha256sum -c - >/dev/null || \
      die "Prebuilt checksum mismatch; refusing to install. Rerun, or report this."
    tar -xzf "$TMP_TAR" -C /usr/local/bin telegram-bot-api
    chmod 755 /usr/local/bin/telegram-bot-api
    rm -f "$TMP_TAR"; trap - EXIT
    /usr/local/bin/telegram-bot-api --help >/dev/null 2>&1 || \
      die "Prebuilt telegram-bot-api does not run on this server."
    echo "Prebuilt telegram-bot-api installed and verified."
  else
    echo "No prebuilt for this OS/arch; building from source (slow)..."
    # Source fallback is pinned to the same upstream commit the
    # prebuilt release asset is built from (BOT_API_COMMIT in
    # .github/workflows/release-asset.yml) — never floating HEAD, so
    # a source build and the prebuilt are the same telegram-bot-api.
    # Bump both pins together, with a new reviewed prebuilt.
    BOT_API_COMMIT="5df614c91dab8662cfbb24a501ec89949fdcfebb"
    [ -d /opt/telegram-bot-api/.git ] || \
      git clone https://github.com/tdlib/telegram-bot-api.git /opt/telegram-bot-api
    git -C /opt/telegram-bot-api fetch --depth 1 origin "$BOT_API_COMMIT" || \
      die "Could not fetch pinned telegram-bot-api commit $BOT_API_COMMIT; check network and rerun."
    git -C /opt/telegram-bot-api checkout --detach "$BOT_API_COMMIT" || \
      die "Could not check out pinned telegram-bot-api commit $BOT_API_COMMIT (local changes in /opt/telegram-bot-api?); refusing to build an unpinned tree."
    [ "$(git -C /opt/telegram-bot-api rev-parse HEAD)" = "$BOT_API_COMMIT" ] || \
      die "telegram-bot-api checkout is not at the pinned commit; refusing to build."
    # Submodule (td) at the commit the pinned superproject records.
    git -C /opt/telegram-bot-api submodule update --init --recursive --depth 1 || \
      die "Could not fetch the pinned td submodule; check network and rerun."
    cmake -S /opt/telegram-bot-api -B /opt/telegram-bot-api/build \
      -DCMAKE_BUILD_TYPE=Release
    cmake --build /opt/telegram-bot-api/build --target install -j"$(nproc)"
  fi
fi
id -u botapi >/dev/null 2>&1 || useradd --system --home /var/lib/telegram-bot-api botapi
install -d -o botapi -g botapi -m 700 /var/lib/telegram-bot-api /etc/muse-file-bot
cat > /etc/muse-file-bot/env <<EOF
TELEGRAM_API_ID=$API_ID
TELEGRAM_API_HASH=$API_HASH
BOT_TOKEN=$BOT_TOKEN
GATEWAY_SECRET=$GATEWAY_SECRET
OWNER_CHAT_ID=$OWNER_CHAT_ID
BOT_API_DATA_DIR=/var/lib/telegram-bot-api
EOF
chmod 600 /etc/muse-file-bot/env
# Copy file-gateway.py next to this script's repo checkout if present.
cp "$(dirname "$0")/../bin/file-gateway.py" /usr/local/bin/file-gateway.py
chmod 755 /usr/local/bin/file-gateway.py

cat > /etc/systemd/system/telegram-bot-api.service <<'EOF'
[Unit]
Description=Local Telegram Bot API server
After=network.target
[Service]
User=botapi
EnvironmentFile=/etc/muse-file-bot/env
ExecStart=/usr/local/bin/telegram-bot-api --local --http-ip-address=127.0.0.1 --http-port=8081 --dir=/var/lib/telegram-bot-api
Restart=always
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/muse-file-gateway.service <<'EOF'
[Unit]
Description=Muse file bot gateway
After=network.target telegram-bot-api.service
[Service]
User=botapi
EnvironmentFile=/etc/muse-file-bot/env
ExecStart=/usr/bin/python3 /usr/local/bin/file-gateway.py
Restart=always
[Install]
WantedBy=multi-user.target
EOF
# Daily prune of undelivered local MEDIA files only (disk never
# fills). Scoped to the Bot API media subdirectories: never the
# database/binlog/session files beside them, which the old
# whole-tree find would have deleted after a day.
cat > /etc/cron.daily/muse-file-bot-prune <<'EOF'
#!/bin/sh
for d in documents photos videos animations audio voice video_notes stickers temp; do
  find /var/lib/telegram-bot-api -type d -name "$d" \
    -exec find {} -type f -mtime +1 -delete \; 2>/dev/null || true
done
EOF
chmod 755 /etc/cron.daily/muse-file-bot-prune

cat > /etc/nginx/sites-available/muse-file-bot <<EOF
server {
    listen $PORT ssl;
    server_name $DOMAIN;
    ssl_certificate /etc/letsencrypt/live/$DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$DOMAIN/privkey.pem;
    client_max_body_size 2100m;
    access_log off;  # token/secret must never land in logs
    location / {
        proxy_pass http://127.0.0.1:2054;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
ln -sf /etc/nginx/sites-available/muse-file-bot /etc/nginx/sites-enabled/
nginx -t
systemctl enable nginx >/dev/null 2>&1 || true
systemctl restart nginx
systemctl daemon-reload
systemctl enable --now telegram-bot-api muse-file-gateway
echo "Done. Health: curl https://$DOMAIN:$PORT/health"
echo "IMPORTANT: call logOut for the file bot on the cloud BEFORE first"
echo "local login, and never poll it from cloud and local at once."
