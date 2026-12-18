# File bot (second bot, large files)

The second bot is a FULL bot, exactly like the main one — chat, commands,
menus, groups — not file-only. Both bots wake the same Muse chat; every
wake carries `bot: main|file`, and replies/acks for the file bot MUST use
`python3 bin/telegram.py --bot file <command>`. Forgetting the flag sends
via the main bot (same numeric chat id, different conversation).

## Architecture
- Main bot: cloud `api.telegram.org`, state `telegram-state/`.
- File bot: local Bot API server (`--local`, 2000 MB upload, unlimited
  download) on the owner's file-bot server, bound to 127.0.0.1:8081 —
  never world-open. A secret gateway (`bin/file-gateway.py`) holds the
  bot token server-side (0600 env) and exposes HTTPS on `$PORT` (default 2053, nginx TLS,
  domain DNS-only, never proxied — proxy upload caps break big files).
  Muse authenticates with a Bearer secret held in the vault
  (surrogate swapped on egress); neither secret nor token reaches
  Muse, chat, state files, or logs. State: `telegram-state/bots/file/` (own pairing,
  inbox, menus, ledger). Memory is shared with the main bot.
- Role gates: schedules/alarms, update check/notify, panel tick and
  usage alerts run on the MAIN bot only, so nothing double-fires.
  `/stop` in the file chat stops only the file bot.
- Browser/panel on the second bot: run a SECOND relay instance on the
  file-bot server (own origin/subdomain, secret, Chrome profile, panel) —
  never share the main relay (panel/initData would mix) and never add a
  second Chrome to the main server (pressure). Downloads there send
  directly; downloads on the main browser transfer main → file-bot server → file
  bot, then delete from both after confirmed send.

## Routing (exact)
- ≤50 MB: main bot (cloud), unchanged.
- >50 MB document: file bot via gateway, streaming upload, only if the
  owner is paired in the file bot; caption ok, reply/buttons rejected
  with a clear error. Result records `via_bot: file`.
- >50 MB and file bot not configured/paired: visible Persian error in
  chat — never silent, never split without asking.
