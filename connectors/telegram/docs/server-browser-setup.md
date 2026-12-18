# Live browser on your own server — install guide (Ubuntu 24)

For the owner, from the phone (Termius SSH). Do it once; after that the
relay runs by itself. Use the **bigger server** (more than 1 GB RAM free).
Nothing here touches the Telegram bot or the Muse VM — everything runs
on your own server.

## The one-command installer (recommended)

After steps 1–3 below (Chrome, Node 22, DNS), the rest is one
command — precheck, certificate via nginx webroot + deploy hook
(renewal never needs port 80 free), hidden secret prompt, systemd
unit, restart and a `/health` check, with a backup of the previous
state and automatic rollback if anything fails:

```sh
cd ~/browser-relay   # the clone from step 5; clone it first if needed
DOMAIN=browser.example.com PORT=2053 \
  sudo -E bash connectors/telegram/hooks/browser-relay-setup.sh
```

Rerunning it is safe: an existing relay secret is preserved and
never re-asked. Manual rollback:
`sudo bash connectors/telegram/hooks/browser-relay-setup.sh --rollback`.
Updating later is likewise one command with backup, health check
and automatic rollback:
`sudo bash connectors/telegram/hooks/browser-relay-update.sh`.
The manual steps 4–7 below stay as the reference for what the
installer does (and the fallback if it ever refuses).

What you need before you start:

- A subdomain for the browser, e.g. `browser.example.com` (a free
  Let's Encrypt certificate is issued for it below; it is separate from
  any certificate another site on the same server already has).
- DNS: point that subdomain at the server (an `A` record to the server's
  IPv4). Wait a few minutes until `ping browser.example.com` answers
  from the server's IP.
- One main HTTPS port free on the server — **443 is preferred** (cleanest
  URL, never blocked by networks). If 443 is busy, use **8443 or 2053**;
  both work behind the Cloudflare proxy. **7443 does NOT work behind the
  proxy**: Cloudflare's HTTPS ports are only 443, 2053, 2083, 2087, 2096, 8443 — with the proxy off (DNS only) any free port works. If
  443 is already used by something else (for example Xray), that is
  fine: just use 2053 or 8443 with direct TLS, no nginx sharing needed.
  The examples below use port **2053**.

## 1. Chrome

```sh
sudo apt update && sudo apt install -y wget gnupg
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt install -y ./google-chrome-stable_current_amd64.deb
google-chrome --version   # check: prints the current stable version
# Keep Chrome on the current stable (Google ships a new major
# roughly monthly and sign-in checks reject old versions):
#   sudo apt update && sudo apt install -y --only-upgrade google-chrome-stable
# then restart the relay and kill Chrome so the new binary runs
# (see Day-to-day). Check the version again after upgrading.
# Xvfb: Chrome runs HEADED under this virtual display so it looks
# like a normal desktop browser — Google sign-in refuses headless
# Chrome ("This browser or app may not be secure"). Without xvfb
# the relay falls back to headless. Honest limit: headed mode is
# necessary but NOT sufficient for Google sign-in — Google also
# refuses browsers it judges automation-controlled and datacenter
# IPs, so sign-in may still be refused in this relay even when
# everything here is correct. That is Google's policy decision,
# not a relay bug; use your phone's Chrome for Google accounts.
sudo apt install -y xvfb
# Mesa is OPTIONAL now: performance-first defaults launch stock
# headed Chrome with no ANGLE flag and no Mesa env pins (the
# Mesa/WebGL stack never produced WebGL on the reference server
# and pressured its 2 vCPUs). Install Mesa only if you explicitly
# want the CHROME_ANGLE=gl/gl-egl WebGL A/B in Day-to-day:
#   sudo apt install -y libgl1-mesa-dri libglx-mesa0 libegl-mesa0 libvulkan1
# Do NOT use --enable-unsafe-swiftshader: it lowers Chrome's
# security for untrusted content, and this browser signs in to
# accounts.
# Fonts: a bare server ships ~20 fonts; a desktop ships hundreds.
# The font list is a fingerprint signal, and missing fonts also
# break Persian/Arabic/emoji rendering. Install a normal
# Ubuntu-desktop-like set:
sudo apt install -y fonts-dejavu-core fonts-dejavu-mono \
  fonts-liberation fonts-noto-core fonts-noto-color-emoji \
  fonts-noto-mono fonts-ubuntu fonts-freefont-ttf \
  fonts-opensymbol fonts-urw-base35
# Optional, large: fonts-noto-cjk (Chinese/Japanese/Korean).
```

