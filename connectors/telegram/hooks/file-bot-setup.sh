#!/usr/bin/env bash
# File-bot server setup. Run ON the file-bot server as root/sudo.
#   DOMAIN=file.example.com PORT=2096 sudo -E bash hooks/file-bot-setup.sh
# PORT is the public HTTPS port (default 2053); open it AND port 80 in the
# provider panel firewall first (80 is needed for the TLS certificate).
# Asks for api_id/api_hash/bot token/gateway secret interactively;
# nothing is printed back and secrets land in 0600 files only.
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
for p in 80 "$PORT" 2054 8081; do
  line="$(port_owner "$p" || true)"
  [ -z "$line" ] && continue
  case "$p:$line" in
    80:*nginx*) ;;                       # stopped briefly for certbot below
    "$PORT":*nginx*) ;;                  # rerun of this setup
    2054:*python*) ;;                    # rerun: gateway already running
    8081:*telegram-bot-api*) ;;          # rerun: local Bot API running
    *) die "Port $p is already in use: $line — free it or pick another PORT, then rerun." ;;
  esac
done
echo "Precheck: ports 80/$PORT free (panel firewall must also allow both)"

# RAM/swap: building telegram-bot-api is RAM-heavy. If available memory +
# swap is under ~2.5 GB and the binary is not built yet, add a swapfile.
if [ ! -x /usr/local/bin/telegram-bot-api ]; then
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
apt-get install -y git cmake g++ gperf libssl-dev zlib1g-dev nginx \
  certbot python3 ufw curl iproute2
ufw allow 80/tcp || true
ufw allow "$PORT"/tcp || true
ufw deny 8081/tcp || true   # local Bot API: loopback only, never public
if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  # certbot standalone needs port 80 free; nginx default site may hold it.
  systemctl stop nginx 2>/dev/null || true
  certbot certonly --standalone -d "$DOMAIN" --non-interactive --agree-tos \
    --register-unsafely-without-email || \
    die "Certificate failed for $DOMAIN. Check: DNS-only A record points here, port 80 open in the provider panel firewall. Nothing heavy was built; fix and rerun."
fi
[ -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ] || \
  die "Certificate files missing for $DOMAIN after certbot; not continuing."
echo "Certificate OK for $DOMAIN"

# --- Secrets (only after every cheap check passed). ---
read -rp "api_id: " API_ID
read -rsp "api_hash: " API_HASH; echo
read -rsp "file bot token (BotFather): " BOT_TOKEN; echo
read -rsp "gateway secret (long random): " GATEWAY_SECRET; echo
read -rp "owner chat id (numeric): " OWNER_CHAT_ID
[ -n "$API_ID" ] && [ -n "$API_HASH" ] && [ -n "$BOT_TOKEN" ] && \
  [ -n "$GATEWAY_SECRET" ] && [ -n "$OWNER_CHAT_ID" ] || \
  die "All five values are required; rerun."

# --- Heavy part: build the local Bot API server. ---
if [ ! -x /usr/local/bin/telegram-bot-api ]; then
  git clone --recursive https://github.com/tdlib/telegram-bot-api.git /opt/telegram-bot-api
  cmake -S /opt/telegram-bot-api -B /opt/telegram-bot-api/build \
    -DCMAKE_BUILD_TYPE=Release
  cmake --build /opt/telegram-bot-api/build --target install -j"$(nproc)"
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
# Daily prune of undelivered local files (disk never fills).
cat > /etc/cron.daily/muse-file-bot-prune <<'EOF'
#!/bin/sh
find /var/lib/telegram-bot-api -type f -mtime +1 -delete 2>/dev/null || true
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