- **Spool retention (10 minutes, then deleted — verified):** a sent
  spool file (`--delete-after-send`, browser-downloads/ or downloads/,
  and the gateway's fetch spool on the file server) stays **10 minutes**
  after the confirmed send so a re-request resends/resumes from spool
  without re-downloading; then the watchman/gateway prune deletes it
  from disk. A cancelled/failed **partial** file likewise stays
  10 minutes (re-request resumes it with a Range request when the
  origin supports it), then is deleted. **Spool cap 10 GB:** over the
  cap the owner is warned in Telegram, the current send always
  finishes first (pruning never cancels a send mid-transfer), and only
  then are the oldest finished spool files pruned until under the cap.
  Gateway also deletes downloaded files after streaming them to Muse.
  Disk never fills.
- Download: main bot 20 MB cloud cap; file bot up to 2000 MB via gateway.
- **Default for a URL file (owner rule v3.9.11): Muse downloads it itself** into `~/workspace/downloads/` and sends with `send-document --delete-after-send`; the file server only routes the >50MB send through the file bot. Local downloads follow the same rules as the server spool: kept 10 minutes after a confirmed send (re-request window), then deleted by the watchman; 10 GB cap with owner warning + oldest-first pruning; cancelled partials also kept 10 minutes. Some sites block the server's IP or need Muse's own session, so local download is the reliable default.
- **`fetch-send` (server downloads itself) — only when truly necessary or the owner explicitly asks for the server; an explicit ask («با سرور بگیر و بفرست») is the fast path: no browser/web search/reference re-read/local download/delegation, one direct-link lookup at most, then fetch-send immediately with status label «سرور فایل را دانلود و ارسال می‌کند»:** `fetch-send --chat-id <owner private> --url https://… --ack-ids <update_id> --status-task-id <update_id>:work --confirm` makes the FILE SERVER download the file itself and send it via the local Bot API in ONE transfer (streamed in 1 MiB chunks through the retention spool above), instead of download-to-Muse + upload-to-server (the old double transfer: ~56s + ~65s for 128 MB). Progress (percent + MB, Persian) is mirrored into the live status every 5 seconds. Gateway guards: owner chat only (`OWNER_CHAT_ID` must be set on the server), https port 443 only, every resolved IP must be public and the connection goes to the validated IP (SSRF/DNS-rebinding safe), redirects re-validated, 2000 MB cap. A completed `--ack-ids` update is refused as duplicate — the file is never resent. If the gateway is older and rejects the optional `/fetch-probe` size check with 403/404, the probe is skipped and the normal fetch-send continues (v3.9.11); without `/fetch-send` at all it fails with a clear Persian error — update the gateway (below) or fall back to downloading here + `send-document`.

## Setup (owner, phone-friendly)
1. BotFather: `/newbot`, name + username, then open the bot and press
   Start once. Token goes ONLY into the server setup prompt — never chat.
2. Cloudflare: A record for the domain → file-bot server IP, DNS-only (grey).
   Open the public HTTPS port (default 2053) AND port 80 (certificate)
   in the provider panel firewall.
3. On the file-bot server (SSH), from the repo checkout:
   `DOMAIN=file.example.com PORT=2096 sudo -E bash hooks/file-bot-setup.sh`
   (`PORT` defaults to 2053). It prechecks DNS/ports and gets the TLS
   certificate first, failing clearly if DNS or port 80 is wrong (if
   x-ui/xray holds port 80, stop it temporarily — `sudo systemctl stop
   x-ui` — and start it again after setup; once the certificate exists,
   port 80 is no longer needed). On Ubuntu 24.04 x86_64 it downloads
   the prebuilt local Bot API server from this repo's GitHub release
   and verifies its SHA256 — no hours-long compile; other OS/arch
   falls back to a source build. Then it asks api_id, api_hash, bot
   token, gateway secret, owner chat id interactively. **api_hash, the
   bot token and the gateway secret are typed hidden: nothing appears
   on screen while typing/pasting — press Enter after each.**
4. Before first local login, `logOut` the file bot on the cloud (the
   gateway allowlists it once running; a fresh bot that never polled
   cloud still needs logOut before local use). After logOut it cannot
   return to cloud for 10 minutes. Never poll cloud + local together.
5. In Muse, connect the gateway secret through the secure credential
   form (Bearer header, host = your gateway domain; never in chat), then
   `telegram.py --bot file file-bot setup --endpoint
   https://file.example.com:2096 --credential custom.file-gateway`
   (your domain and `$PORT`). Changing the endpoint or credential
   afterwards (or first setup while an owner is paired) requires the
   owner's tap first — the Persian request shows old → new endpoint
   and goes to the main bot owner (else the file-bot owner via the
   OLD endpoint); re-run the exact command with
   `--owner-approval <id>`. The secret is never sent to a new host
   before that tap. Only the credential name is stored; the
   raw secret stays in the vault and is swapped in on egress. (Legacy:
   omit `--credential` and pass the secret on stdin instead.) Then
   `--bot file doctor`, `--bot file pair`, pair the owner chat, then
   start the second watchman: `--bot file watch` (background). Both
   watchmen run at once; the watchdog hook must check both state dirs.
6. Live test: chat both bots, >50 MB document, >20 MB download,
   browser download auto-send + delete, stop-one-not-other.

Bot-to-bot communication mode is NOT needed: coordination is in Muse,
the bots never message each other. Do not enable it (loop surface).

## Updating the gateway on the server (owner)
When a release changes `bin/file-gateway.py` (e.g. v3.9.5 added `/fetch-send` + progress; v3.9.4 added the
missing `deleteMyCommands`, `editMessageReplyMarkup` and `leaveChat`
methods to its allowlist — without them the file bot's menu sync fails
with `set_commands_failed`), update the copy on the file-bot server;
installing the skill alone does not change the server. From the repo
checkout on that server:

```bash
git pull
sudo cp connectors/telegram/bin/file-gateway.py /usr/local/bin/file-gateway.py
sudo chmod 755 /usr/local/bin/file-gateway.py
sudo systemctl restart muse-file-gateway
sudo systemctl status muse-file-gateway --no-pager
```

No secret is re-entered and `telegram-bot-api` is not restarted.

- **Fast-upload Bot API build (v3.9.60):** stock TDLib caps in-flight upload at 4 MiB with 64 KiB parts and 4 upload sessions on DC2/DC4 for a non-premium bot, throttling large sends to ~1.5-3 MB/s on a high-RTT path even on a gigabit server (download from the origin measured 154 MB/s while the Telegram leg crawled). The pinned prebuilt Bot API raises the in-flight window to 32 MiB, uses 512 KiB upload parts and forces 8 upload sessions directly in `NetQueryDispatcher` (v3.9.60; the earlier `session_count=2` option hack was unreliable and removed). Existing servers get it with `DOMAIN=… sudo -E bash hooks/file-bot-server-update.sh` (SHA256-pinned download, backup of the old binary, automatic rollback if the service does not stay up; Ubuntu 24.04 x86_64 only). Fresh setups install it directly.

- **Gateway version lag (v3.9.13):** `doctor` and `--bot file file-bot status` report `gateway_version`/`gateway_lag` with a Persian warning when the gateway is older than the skill; a large send also warns the owner in Persian at most once per gateway version per 7 days (no spam). Until the gateway is updated on the server, chunked/resumable upload, the large-send queue and gateway video send are inactive and large sends fall back to the direct stream — update it (below), do not pretend otherwise.
- **Large video = video (v3.9.13):** a >50 MB mp4/mov/m4v is sent with `sendVideo` (`supports_streaming`) via the file bot/gateway — `send-document` on a large video switches to video automatically (`--as-document` only on explicit owner request), and `fetch-send` does the same. Only a definite Telegram rejection falls back to document, with an honest Persian caption note («به‌صورت سند فرستاده شد…») and `sent_as`/`video_fallback_reason` in the result — never silent, never a duplicate on an unknown outcome.
- **Resumable upload (v3.9.13), honest limits:** Muse→gateway upload is chunked (8 MiB) into the gateway spool with server-side offset resume (`/upload-init|chunk|status|send`): a dropped connection or a retried exact send command resumes where it stopped, and a failed gateway→Telegram send retries from the spool (kept 10 minutes) without re-upload or re-download; an already-sent upload returns the same message_id. The gateway→Telegram leg itself is still ONE multipart request — the Bot API has no resumable upload — so that leg restarts from the spool, not from a byte offset. Old gateways without `/upload-init` fall back to the direct stream (no resume) plus the lag warning.
- **Operation-id + cancel (v3.9.25):** large sends derive an automatic operation-id (ack ids + payload incl. caption) when none is given — an exact retry dedupes/resumes, the same file with a new caption is a distinct upload. A definite gateway error or cancel releases the ledger so the exact retry can proceed; an unknown outcome keeps the started record and the retry resumes it safely (gateway dedupes by upload/operation id). The live-status cancel tap is real during chunked upload (checked between chunks), before the final send, and during gateway→Telegram sending (gateway aborts per chunk); a cancel tapped before the send starts is preserved gateway-side. Always pass `--status-task-id` so cancel can reach the upload.
- **Queue (v3.9.13):** only ONE large server send at a time (skill-side lock across Muse processes + gateway semaphore for fetch-send/upload-send/>50MB multipart), protecting the small file server; queued sends show «در صف ارساله» in the live status and a cancel tap while queued aborts before anything is sent. Upload % (Persian, percent + MB) shows in the live status for large uploads when `--status-task-id` is passed — always pass it.
- **Muse's own default download/send path (exact):** `url-probe` size-check first (over 2GB → Persian split/no/self ask, download nothing), download into `~/workspace/downloads/` streaming with a 2000 MB hard abort, `send-video`/`send-document --delete-after-send --status-task-id <update_id>:work --ack-ids <update_id> --confirm`, retry failures with the exact same command (resume, max 3, then Persian report), never resend a completed file, local copy deleted after the 10-minute retention (10 GB cap). `fetch-send` only when truly necessary or the owner asks for the server.
- **File over 2000 MB:** `fetch-send` AND the local path (`url-probe` before Muse downloads; `send-document`/`send-video` on an already-local >2GB file before any upload) probe the size on the gateway BEFORE downloading. Over the cap nothing is downloaded; the owner is asked in Persian with buttons «۱ به چند تکه تبدیل کن✅️» / «۲ خیر تبدیل نکن❌️» / «۳ خودم دانلود می‌کنم» (split offered only when feasible: ≤10 GB and enough server disk). On the `opt:bigfile:<choice>:<id>` callback run `bigfile-choice --chat-id <owner private> --id <id> --choice split|no|self --ack-ids <update_id> --confirm`: split downloads once on the server (URL) or uploads parts from the local file (no re-download), sending <2 GB `.part001…` parts in order with reassembly instructions (cat / copy /b); no cancels with no download; self sends the direct link. The local Bot API (`--local`) cap is 2000 MB — verified in code/docs, do not waste bandwidth testing over it.

- **Profile photo (v3.9.23):** Muse can set the file bot profile itself with `--bot file profile-photo --file ~/workspace/photo.jpg --confirm`; it calls `setMyProfilePhoto` through the gateway and verifies with `getMe` + `getUserProfilePhotos`. The gateway allowlist includes both methods, so update an older gateway on the server first (command above), then run the profile command.

- **Server hardening (v3.9.26):** setup downloads the prebuilt Bot API only from `abolfazlmsr/muse-telegram-skill` and verifies it against a SHA256 pinned inside `file-bot-setup.sh` (never a checksum fetched from the same release). The daily Bot API prune cron is scoped to media subdirectories (`documents photos videos animations audio voice video_notes stickers temp`), never database/session files. TLS renewal uses nginx webroot (ACME challenge on :80) plus a deploy hook that reloads nginx — renewal never needs port 80 free; existing servers apply all three with `DOMAIN=… sudo -E bash hooks/file-bot-server-update.sh` (no secrets re-asked), then verify `sudo certbot renew --dry-run`. Spool retention/cap are enforced periodically (gateway prune thread every 60s, watchman tick locally): expired sent/partial/cancelled files and crash orphans are deleted, and the 10 GB cap counts fetch spool + chunked uploads + orphans, pruning oldest finished first and never cancelling an in-progress send.