## 2. Node.js 22 (the relay needs Node 22 or newer; Ubuntu 24 ships 18)

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version            # check: prints v22.x
```

## 3. DNS + Cloudflare (the proxy dance)

Your domain is already in Cloudflare, so use it — it hides the origin IP
(harder to filter from Iran) and filters attacks:

1. In the Cloudflare dashboard, set the `browser` subdomain DNS record to
   **Proxied** (orange cloud).
2. To get the certificate (step 4), the proxy must be **OFF** for a
   moment: set the record to **DNS only** (grey cloud). Let's Encrypt
   checks the domain directly and cannot do that through the proxy.
3. After the certificate is issued, set the record back to **Proxied**
   (orange cloud) and leave it there.
4. SSL/TLS → Overview → leave it on **Full** — do NOT switch the zone to
   **Full (strict)**. That setting applies to your whole domain and would
   break any other subdomain whose origin has no valid certificate.
   "Full" is enough here: the relay's own certificate is valid and the
   connection is still encrypted.
5. Network → **WebSockets: On** (it is on by default).

Note: Cloudflare closes a WebSocket after ~100 seconds with no data in either direction, and may drop it when its edge restarts. The relay sends heartbeats and the WebApp reconnects automatically to the same session, so a drop looks like a brief pause, not a lost browser.

## 4. Certificate (proxy OFF, port 80 free)

```sh
sudo apt install -y certbot
sudo certbot certonly --standalone -d browser.example.com
```

certbot asks for an email (for expiry notices). It saves the certificate
at `/etc/letsencrypt/live/browser.example.com/fullchain.pem` (+
`privkey.pem`). **Now set the Cloudflare record back to Proxied (orange
cloud).**

## 5. The relay code

```sh
cd ~
git clone https://github.com/abolfazlmsr/muse-telegram-skill.git browser-relay   # main branch: current relay; `git pull` updates it
cd browser-relay/connectors/telegram/server-relay
npm ci
```

## 6. Secret + certificate copy + systemd service

Generate the relay secret (Muse uses it to authenticate; the bot token
never goes on this server):

```sh
openssl rand -hex 32
```

Save that value — you will paste it to Muse once (step 8).

The Let's Encrypt files are root-only and the relay runs as your user, so
copy them — and refresh the copy on every renewal with a deploy hook:

```sh
sudo mkdir -p /etc/ssl/browser-relay
sudo cp /etc/letsencrypt/live/browser.example.com/fullchain.pem /etc/ssl/browser-relay/
sudo cp /etc/letsencrypt/live/browser.example.com/privkey.pem /etc/ssl/browser-relay/
sudo chown -R $USER:$USER /etc/ssl/browser-relay
sudo chmod 600 /etc/ssl/browser-relay/privkey.pem
sudo tee /etc/letsencrypt/renewal-hooks/deploy/browser-relay.sh > /dev/null <<'EOF'
#!/bin/sh
cp /etc/letsencrypt/live/browser.example.com/fullchain.pem /etc/ssl/browser-relay/
cp /etc/letsencrypt/live/browser.example.com/privkey.pem /etc/ssl/browser-relay/
chown -R ubuntu:ubuntu /etc/ssl/browser-relay
chmod 600 /etc/ssl/browser-relay/privkey.pem
systemctl restart muse-browser-relay
EOF
sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/browser-relay.sh
```

(Replace `ubuntu` in the hook with your SSH login name if it is different.)

Put the secret in a root-only environment file first — never in the
unit file, which any local user can read (mode 0644):

```sh
sudo tee /etc/muse-browser-relay.env > /dev/null <<'EOF'
RELAY_SECRET=PASTE_THE_SECRET_HERE
EOF
sudo chown root:root /etc/muse-browser-relay.env
sudo chmod 600 /etc/muse-browser-relay.env
```

Create the service file (replace `USERNAME` with your SSH login name, and
`browser.example.com` with your subdomain). The relay serves direct TLS
on 2053 — no nginx in front:

```sh
sudo tee /etc/systemd/system/muse-browser-relay.service > /dev/null <<'EOF'
[Unit]
Description=Muse Telegram live browser relay
After=network.target

