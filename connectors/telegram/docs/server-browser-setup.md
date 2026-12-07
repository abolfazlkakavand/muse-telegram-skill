# Live browser on your own server — install guide (Ubuntu 24)

For the owner, from the phone (Termius SSH). Do it once; after that the
relay runs by itself. Use the **bigger server** (more than 1 GB RAM free).
Nothing here touches the Telegram bot or the Muse VM — everything runs
on your own server.

What you need before you start:

- A subdomain for the browser, e.g. `browser.example.com` (a free
  Let's Encrypt certificate is issued for it below; it is separate from
  any certificate another site on the same server already has).
- DNS: point that subdomain at the server (an `A` record to the server's
  IPv4). Wait a few minutes until `ping browser.example.com` answers
  from the server's IP.

## 1. Chrome

```sh
sudo apt update && sudo apt install -y wget gnupg
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt install -y ./google-chrome-stable_current_amd64.deb
google-chrome --version   # check: prints a version like 140.x
```

## 2. Node.js 22 (the relay needs Node 22 or newer; Ubuntu 24 ships 18)

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version            # check: prints v22.x
```

## 3. nginx + certbot

```sh
sudo apt install -y nginx certbot python3-certbot-nginx
sudo systemctl enable --now nginx
```

## 4. The relay code

```sh
cd ~
git clone -b claude-phase-4 https://github.com/abolfazlkakavand/muse-telegram-skill.git browser-relay
cd browser-relay/connectors/telegram/server-relay
npm install
```

## 5. Secret + systemd service

Generate the relay secret (Muse uses it to authenticate; the bot token
never goes on this server):

```sh
openssl rand -hex 32
```

Save that value — you will paste it to Muse once (step 8). Create the
service file (replace `USERNAME` with your SSH login name, and
`browser.example.com` with your subdomain):

```sh
sudo tee /etc/systemd/system/muse-browser-relay.service > /dev/null <<'EOF'
[Unit]
Description=Muse Telegram live browser relay
After=network.target

[Service]
Type=simple
User=USERNAME
WorkingDirectory=/home/USERNAME/browser-relay/connectors/telegram/server-relay
Environment=RELAY_HOST=127.0.0.1
Environment=RELAY_PORT=3000
Environment=RELAY_PUBLIC_URL=https://browser.example.com
Environment=RELAY_SECRET=PASTE_THE_SECRET_HERE
Environment=CHROME_BIN=google-chrome
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now muse-browser-relay
```

Check it:

```sh
curl -s http://127.0.0.1:3000/health
# check: {"ok":true,"chrome":true,"sessions":0,...}
sudo journalctl -u muse-browser-relay -f   # logs; Ctrl+C to leave
```

If `chrome` is `false`, Chrome did not start: run
`google-chrome --version` again and check the log lines above.

## 6. nginx + HTTPS certificate

```sh
sudo tee /etc/nginx/sites-available/browser > /dev/null <<'EOF'
server {
    listen 80;
    server_name browser.example.com;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600;
    }
}
EOF
sudo ln -s /etc/nginx/sites-available/browser /etc/nginx/sites-enabled/browser
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d browser.example.com
```

certbot asks for an email (for expiry notices) and rewrites the nginx
file to HTTPS automatically. Port 443 is shared with other sites on the
same server — nginx serves each subdomain with its own certificate, so
the other site is untouched.

Harden TLS (do this after certbot has created the `listen 443 ssl`
server block — add these lines inside that block, then reload nginx).
TLS 1.2 minimum, TLS 1.3 preferred; only AEAD ciphers with forward
secrecy (Mozilla intermediate profile). HSTS is sent by the relay
itself, so do not add it here as well:

```nginx
ssl_protocols TLSv1.2 TLSv1.3;
ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384;
ssl_prefer_server_ciphers off;
ssl_session_cache shared:SSL:10m;
ssl_session_timeout 1d;
```

```sh
sudo nginx -t && sudo systemctl reload nginx
```

Check from the phone browser: `https://browser.example.com/health`
should show `{"ok":true,"chrome":true,...}`.

## 6b. Cloudflare proxy (recommended)

Your domain is already in Cloudflare, so use it — it hides the origin IP (harder to filter from Iran) and filters attacks:

