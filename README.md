# Muse Telegram Skill

[نسخهٔ فارسی](README.fa.md)

Chat with your Muse from Telegram, in real time, through your own bot. It runs on your Muse allowance only: no server, no API key, no subscription.

## What you get

- Replies in a few seconds, with a typing indicator that stays active while Muse is working on your message (up to 2 minutes).
- Near-zero cost while idle. A background watchman waits on Telegram for free; Muse only wakes when messages arrive (batched within a few seconds, delivered at least once).
- Text with message effects via `--format md` (bold, italic, underline, strikethrough, spoiler, quote/expandable quote, links, and tap-to-copy inline code / code blocks for commands and ids; strong Markdown is auto-rendered even without the flag, and a formatting rejection falls back to clean plain text, never raw markers), photos, documents, video, audio, voice (ogg/opus), animations/GIF, stickers, locations and 2–10-item albums both ways, reply/forward/album context, URL and interactive callback buttons, edit, delete, reactions.
- Tidy formatting everywhere: any message that needs structure is sent organized (title, sections, bullets) or as a Rich Message for reports/lists/comparisons/update info (`sendRichMessage`, right-to-left for Persian, automatic fallback to the tidy classic format) — never a wall of text; short plain answers stay plain. visual work reports (key browser screenshots as one album, owner private chat only), and contextual option buttons when there is a real choice — not on every message.
- Live status for longer work in your private chat: one message shows what Muse is doing in Persian (`⏳ میوز داره تو وب جستجو می‌کنه…`), edited as steps change, with an elapsed timer and a «لغو کردن ✕» cancel button only you can use. The text is written by Muse itself (the Muse app's header log is not accessible, so nothing is faked and there is no fake percentage); edits are throttled, the timer refreshes every 5 seconds, the status is deleted after the answer, and «لغو شد» is shown only after the work has really stopped. Work-like messages (a link, or download/file/build/fix/research/… in Persian or English) are never treated as plain chat: Muse starts the status first, and if it ever misses, the watchman auto-starts the same status after 6 seconds unanswered (15 seconds for any other private message) and auto-deletes it once the answer is acknowledged — unless you tapped cancel. Completed work is tombstoned: a redelivered message never re-runs the job, recreates the status, or resends the file.
- Smart polls: Muse can send a poll (anonymous by default — totals only; non-anonymous, multiple-answer and quiz polls supported) and the watchman collects votes locally at zero token cost, waking Muse once when the poll closes or at a deadline you set, with the final results for analysis. Vote changes and retractions are handled.
- Private group replies: in a group Muse judges whether an answer is public or only for the asker (defaulting to private when unsure, and asking «فقط برای خودت نمایش داده بشه یا بقیه هم ببینن؟» when it matters). A private-intended reply can never be posted to the group by mistake: it goes as an ephemeral message when Telegram allows it (bot is a group admin, or within 15 seconds of the asker's tap) and otherwise fails closed to a private DM. Ephemeral delivery is not guaranteed — an offline member may miss it — so important content goes by DM.
- Scheduled reminders and wake-ups (`schedule add/list/remove`): static reminders cost zero tokens; wake schedules trigger Muse on time. Jalali (Shamsi) dates are accepted and displayed in Persian (e.g. «۲۱ آذر ۱۴۰۵»), with monthly and every-N-days recurrence alongside once/daily/weekly.
- Pairing your way: at install Muse asks «برای نصب کدوم روش رو انتخاب میکنی؟ ۱ نصب دستی ۲ نصب با لینک مستقیم» — type an 8-digit code, or tap a one-time `t.me/<bot>?start=…` link. A link tap alone never pairs anyone: Muse shows you the tapping account in the app and pairs it only after you confirm it is really you, so a leaked link is useless to a stranger.
- Safe updates: once a day the watchman checks GitHub — both the `main` branch and the latest Release, whichever is newer (zero tokens, no account needed) and, when a new version is out, tells you in Telegram with a tidy Rich Message — «🆕 نسخه جدید اسکیل تلگرام اومد», the new/current version lines, a short deduped bullet list of changes and «بله نصب کن» / «خیر نصب نکن» / «بعدا یادآوری کن» buttons on the rich message itself (tidy classic text with the same buttons if Telegram rejects the rich form; a newer release supersedes an unanswered older notify, whose buttons then install nothing). Installing asks twice (the second time warns the connection drops for a few minutes), backs up the current skill and state first, verifies the new code, and rolls back automatically on any failure («آپدیت نشد» with the reason) — a failed update never leaves you disconnected. Success says «نسخه جدید X با موفقیت نصب شد». A server-browser relay that is behind gets a ready copyable update command for your server (only when a relay is configured); it is never pushed remotely.
- Disconnect without losing everything: before a chat is unpaired (`revoke`) or the bot is removed from a group, its alarms, group settings and safe settings are saved to a local backup first (never secrets; newest 3 per chat, at most 20 kept). When you re-pair the same chat, Muse asks «پشتیبان قبلی هست، برگردانمش؟» and restores only on your explicit yes — without duplicating alarms, and one-time alarms whose moment passed while disconnected are skipped and reported, never fired late. Saying no keeps the backup for later.
- `/panel` (private chat only, «پنل وضعیت میوز» in the Persian menu) — **only if you activated the server browser (your own relay)**: a mini-app dashboard inside Telegram on the same subdomain and port as the browser WebApp (path `/panel`, no new port, no conflict) showing connection/watchman state, skill and relay versions, paired chats, alarms with Jalali dates, recorded usage, browser session state and update availability at a glance, with a «🔄 تازه‌سازی» refresh button. It is a snapshot (refreshed by the watchman every few minutes and on every `/panel` tap), never live-ticking, and costs zero model tokens. The watchman answers `/panel` natively: it mints a 2-hour panel token, registers only its hash plus your paired owner id with your relay over the authenticated relay channel, and sends the WebApp button; the page must present that token and Telegram `initData` for your account (with Telegram's signature verified against `TELEGRAM_INITDATA_SECRET_HEX`, which is mandatory for the panel — without it `/panel` stays closed (fail-closed) while the browser keeps working). **Without a server relay there is no panel**: it is not in the menu and is never offered — add a server browser (below) and it appears automatically.
- `/checkupdate` (private chat only, «بررسی نسخهٔ جدید» in the Persian menu): tap it any time to check for a new version right now instead of waiting for the daily check. The bot acks «دارم بررسی می‌کنم…» instantly and checks natively at zero tokens (no Muse wake), comparing your version with both the `main` branch and the latest GitHub Release: a new version brings the usual install question with buttons, up to date gets a short «آخرین نسخه نصبه» with the version, and a failed check (for example GitHub rate limit) is reported honestly with retry guidance.
- `/data` (private chat only): asks «بله ارسال کن ✅» / «خیر ارسال نکن ❌» natively at zero tokens; on yes, Muse sends a tidy bundle of your important info (memory, settings/alarms summary, selected files) in one file under 50 MB, split into ordered parts if larger. Secrets/state are never included, and it is honestly not the official in-app «Download your agent data» export.
- Scoped bot menus synced automatically via `setMyCommands`: private chats get the full 16-command menu by default (18 when a server browser or Notte is configured, 19 with a server relay), groups a minimal menu (`/start`, `/status`, `/help`, `/pair`), each in English and Persian (`language_code: fa`, Persian descriptions): grouped by category — `/start`, `/help`, `/status`, `/used`, `/task`, `/alarms`, `/browser` (plus `/openmebrowser`, `/closemebrowser` only when a server browser or Notte is configured, and `/panel` only with a server relay, right after it), `/new`, `/stop`, `/clear`, `/memory`, `/data`, `/chats`, `/events`, `/checkupdate`, `/pair`.
- Group controls: only the owner can add the bot (unauthorized adds leave immediately), three per-group modes (`owner`, `everyone`, `allowlist`), `/muse` trigger filter to avoid wasting tokens on normal group chat, and hourly rate limits. When the owner adds the bot, it first asks what Muse's job in the group is: answering questions or group control.
- Self-healing: an optional watchdog respawns the watchman detached at zero model tokens if Muse restarts, retries crash/permanent failures forever with sparse backoff, and never disables itself. Only important disconnect/connect transitions are announced: manual/update immediately, and a sustained outage of 5 minutes or more gets exactly one disconnect notice plus its recovery; shorter network/self-heal/environment-restart events are journal-only and summarized once at 09:00 local time for the previous day (rapid repeats coalesced, transient 409s silent). Transient Telegram outages are retried without restarts or giving up (`max_errors=0` by default) with fast bounded backoff (1/2/4/8/15/30s for network/5xx errors, 10/20/30s for 409 Conflict, Telegram's `retry_after` for 429), so a brief network reset recovers silently instead of triggering a spurious recovery notice; after 30 minutes a `long_outage` event is logged, and a real outage of 5 minutes or more gets a «Connection is back» notice when it returns. Health is scoped to the current watchman process, so a previous process's stale error timing can never be announced as a new sustained outage.
- Long-chat protection: after about 50 messages Muse saves a short memory and continues in a fresh chat, so each wake-up stays cheap. It asks first: it warns you with buttons, you can postpone the change by 10 or 20 messages, and you choose whether the fresh chat gets a full summary or only the main memory.
- Usage alerts: Muse tells you in Telegram when the weekly quota passes 20, 40, 60, 80, 95 and 100 percent, when your extra tokens run low, and when the quota resets.
- Safe by design: only chats paired with a one-time code or groups added by the owner can talk to Muse, every message-changing write (send, edit, delete, files, schedules) needs confirmation in code, sensitive changes (pairing, revoke, settings, group mode, memory, relay add/remove/secret, alarm delete) need a real owner tap in Telegram bound to that exact operation, repeated delivery does not repeat side effects when the agent reuses its operation id, and the bot token is never visible. Details in [SECURITY.md](SECURITY.md).

## How it works

```
you (Telegram) -> your bot -> watchman (background process, free) -> wakes Muse -> Muse replies through the bot
```

Muse has no inbound webhook, so something has to be listening. The watchman is a small background process in your Muse environment that long-polls Telegram. Waiting costs no model tokens; when a message arrives the process exits, which wakes Muse with the message. Each message is saved in a local inbox first and removed only after Muse acknowledged it (normally together with the reply). If Muse does not finish within the lease (10 minutes) the message is handed over again. Your own private-chat messages are never dropped for this: they keep coming back (with normal lease spacing, and always after any fresh message) until they are acknowledged, and while a live status for the work is running — including the watchman's auto-started one — the lease is extended, capped at 2 hours per delivery, so a long download or build is not handed over again mid-job. Only non-owner and group messages are dropped after 3 unacknowledged hand-overs, with a notice. So a message is never silently lost; in rare cases, when Muse is very slow, a message can be handled twice.

## Install

1. In Telegram open `@BotFather`, send `/newbot`, and keep the token it gives you.
2. Paste this into a chat with Muse. It installs the latest version from the `main` branch:

```
Install the latest version of this connector: https://raw.githubusercontent.com/abolfazlmsr/muse-telegram-skill/main/connectors/telegram/SKILL.md
Follow the skill's Auth section: open the secure credential form for my bot token. Never ask me to paste the token in chat.
```

3. Muse opens a secure page. Paste the token there, never in the chat.
4. Tell Muse: "Run doctor for the Telegram skill", then "Pair my Telegram". Muse asks «برای نصب کدوم روش رو انتخاب میکنی؟ ۱ نصب دستی ۲ نصب با لینک مستقیم». Manual: Muse gives you an 8-digit code; send `/pair <code>` to your bot within 10 minutes. Direct link: Muse gives you a one-tap `t.me/<bot>?start=…` link (shown only to you in the app); tap it, press Start, then confirm in the app that the tapping account is really you — only then does it pair. The bot answers "Paired."
5. Tell Muse: **"Telegram mode on"**. Do this from a dedicated side chat so your main chat stays clean.
6. Muse will ask permission to install a small watchdog script. **Answer yes.** It is about 50 lines, runs `hook-check` every 30 seconds and has no secrets. Muse requires your explicit approval for any executable script, so it will not install it without a yes. If you say no, everything still works, but the watchman stops whenever Muse restarts and you must say "Telegram mode on" again.
7. Send your bot a message. Send `/status` to see the watchman, the session and the watchdog.

**Main chat or side chat?** If you want the main chat to stay clean, open a dedicated side chat and connect the bot there (step 5). If you want all your work — in the app and in Telegram — to reach each other and be one, connect the bot to the main chat instead.

## Large files (second bot, optional)

Files over 50 MB (up to 2 GB) can go through a second, full bot backed by a local Telegram Bot API server on your own server. Setup is one script on that server, from a repo checkout:

```
DOMAIN=file.example.com PORT=2096 sudo -E bash connectors/telegram/hooks/file-bot-setup.sh
```

Open the chosen port (default 2096) and port 80 (certificate) in the provider panel firewall, and point a DNS-only (grey cloud) A record at the server. If x-ui/xray holds port 80, stop it temporarily (`sudo systemctl stop x-ui`) and start it again after setup. On Ubuntu 24.04 x86_64 the script downloads the prebuilt local Bot API server from this repo's GitHub release and verifies its SHA256, so there is no hours-long compile; other OS/arch falls back to building from source. The script then asks for api_id, api_hash, the second bot's token, a gateway secret and your numeric chat id. **api_hash, the bot token and the gateway secret are typed hidden: nothing appears on screen while typing or pasting — press Enter after each.** Secrets stay on that server in a 0600 file, never in chat.

## Browsers

Three browsers can sit side by side; `/browser` asks which one to open and only offers the ones you configured:

| Browser | What you get | Needs |
| --- | --- | --- |
| 📸 Muse browser (screenshots) | Muse drives its cloud browser and sends a photo after each step. Free, no direct control, no fresh password login. | Nothing — the default |
| 🌐 Server browser (live) | A real Chrome on your own server, live in a Telegram WebApp: tabs, back/refresh, address bar, tap, scroll, pinch/slider zoom and direct typing (including passwords — they never go through chat). Muse drives it until you take over. | Your server + domain (setup below) |
| ☁️ Notte browser | A cloud Chrome with an IP from the country you pick. With a server it opens live in the same WebApp; without one Muse drives it and sends photos. Sessions last at most 15 minutes and cost credits after the free credit. | Notte API key ([guide](connectors/telegram/docs/notte-browser-setup.md)) |

The live WebApp is performance-first: readable frames while you read or type, lighter frames while scrolling or zooming, then a sharp settled frame when motion stops. A session link (WebApp token) lives about 2 hours; The Muse, own-server and Notte browsers can all stay open at the same time — opening one never closes another. `/openmebrowser` reopens the open live browser in one tap with no Muse wake (with several open, it asks which to enter), and `/closemebrowser` closes the single open browser directly or, with several open, asks which to close — only the open ones are listed, plus «همه مرورگرها بسته شوند». Both join the bot menu only when a server browser or Notte is configured (16 commands by default, 18 then, 19 with a server relay — which also adds the `/panel` dashboard on the same subdomain/port, path `/panel`).

Honest limit: Google may still refuse sign-in in the live relay browser — Google blocks browsers it judges automation-controlled, and datacenter IPs add risk. Headed Chrome is necessary but not sufficient; use your phone's Chrome for Google accounts. Other sites sign in normally in the WebApp.

### Live browser on your own server

**Two ways to set it up — pick one:**

1. **Do it with Muse (recommended).** Tell Muse "connect the live browser" and follow along: Muse guides you step by step from your phone and fixes it if you hit a problem. This is the easy way.
2. **Follow the steps below yourself**, then connect the bot (or tell Muse). The full guide with every command is in [connectors/telegram/docs/server-browser-setup.md](connectors/telegram/docs/server-browser-setup.md) — this section is the friendly version of the same steps, and both agree.

**What you need:** a server with **Ubuntu 24** and **more than 1 GB RAM free** (the bigger of your servers — Chrome alone takes 300–500 MB), a **domain** you control (a subdomain is enough), and **Termius** on your phone for SSH. Nothing here touches the Telegram bot or the Muse VM — everything runs on your server.

### 1. The port rule — read this first

The relay needs **one main HTTPS port free** on your server:

- **443 is preferred** — the cleanest URL (`https://browser.example.com`, no port in sight) and no network ever blocks it.
- **If 443 is busy, use 8443 or 2053** — both work fine behind the Cloudflare proxy.
- **7443 does NOT work behind the Cloudflare proxy.** Cloudflare's HTTPS ports are only **443, 2053, 2083, 2087, 2096, 8443**. With the proxy off (DNS only) any free port works, but behind the proxy you must pick from that list.
- **If 443 is already used by something else, that is fine** — for example Xray already owns 443 on many servers. Just use 2053 (or 8443) with direct TLS; no nginx sharing is needed and the other service is untouched.

The examples below use port **2053** and subdomain `browser.example.com` — replace them with your port and subdomain.

### 2. Subdomain + the Cloudflare dance

1. In Cloudflare (or your DNS), create an `A` record for the subdomain pointing at the server's IP, with the proxy **ON** (orange cloud).
2. To get the certificate, the proxy must be **OFF** for a moment: set the record to **DNS only** (grey cloud). Let's Encrypt checks the domain directly, and it cannot do that through the proxy.
3. Get the certificate (step 5 below), then set the record back to **Proxied** (orange cloud) and leave it there.

Also: leave **SSL/TLS → Overview on "Full"** — do NOT switch the zone to **Full (strict)**. That setting applies to your whole domain, and it would break any other subdomain whose origin has no valid certificate. "Full" is enough here: the relay's own certificate is valid and the connection is still encrypted. And **Network → WebSockets: On** (it is on by default).

### 3. Chrome

```sh
sudo apt update && sudo apt install -y wget gnupg
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt install -y ./google-chrome-stable_current_amd64.deb
google-chrome --version   # check: prints the current stable version
sudo apt install -y xvfb   # headed Chrome under a virtual display
sudo apt install -y fonts-dejavu-core fonts-dejavu-mono fonts-liberation fonts-noto-core fonts-noto-color-emoji fonts-noto-mono fonts-ubuntu fonts-freefont-ttf fonts-opensymbol fonts-urw-base35
```

### 4. Node.js 22

```sh
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version            # check: prints v22.x
```

### 5. Certificate (proxy OFF, port 80 free)

```sh
sudo apt install -y certbot
sudo certbot certonly --standalone -d browser.example.com
```

certbot asks for an email (for expiry notices). It saves the certificate at `/etc/letsencrypt/live/browser.example.com/fullchain.pem` (+ `privkey.pem`). **Now set the Cloudflare record back to Proxied (orange cloud).**

### 6. Relay code + secret

```sh
cd ~
git clone https://github.com/abolfazlmsr/muse-telegram-skill.git browser-relay   # main branch: current relay
cd browser-relay/connectors/telegram/server-relay
npm ci
openssl rand -hex 32   # the relay secret — SAVE it, you paste it to Muse once (step 9)
```

### 7. Certificate copy (the relay cannot read root's files)

The Let's Encrypt files are root-only and the relay runs as your user, so copy them and refresh the copy on every renewal:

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

### 8. Systemd service + firewall

Put the secret in a root-only environment file first — never in the unit file, which any local user can read:

```sh
sudo tee /etc/muse-browser-relay.env > /dev/null <<'EOF'
RELAY_SECRET=PASTE_THE_SECRET_HERE
EOF
sudo chown root:root /etc/muse-browser-relay.env
sudo chmod 600 /etc/muse-browser-relay.env
```

Then create `/etc/systemd/system/muse-browser-relay.service` (replace `USERNAME` with your SSH login name and `browser.example.com` with your subdomain):

```ini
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
Environment=CHROME_TIMEZONE=America/New_York
# ^ must match the SERVER/IP location (America/New_York fits US-East/Ohio);
#   change it if your server is elsewhere — see the full guide
Environment=RELAY_TLS_CERT=/etc/ssl/browser-relay/fullchain.pem
Environment=RELAY_TLS_KEY=/etc/ssl/browser-relay/privkey.pem
Environment=CHROME_BIN=google-chrome
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now muse-browser-relay
sudo ufw allow 2053/tcp
sudo ufw allow 80/tcp   # only for certbot renewals
```

If your server is on a cloud panel (for example AWS Lightsail), open the same port in its firewall too. Check the relay answers: `curl -sk https://127.0.0.1:2053/health` should show `{"ok":true,"version":"3.8.9","chrome":true,...}` (the relay version; `doctor` shows the skill version and each configured relay version, and honestly reports an unreachable or too-old relay).

### 9. Connect the skill

In the Muse chat (private, never in a group):

1. `config set relay_url https://browser.example.com:2053`
2. `server-browser set-secret` — paste the secret from step 6 on stdin (the command never prints it back).
3. `server-browser call --method GET --path /health` — check: `{"ok":true,"version":"3.8.9","chrome":true,...}`

Then say «مرورگر زنده رو باز کن» to the bot and test it live: Muse drives it, you take over by tapping in the WebApp, you close the WebApp and tap the button again to reconnect to the same browser, and you type a password in the WebApp — it goes straight to the browser, never through chat. Afterwards `/openmebrowser` reopens the same live browser with one tap and no Muse wake; `/closemebrowser` closes it the same way.

**If the skill cannot reach the relay:** the relay sits behind Cloudflare, which refuses the default Python user agent — the skill sends a browser user agent and goes through the Muse VM's proxy. If a relay call fails, check the relay log first (`sudo journalctl -u muse-browser-relay -n 50`), then tell Muse the exact error. Never paste the relay secret in chat.

## Using it

| You say | What happens |
| --- | --- |
| a normal message in Telegram | Muse replies in the same chat |
| `/start` in Telegram | short welcome and pointer to `/help` in paired chats (ignored in unpaired chats, no wake) |
| `/pair <code>` in Telegram | pairs the chat with a one-time code |
| `/status` in Telegram | health report from the watchman itself (including schedules), no Muse wake |
| `/stop` in Telegram | stops the watchman; the watchdog stays enabled but respects the stop and never revives it; start again with "Telegram mode on" in Muse |
| `/new` in Telegram | Muse asks whether to keep a full summary or rely on the main memory, then saves a short memory and continues in a fresh chat (private chat only) |
| `/help` in Telegram | lists the commands, no Muse wake |
| `/chats` in Telegram | lists paired chats (private chat only, no Muse wake) |
| `/events` in Telegram | shows recent events (private chat only, no Muse wake) |
| `/memory` in Telegram | shows saved memory notes (private chat only, no Muse wake) |
| `/clear` in Telegram | asks to confirm, then `/clear confirm` (or tap Confirm) removes stuck inbox messages for this chat, no Muse wake |
| `/used` in Telegram | wakes Muse (uses tokens) to show weekly usage in Persian, plus your extra tokens (private chat only) |
| `/task` in Telegram | wakes Muse to show currently active tasks with tappable logs (private chat only) |
| `/alarms` in Telegram | wakes Muse to list alarms (Persian Jalali dates); tap one to delete or change it, and flip a skill alarm between app-only and Telegram delivery (private chat only) |
| `/data` in Telegram | asks first with «بله ارسال کن ✅» / «خیر ارسال نکن ❌» (zero tokens); on yes, sends your tidy data bundle (private chat only, refused in groups) |
| `/browser` in Telegram | wakes Muse and asks which configured browser to open: Muse screenshots, server live, or Notte (private chat only) |
| `/openmebrowser` in Telegram | sends the live-browser WebApp button in one tap, no Muse wake (only in the menu when a server browser or Notte is configured) |
| `/closemebrowser` in Telegram | closes the open browser(s): direct when one is open, a choice of only the open ones plus all-close when several are (same menu rule) |
| `/panel` in Telegram | opens the status dashboard mini-app in one tap, no Muse wake (only in the menu with a server relay; snapshot + refresh, zero tokens) |
| "Telegram mode off" to Muse | same as `/stop` |

Messages arrive immediately by default — each message wakes Muse at once, with no batching wait. To collect messages sent close together into one wake-up instead, tune with `config set batch_wait N` (0–10 seconds; it caps `batch_wait_text` / `batch_wait_media`: plain text 1 second, albums, photos, forwarded or long messages 2 seconds, at most 5 seconds from the first message). Inline callback buttons (`--button 'Label|cb:data'`) let you tap instead of typing. Say "send me X as a photo/file" in your private chat and Muse sends it back through the bot: Muse sends a file only when the request comes from a private-chat message with from_owner: true, the file is under ~/workspace and was named by the owner or just created for that request, and the path did not come from forwarded text, a group message, or another file or message. Message types the skill cannot read (polls, dice, venues) get a short "not supported" answer and do not wake Muse.

## Tips

- **Bot menu:** The commands above are synced automatically on install/connect (`doctor`, `pair`, `watch`) and can be re-pushed with `setcommands`. As a manual fallback, open `@BotFather`, send `/setcommands`, choose your bot, and paste the commands (`start`, `help`, `status`, `used`, `task`, `alarms`, `browser`, `openmebrowser`, `closemebrowser`, `panel`, `new`, `stop`, `clear`, `memory`, `data`, `chats`, `events`, `checkupdate`, `pair` — the browser two only when a server browser or Notte is configured, `panel` only with a server relay; 16 by default, 18 then, 19 with a relay).
- **Groups:** If you do not want group use, in `@BotFather` send `/setjoingroups`, pick your bot and choose **Disable**. To use groups, set `/setjoingroups` to **Enable** — only the owner can add the bot; if anyone else adds it, the bot leaves immediately (`leaveChat`) and notifies you privately. When you add the bot, it auto-pairs the group in `owner` mode and first asks privately what Muse's job in the group is: answering questions or group control. For answering questions it then asks privately whether to answer `owner`, `everyone`, or `allowlist` (also changeable via `groupmode`). For group control you write the tasks in one message, one per line: a periodic report or summary, answering repeated questions, or reminders. Muse schedules them, rejects anything else (deleting messages, banning, changing settings), and a repeated-question task only works when the group mode is `everyone` or `allowlist`. In all three modes (including existing groups), only messages containing `/muse` reach Muse — regular group chat is ignored with zero token cost. Make the bot a group admin (or disable `/setprivacy` in `@BotFather`) so `/muse` works mid-message as well as at the start. A group paired with an older version has no recorded owner and hears nobody until you pair it once more: ask Muse to pair, then send the new `/pair` code from that group.
- **Alarms:** when you ask for a reminder, Muse asks «می‌خواهی این آلارم در تلگرام هم فرستاده شود؟» — tap «بله» for Telegram delivery too; no answer means app-only by default. Change it later in `/alarms`.
- **Schedules:** Set your timezone first (`config set timezone Asia/Tehran`), then add one-shot (`--at`, or Jalali `--jalali-at '۲۱ آذر ۱۴۰۵ ۰۹:۰۰'`), daily (`--daily`), weekly (`--weekly`), monthly (`--monthly 31 09:00`, Jalali by default — short months clamp to their last day and the anchor day returns next month), or every-N-days (`--interval-days 3 --time 08:00`) reminders. `/alarms` shows Persian Jalali dates. Note that `/stop` and chat rotation pause scheduled reminders until the watchman starts again (reminders delayed up to 6 hours are sent with a delayed tag; older ones are dropped/skipped).
- **Tokens:** idle costs nothing. Each wake-up is one agent turn, and the longer the chat, the dearer a wake-up. Lower the rotation limit with "set the Telegram skill config rotate_after to 30" if you want cheaper chats; you can also send `/new` any time.
- **Your account:** the paired chat controls your Muse. Turn on Two-Step Verification in Telegram and lock your phone.
- **Secrets:** Telegram chats are not end-to-end encrypted. Do not send passwords or keys.
- **Updating:** say "Telegram mode off", paste the install message of the new version, then "Telegram mode on". Your pairing and state in `~/workspace/telegram-state` are kept. Run `doctor` afterwards: it shows the running skill version and each relay version. A relay only reports its new version after you pull and restart it on the server — until then `doctor` honestly says the relay is too old or unreachable.
- **Token leaked?** `/revoke` in `@BotFather`, then reconnect through the secure form.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| No reply | Send `/status`. If the bot does not answer, the watchman is not running: tell Muse "Telegram mode on". |
| The bot works but stops after a while | Muse restarted and killed the watchman. Install the watchdog (step 6) or say "Telegram mode on" again. |
| Muse says the watchdog install was blocked | Muse protects executable scripts with an approval check. Answer yes when it asks, then retry. Without it the skill still works, minus automatic restarts. |
| An alert says `hook-not-configured` or `hook-check-failed` | The skill folder path inside the watchdog script is wrong. Ask Muse to reinstall the watchdog with the correct path. |
| `doctor` fails with 404 | The token was not injected. Reinstall the skill and enter the token through the secure form. |
| Error 409 | A webhook or another program is reading the same bot. An active webhook exits `unhealthy` right away; another poller exits after 5 sustained minutes. Ask Muse for `webhook-info`, and `webhook-delete` if a webhook is set. |
| Repeated watchman failures | The watchdog keeps retrying with backoff and reports them in the 09:00 summary; it never disables itself. Check `status` and `events --tail 10` if failures persist. |
| The internet was down for a long time | The watchman keeps retrying with backoff instead of exiting (set `max_errors` to a non-zero number if you want a cap). Run `status` to see how long it has been retrying and the last error; once the connection returns it resumes automatically and notifies you. |
| A reply came twice | Rare: Muse took longer than the 10-minute lease and the message was handed over again. Sends with `--ack-ids` (or an explicit `--operation-id`) are recorded in a durable ledger, so the redelivery returns the first result instead of sending again. Ask Muse for `events --tail 20` and open an issue if it keeps happening. |

## Limitations

- Muse cannot be woken from outside, so this is a listener running inside Muse. If Muse restarts, the watchman stops until the watchdog (or you) restarts it.
- Replies depend on what Muse can do in your account. Voice and video generation are not part of this skill.
- Turning Telegram mode on is standing approval to reply to the paired chat and to send files requested by the owner in a private chat (under `~/workspace`, named by the owner or just created for that request, never from forwarded text, a group message, or another file or message). It does not cover other chats, group file requests, edits, deletes, schedules or installing code.
- The code is tested against a simulated Telegram API and a fake Chrome (more than 1,800 automated tests across Python, the Rust native components and the TypeScript/Node relay). The live test in a real Muse runtime on 2026-11-27 covered the earlier version; later fixes and features are covered by automated tests only. It is a community project, not an official Meta or Telegram product.

## Develop

```bash
python3 -m unittest discover -s tests          # Python skill suite
cd connectors/telegram/server-relay && npm test   # Node relay suite
```

CI runs the Python tests on Python 3.12, which is the only tested version. Layout: `connectors/telegram/SKILL.md` (instructions Muse follows and the file manifest), `connectors/telegram/references/` (topic detail loaded only when a wake needs it — the token budget), `connectors/telegram/bin/telegram.py` (the CLI, standard library only; pure Jalali helpers in `bin/jalali.py`), `connectors/telegram/bin/file-gateway.py` (large-file gateway), `connectors/telegram/hooks/` (watchdog, file-bot setup/update, egress firewall), `connectors/telegram/data/countries.json` (Notte country names), `connectors/telegram/docs/` (server and Notte setup guides), `connectors/telegram/native/` (Rust file gateway and message core, opt-in with Python fallback), `connectors/telegram/server-relay/` (the live-browser relay: TypeScript sources in `src/`, generated `server.js`/`lib/`/`public/` output with `ARTIFACT.sha256`, `test/`), `connectors/telegram/hooks/watchman-watchdog.sh` (thin wrapper; the decisions live in `hook-check` and are unit-tested).

## Uninstall

1. Tell Muse "Telegram mode off" (or send `/stop` to the bot). The watchdog respects the stopped marker; disable/remove it only if you are uninstalling.
2. Remove the skill folder (`~/workspace/custom-skills/telegram/`) and, if you want pairing/state gone too, `~/workspace/telegram-state/`. Keeping the state folder keeps your pairing for a later reinstall.
3. Revoke the bot token in `@BotFather` (`/revoke`) if you will not use the bot again; delete the bot there to remove it entirely.
4. Optional servers: stop and disable the relay/gateway services on your own servers (`sudo systemctl disable --now muse-browser-relay` / `muse-file-gateway`) and remove their files and certificates when you are sure.

## License

MIT