[Service]
Type=simple
User=USERNAME
WorkingDirectory=/home/USERNAME/browser-relay/connectors/telegram/server-relay
Environment=RELAY_HOST=0.0.0.0
Environment=RELAY_PORT=2053
Environment=RELAY_PUBLIC_URL=https://browser.example.com:2053
EnvironmentFile=/etc/muse-browser-relay.env
Environment=RELAY_TLS_CERT=/etc/ssl/browser-relay/fullchain.pem
Environment=RELAY_TLS_KEY=/etc/ssl/browser-relay/privkey.pem
Environment=CHROME_BIN=google-chrome
# Timezone MUST match the SERVER/IP location, not your home:
# detectors flag browser-timezone vs IP-timezone mismatch as
# proxy/VPN evidence. America/New_York fits a US-East/Ohio
# server; change it to your server's zone if it is elsewhere
# (e.g. Europe/Berlin). This is also the relay's default when
# unset; CHROME_TIMEZONE=off disables it (not recommended).
Environment=CHROME_TIMEZONE=America/New_York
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
curl -sk https://127.0.0.1:2053/health
# check: {"ok":true,"chrome":true,...}
sudo journalctl -u muse-browser-relay -f   # logs; Ctrl+C to leave
```

If `chrome` is `false`, Chrome did not start: run
`google-chrome --version` again and check the log lines above.

Check from the phone browser: `https://browser.example.com:2053/health`
should show `{"ok":true,"chrome":true,...}`.

## 7. Firewall

```sh
sudo ufw allow 2053/tcp
sudo ufw allow 80/tcp   # only for certbot renewals
```

If the server is on a cloud panel (for example AWS Lightsail), open the
same port in its firewall too.

## 8. Connect the skill

In the Muse chat (private, never in a group):

1. `config set relay_url https://browser.example.com:2053` — this is
   the first (default) relay.
2. `server-browser set-secret` — paste the secret from step 6 on stdin
   (the command never prints it back).
3. `server-browser call --method GET --path /health` — check: `{"ok":true,"version":"3.7.0","chrome":true,...}` (`doctor` also shows the skill version and each relay version; a relay reports a new version only after you pull and restart it)

Then say «مرورگر سرور رو باز کن» to the bot and test it live.

**More than one server:** you can add as many relays as you want.
Each relay is its own server with its own secret — install the relay on
each server exactly as above (steps 1–7), then in the Muse chat:

1. `server-browser relay-add --name <name> --url https://<subdomain>` —
   a short name, e.g. `سرور دوم` (keep it short: it travels inside a
   button tap).
2. `server-browser set-secret --relay <name>` — paste that server's
   secret on stdin.
3. `server-browser relay-list` — lists the relays (names and URLs only,
   never secrets). `server-browser relay-remove --name <name>` removes one.

The first relay you added stays the default: `server-browser call`
without `--relay` uses it, and `config relay_url` always mirrors its
URL. When the owner taps `/browser` and picks the own-server browser,
the bot lists the relays by name to choose from; `/openmebrowser`
always opens the browser that was picked last.

**Relay-client note (why the skill reaches the relay at all):** the Muse
VM reaches the internet only through an authenticated egress proxy, and
Cloudflare refuses the default Python-urllib user agent (error 1010).
The skill's relay client therefore goes through the environment proxy
with its credentials and sends a browser User-Agent (`_relay_opener()`
in `bin/telegram.py`). If a relay call fails from the skill while `curl`
from the server works, the proxy or the user agent is the first place to
look — never paste the relay secret in chat.

## 9. Live test (do all four)

1. **Muse drives it:** «مرورگر سرور رو باز کن و فلان سایت رو سرچ کن» —
   the page changes in the WebApp without you touching it.
2. **Takeover:** tap/type in the WebApp — control flips to you and
   Muse's commands pause (it tells you so); tap «برگردان به میوز» and
   Muse continues.
3. **Close and reopen:** close the WebApp, tap the button again — the
   same browser and page are still there. (Or tap `/openmebrowser`: it sends
   the button again with a fresh token, no Muse wake.)
4. **Password typing:** open a login page and type the password in the
   WebApp — it goes straight to the browser, never through chat.
5. **Dashboard:** tap `/panel` in the bot's private chat — a
   «📊 پنل وضعیت» button opens the mini-app dashboard on the same
   subdomain/port (path `/panel`): connection, usage, alarms
   (Jalali), browser state and versions, with a refresh button.
   Snapshot only, zero tokens. (Relay older than 3.8.0? The bot
   says the relay must be updated first — see Day-to-day.)