1. In the Cloudflare dashboard, set the `browser` subdomain DNS record to **Proxied** (orange cloud).
2. SSL/TLS → Overview → **Full (strict)** (Cloudflare still checks the Let's Encrypt certificate on the server).
3. Network → **WebSockets: On**.
4. Done — the address stays `https://browser.example.com` (port 443, one of Cloudflare's HTTPS ports).

Optional, stronger — **Authenticated Origin Pulls**: after this, only
Cloudflare itself can reach your origin; a direct connection to the
server's IP is refused. In the dashboard: SSL/TLS → Origin Server →
Authenticated Origin Pulls: **On**. Then put Cloudflare's origin-pull
CA certificate on the server and require it in nginx:

```sh
sudo mkdir -p /etc/nginx/certs
sudo curl -fsSL https://developers.cloudflare.com/ssl/static/authenticated_origin_pull_ca.pem -o /etc/nginx/certs/cloudflare-origin-pull.crt
```

Add these two lines inside the `listen 443 ssl` server block, then
`sudo nginx -t && sudo systemctl reload nginx`:

```nginx
ssl_client_certificate /etc/nginx/certs/cloudflare-origin-pull.crt;
ssl_verify_client on;
```

Behind the orange cloud the port must be one of Cloudflare's HTTPS
ports (443, 2053, 2083, 2087, 2096, 8443) — 443 and the 8443 fallback
both qualify.

Note: Cloudflare closes a WebSocket after ~100 seconds with no data in either direction, and may drop it when its edge restarts. The relay sends heartbeats and the WebApp reconnects automatically to the same session, so a drop looks like a brief pause, not a lost browser.

## 6c. Optional: bind the WebApp to your Telegram account (initData check)

By default the session link (id + token) is the only thing guarding
the WebApp. This step adds a second check: the relay also verifies
Telegram's own signature (`initData`), so even if a session link ever
leaks, only your Telegram account can open the socket.

The relay must NEVER hold the bot token itself — only its SHA-256
hash, which can verify signatures but cannot call the Bot API:

```sh
set +o history   # keep the token out of the shell history
printf '%s' 'PASTE_BOT_TOKEN_HERE' | sha256sum
set -o history
# copy only the 64-hex output, never the token itself
```

Get the token from @BotFather (`/mybots` → your bot → API Token).
Then add two lines to the service file (`Environment=` section) and
restart the relay:

```
Environment=TELEGRAM_BOT_TOKEN_SHA256=<the 64-hex hash>
Environment=TELEGRAM_OWNER_ID=<your Telegram user id>
```

`TELEGRAM_OWNER_ID` is optional: without it, any genuine Telegram
account with the link can connect; with it, only yours can. Your user
id is the id of your private chat with the bot.

```sh
sudo systemctl restart muse-browser-relay
```

## 7. Firewall

```sh
sudo ufw allow 443/tcp
sudo ufw allow 80/tcp   # only for certbot renewals
```

## 8. Connect the skill

In the Muse chat (private, never in a group):

1. `config set relay_url https://browser.example.com`
2. `server-browser set-secret` — paste the secret from step 5 on stdin
   (the command never prints it back).
3. `server-browser call GET /health` — check: `{"ok":true,"chrome":true,...}`

Then say «مرورگر زنده رو باز کن» to the bot and test it live.

## 9. Live test (do all four)

1. **Muse drives it:** «مرورگر زنده رو باز کن و فلان سایت رو سرچ کن» —
   the page changes in the WebApp without you touching it.
2. **Takeover:** tap/type in the WebApp — control flips to you and
   Muse's commands pause (it tells you so); tap «برگردان به میوز» and
   Muse continues.
3. **Close and reopen:** close the WebApp, tap the button again — the
   same browser and page are still there.
4. **Password typing:** open a login page and type the password in the
   WebApp — it goes straight to the browser, never through chat.

## 10. If port 443 cannot be used (fallback)

If 443 is not available at all on this server, run the relay with
direct TLS on 8443 instead of nginx:

```sh
sudo certbot certonly --standalone -d browser.example.com
# then in the service file, replace RELAY_PORT/RELAY_PUBLIC_URL with:
#   Environment=RELAY_PORT=8443
#   Environment=RELAY_PUBLIC_URL=https://browser.example.com:8443
#   Environment=RELAY_TLS_CERT=/etc/letsencrypt/live/browser.example.com/fullchain.pem
#   Environment=RELAY_TLS_KEY=/etc/letsencrypt/live/browser.example.com/privkey.pem
sudo ufw allow 8443/tcp
```

Note: the WebApp page is loaded by your phone, not by Telegram's servers, so the webhook port list (443/80/88/8443) does not apply here — any free HTTPS port works in principle, including 2087. 8443 is the usual fallback. 443 stays preferred because the URL is cleaner and no network ever blocks it; some mobile networks or Wi-Fi may block unusual ports.

## Day-to-day

```sh
sudo systemctl status muse-browser-relay   # is it running?
sudo systemctl restart muse-browser-relay  # restart it
sudo journalctl -u muse-browser-relay -n 50  # recent logs
```

- Updating the relay: `cd ~/browser-relay && git pull && cd
  connectors/telegram/server-relay && npm install && sudo systemctl
  restart muse-browser-relay`.
- The Chrome profile (logins) lives in `chrome-profile/` next to
  `server.js`; it survives relay restarts.
- A relay restart loses open sessions (in-memory); Chrome keeps
  running and the relay re-attaches to it.
