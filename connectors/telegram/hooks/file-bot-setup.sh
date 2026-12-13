#!/usr/bin/env bash
# Sweden file-bot server setup. Run ON the Sweden server as root/sudo.
# Asks for api_id/api_hash/bot token/gateway secret interactively;
# nothing is printed back and secrets land in 0600 files only.
# Layout: telegram-bot-api --local on 127.0.0.1:8081 (never public),
# file-gateway.py on 127.0.0.1:2054, nginx TLS on :2053 in front.
set -euo pipefail
DOMAIN="${DOMAIN:-abolmsrp.cv}"
read -rp "api_id: " API_ID
read -rsp "api_hash: " API_HASH; echo
read -rsp "file bot token (BotFather): " BOT_TOKEN; echo
read -rsp "gateway secret (long random): " GATEWAY_SECRET; echo
read -rp "owner chat id (numeric): " OWNER_CHAT_ID

apt-get update
apt-get install -y git cmake g++ gperf libssl-dev zlib1g-dev nginx \
  certbot python3 ufw curl
if [ ! -x /usr/local/bin/telegram-bot-api ]; then
  # Build is RAM-heavy on small VPSes; add swap if needed beforehand.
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

# TLS cert for the domain (DNS must already point here, DNS-only).
certbot certonly --standalone -d "$DOMAIN" --non-interactive --agree-tos \
  --register-unsafely-without-email || true
cat > /etc/nginx/sites-available/muse-file-bot <<EOF
server {
    listen 2053 ssl;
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
nginx -t && systemctl reload nginx
ufw allow 2053/tcp || true
ufw deny 8081/tcp || true   # local Bot API: loopback only, never public
systemctl daemon-reload
systemctl enable --now telegram-bot-api muse-file-gateway
echo "Done. Health: curl https://$DOMAIN:2053/health"
echo "IMPORTANT: call logOut for the file bot on the cloud BEFORE first"
echo "local login, and never poll it from cloud and local at once."