**Browser controls:** the WebApp works like a desktop browser. The top
row is a tab strip — tap a tab to switch to it, × to close it, ＋ to
open a new Google tab (closing the last tab opens a fresh one, so the
browser is never left with no tab). Below it, the toolbar has one back
← button — it walks the tab's real history and is greyed out when
there is nothing to go back to — and reload ↻, an address bar — type
a URL to open it, or search words to Google them — and a ☰ menu (open
the page in the phone's browser, reconnect, close the browser). The
bottom button is a toggle: while you hold control it reads «برگردان
به میوز», and while Muse holds it, «برگردان به کنترل دستی». Only the
active tab's picture is streamed to your phone; Muse's commands and
the skill's `server-browser call` actions (back/forward/reload,
navigate, tabs) always act on the active tab too.

## 10. Other ports (443 free? 8443?)

- **443 free on your server:** prefer it — the URL has no port in it.
  Same direct-TLS setup, only the service file changes:
  `RELAY_PORT=443` and `RELAY_PUBLIC_URL=https://browser.example.com`
  (no `:443`), plus `sudo ufw allow 443/tcp`. No nginx is needed either.
- **8443:** the other fallback behind the proxy — same as 2053, only the
  port number changes.
- **Behind the proxy you must pick from 443, 2053, 2083, 2087, 2096, 8443.**
  With the proxy off (DNS only) any free port works in principle.
  Note: the WebApp page is loaded by your phone, not by Telegram's
  servers, so the webhook port list (443/80/88/8443) does not apply here.

## 11. Panel secret + egress firewall (one step)

Since v3.9.27 the panel secret is mandatory: without
`TELEGRAM_INITDATA_SECRET_HEX`, `/panel` fails closed (an unsigned
initData claim is never authorization) and `doctor` warns, while the
browser relay itself keeps running. The egress firewall is the
kernel layer that stops a page reaching the server's own network
even if DNS flips public -> private between check and connect
(DNS rebinding) or a WebSocket slips past the in-code guards. That
needs Chrome running as a **dedicated user** different from the
relay service user — blocking the relay user's own egress would also
block relay -> Chrome CDP on loopback and break the browser.

Do both in one step on the browser server:

```sh
cd ~/browser-relay && git pull
sudo OWNER_ID=<your Telegram user id> bash connectors/telegram/hooks/browser-relay-hardening.sh
```

What it does, in order:

1. Backs up the relay unit, env file and any previous hardening
   files under `/var/backups/muse-browser-relay-hardening/<time>/`.
2. Asks for the **main bot token** with hidden terminal input (get
   it from @BotFather; never paste it in chat). It computes only
   `HMAC-SHA256(key="WebAppData", msg=token)`, stores that 64-hex
   value in the relay's root-only env file (mode 0600), and unsets
   the token. The env file is discovered from the unit/drop-ins
   (`EnvironmentFile=`); if your install keeps every setting as
   `Environment=` in the unit and has no env file, the script
   creates `/etc/muse-browser-relay.env` and references it from
   the hardening drop-in, leaving existing settings untouched
   (check the layout read-only with `--discover-env`). The relay
   never holds the bot token itself: the HMAC can verify Telegram
   signatures but cannot call the Bot API.
3. Creates the `muse-chrome` system user and **copies** the existing
   Chrome profile to `/home/muse-chrome/chrome-profile` (logins are
   preserved; the original profile is left untouched for rollback).
4. Installs `muse-chrome.service` running headed Chrome under Xvfb
   with the same flags/geometry as the relay launch (1280x900
   window, stock compositing, 2 raster threads), so browser size,
   touch and zoom behaviour do not change. CDP stays on
   `127.0.0.1` only.
5. Adds a relay drop-in: `CHROME_EXTERNAL=1` (the relay attaches to
   that Chrome and **never spawns a fallback** as the relay user —
   a fallback would bypass the firewall), the new profile path,
   `TELEGRAM_OWNER_ID`, and `EGRESS_FIREWALL_ACTIVE=1`.
6. Applies the nftables egress rules for `muse-chrome` only:
   loopback/private/CGNAT/link-local (incl. `169.254.169.254`)/
   multicast/reserved destinations are dropped, allowing only DNS
   to the systemd-resolved stub (`127.0.0.53:53`).
7. Restarts Chrome + relay and verifies `/health` reports
   `chrome: true`, `panel_initdata_configured: true` and
   `egress_firewall_configured: true`, the firewall table is live,
   and the dedicated user cannot reach loopback itself.

Any failure after changes begin rolls back automatically to the
backed-up unit/env/firewall state. Manual rollback and verify:

```sh
sudo bash connectors/telegram/hooks/browser-relay-hardening.sh --rollback
sudo bash connectors/telegram/hooks/browser-relay-hardening.sh --verify
sudo bash connectors/telegram/hooks/browser-egress-firewall.sh --rollback   # firewall only
```

After it succeeds, test in Telegram: `/panel` opens the dashboard,
then open the server browser and check zoom/touch. On AWS, also
require IMDSv2 with hop limit 1 for the instance
(`aws ec2 modify-instance-metadata-options --http-tokens required
--http-put-response-hop-limit 1 --instance-id <id>`) so metadata
credentials cannot be reached through a forwarded hop.

Notes:

- A session token is valid for 2 hours from creation, even while
  actively used (the socket closes with 4401 "token expired") — open
  a fresh browser from the bot for a new link. Deliberate security
  property; activity does not extend it.
- `TELEGRAM_OWNER_ID` binds initData to your account only. Your user
  id is the id of your private chat with the bot.
- The old variable `TELEGRAM_BOT_TOKEN_SHA256` held SHA256(bot
  token): that is the login-widget scheme and does NOT verify a
  Mini App initData — the relay refuses to start if it is set.
- Until hardening is done, `doctor` keeps warning honestly — the
  in-code SSRF guards still apply; this layer is defense in depth.

## Why no nginx here

The relay serves direct TLS itself (TLS 1.2 minimum, TLS 1.3 preferred,
Mozilla intermediate ciphers, HSTS and security headers sent by the
relay), so no reverse proxy is needed. Cloudflare's Authenticated Origin
Pulls needs a proxy in front that verifies the client certificate, so it
does not apply to this direct-TLS setup; the relay's per-session tokens,
short-lived WebApp tokens, auth lockout, WSS-only WebSockets and Origin
check cover the connection instead.

Because the relay is directly exposed, it ignores forwarded headers
(`CF-Connecting-IP`, `X-Forwarded-For`) by default: anyone on the
internet can forge them, and a forged header used to pick the auth
lockout key (an attacker could lock the owner out with the correct
secret). The lockout keys on the direct socket address instead. Only
set `TRUST_PROXY=1` in the service file if a proxy you control
(nginx or Cloudflare) terminates in front of the relay — then the
headers from that proxy are believed.

## Day-to-day

```sh
sudo systemctl status muse-browser-relay   # is it running?
sudo systemctl restart muse-browser-relay  # restart it
sudo journalctl -u muse-browser-relay -n 50  # recent logs
```

- Updating the relay (backup + health check + automatic rollback):
  `cd ~/browser-relay && sudo bash
  connectors/telegram/hooks/browser-relay-update.sh`. It records
  the current commit, backs up unit/env/hook/cert copy, pulls
  fast-forward only, runs `npm ci`, restarts and checks `/health`;
  on any failure the previous version is restored and restarted.
  Manual rollback:
  `sudo bash connectors/telegram/hooks/browser-relay-update.sh --rollback`.
  (Cloned an old release tag instead of `main`? `git pull` fails on
  a detached tag checkout — run `git fetch origin && git checkout
  main` once first.)
- Updating Chrome (do this regularly — a stale Chrome is both a
  security risk and a sign-in refusal reason):
  `sudo apt update && sudo apt install -y --only-upgrade google-chrome-stable && google-chrome --version`,
  then `sudo systemctl restart muse-browser-relay && pkill -x chrome`
  so the next browser session launches the new binary.
- WebGL is not part of the performance-first default (stock
  headed Chrome, no ANGLE/Mesa pins). To A/B it explicitly,
  install the Mesa packages from step 1, set
  `Environment=CHROME_ANGLE=gl` (or `gl-egl`), restart the relay,
  `pkill -x chrome`, then check `https://browserleaks.com/webgl`.
  If it still says "disabled or unavailable", diagnose one
  variable at a time:
  `sudo apt install -y mesa-utils && DISPLAY=:99 LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B`
  (renderer should be llvmpipe), and open `chrome://gpu` in the
  WebApp for Chrome's own graphics status. Change one thing per test;
  never use `--enable-unsafe-swiftshader` or `--no-sandbox` to
  force it — both lower security for a browser that signs in to
  real accounts.
- The Chrome profile (logins) lives in `chrome-profile/` next to
  `server.js`; it survives relay restarts.
- A relay restart also clears the dashboard snapshot/panel token
  (in-memory): tap `/panel` again (or wait for the watchman's next
  snapshot push) and it is back.
- A relay restart loses open sessions (in-memory) and stops Chrome
  with them: Chrome is a child of the relay process, so stopping the
  service stops Chrome too, and the relay closes Chrome when it
  shuts down. Open a fresh browser from the bot afterwards. (If a
  Chrome somehow outlives the relay, the relay re-attaches to the
  one already listening on the DevTools port when it starts.)
