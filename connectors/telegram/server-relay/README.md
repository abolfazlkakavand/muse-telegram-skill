# Browser relay — live browser on the owner's own server

A small Node service (stdlib + `ws` only) that sits between Google
Chrome (headed under Xvfb by default — Google sign-in refuses
headless Chrome; `CHROME_HEADED=0` forces headless, and a server
without the `xvfb` package falls back to it automatically) and the
outside world:

- **HTTP API for Muse** (`server.js`): create a session, navigate, click,
  type, key, scroll, screenshot, take/return control, close. Every call
  needs `Authorization: Bearer <RELAY_SECRET>`. The Telegram bot token
  never goes on this server.
- **WebSocket for the Telegram WebApp** (`/ws?s=<id>&t=<token>`): live
  JPEG frames (`Page.startScreencast`) and mouse/keyboard input back to
  the page over CDP. Typing (including passwords) goes WebApp → relay →
  browser and never through the Telegram chat.
- **Serves the WebApp page itself** (`public/` at `/app/`), so nginx only
  has to proxy one origin over TLS.

## Run

```sh
npm install
RELAY_SECRET=$(openssl rand -hex 32)  # store it: the skill needs it once
node server.js
```

Environment (see `server.js` header for the full list): `RELAY_SECRET`
(required), `RELAY_HOST` (default `127.0.0.1`), `RELAY_PORT` (default
`3000`), `RELAY_PUBLIC_URL` (e.g. `https://browser.example.com`),
`CHROME_BIN` (default `google-chrome`), `CHROME_PORT` (default `9222`,
localhost only), `CHROME_PROFILE` (default `./chrome-profile`),
`CHROME_HEADED` (default on: headed under Xvfb 1680x1050,
`--use-angle=gl` + `LIBGL_ALWAYS_SOFTWARE=1` for Mesa WebGL,
software compositing; `0` forces headless), `CHROME_ANGLE`
(headed ANGLE backend: `gl` default, `gl-egl` if WebGL stays
unavailable under Xvfb/Mesa — see the setup guide's WebGL
troubleshooting; `vulkan`, or `default` to omit the flag),
`RELAY_FETCH_DEBUG` (`1` logs SSRF fetch-check hostname +
duration + outcome only — never path/query/headers — for
attributing slow pages), `CHROME_TIMEZONE` (IANA zone
matching the **server/IP location**, e.g. `America/New_York` for
US-East — the default when unset; `off` disables; local tabs only,
never forced on remote/Notte tabs),
`RELAY_TLS_CERT` / `RELAY_TLS_KEY` (direct-TLS fallback, e.g. port 8443),
`SESSION_TTL_MS` (default 24h idle), `TOKEN_TTL_MS` (default 2h),
`AUTH_MAX_FAILURES` / `AUTH_WINDOW_MS` / `AUTH_LOCK_MS` (lockout
defaults: 5 failures in 5 min lock an IP out for 15 min),
`TELEGRAM_INITDATA_SECRET_HEX` / `TELEGRAM_OWNER_ID` (optional initData
binding — only the HMAC-SHA256("WebAppData", bot token) value, never
the token itself),
`SCREENCAST_QUALITY` / `SCREENCAST_MAX_WIDTH` /
`SCREENCAST_MAX_HEIGHT` (live frame JPEG, defaults 65 and
1024x720 — closer to the native 1280x900 viewport, so unzoomed
text is clearer), `SCREENCAST_MAX_FPS` /
`SCREENCAST_IDLE_FPS` (frame-generation caps while interacting /
reading, defaults 15 / 9, `0` = uncapped; ack pacing enforces
them so a repainting page cannot make Chrome encode at display
rate on a small server),
`SCREENCAST_MOTION_WIDTH` / `SCREENCAST_MOTION_HEIGHT` /
`SCREENCAST_ADAPTIVE` (frame size while scrolling/dragging,
defaults 896x630; full clarity returns when the page settles,
`SCREENCAST_ADAPTIVE=0` disables stepping),
`WS_HEARTBEAT_MS` (default 30000), `NOTTE_KEEPALIVE_MS` (default
60000, remote sessions only — see below), `ALLOW_LOCAL_CDP_URL`
(test-only: `"1"` lets a remote session use a loopback `ws://` CDP
URL; never set in production).

Full install steps for Ubuntu 24 over Termius SSH are in
`../docs/server-browser-setup.md`.

## Remote browser (Notte cloud browser)

`POST /sessions` with `{ "url": ..., "cdp_url": "wss://..." }` drives
a remote Chrome over its browser-level CDP WebSocket instead of
local Chrome: no local Chrome is spawned, no `/json/new` tab is
created. The relay creates one target with `Target.createTarget`,
attaches to it with `Target.attachToTarget` (`flatten: true`) and
drives it as a flattened session — the same WebApp, screencast,
input and tabs as a local session. The response carries
`"remote": true` (and `GET /sessions/<id>` reports it too).

- `cdp_url` must be `wss://` to a public host: localhost, private
  addresses and non-`wss://` URLs are refused with 400 before
  anything connects. Treat it like a credential: it is full control
  of the remote browser — never log it or send it to the phone.
- Closing a remote session detaches and closes its targets only.
  The remote (Notte) session itself is never stopped by the relay:
  its lifecycle belongs to the caller (the skill, through the Notte
  API).
- Keepalive: while a viewer is connected, the relay sends one
  trivial `Runtime.evaluate` every `NOTTE_KEEPALIVE_MS` so Notte's
  idle timer does not close the session while the user is only
  reading. With no viewer — or on a local session — it stays silent.

## Control lock

A session starts with control `muse`. Any mouse/keyboard input in the
WebApp flips control to `user` and the relay answers Muse's driving
calls with `409 control_held_by_user` until control returns to `muse`
(WebApp button «برگردان به میوز» or `POST /sessions/<id>/control`).

Closing the WebApp does not close the session: reopening the same URL
(same session id + token) reconnects to the same browser. Sessions idle
for 24 hours are closed automatically. A relay restart loses in-memory
sessions, but Chrome is left running and the relay re-attaches to it.

## Security

- Chrome's DevTools port listens on `127.0.0.1` only — CDP is full
  control of the browser (cookies, logged-in sessions).
- The relay listens on `127.0.0.1` by default; reach it through nginx
  with a valid TLS certificate. It refuses to start plain HTTP on a
  public interface at all.
- TLS: minimum 1.2, 1.3 preferred, Mozilla intermediate AEAD ciphers
  (direct-TLS mode and the nginx example in the setup guide); HSTS on
  every HTTPS response.
- Every HTTP response carries CSP, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a
  restrictive `Permissions-Policy`. The token lives in the page URL,
  and `no-referrer` keeps it out of Referer headers.
- The WebSocket must be WSS in public use (TLS, or
  `X-Forwarded-Proto: https` from nginx/Cloudflare); its Origin must
  be the relay's own origin or a loopback origin. The server pings
  every 30s and drops dead sockets.
- Session tokens are random (`crypto.randomBytes`), live 2 hours, and
  are rotated on `POST /sessions/<id>/refresh-token`. Failed auth is
  rate-limited: 5 failures in 5 minutes locks an IP out for 15
  minutes (HTTP 429 / WS 4429). Comparisons are timing-safe.
- Optional initData binding (`TELEGRAM_INITDATA_SECRET_HEX` +
  `TELEGRAM_OWNER_ID`): the WebApp must also prove with Telegram's
  signature that the owner's account opened it. The relay holds only
  the HMAC-SHA256("WebAppData", bot token) value — never the token itself.
- SSRF guard: the browser is never sent to loopback, private
  (RFC1918), link-local (incl. `169.254.169.254`) or the relay's own
  host; hostnames are resolved and every answer checked. The final URL
  is checked again after navigation (redirects into the private range
  pull the browser back to `about:blank`). API and WebSocket inputs
  are strictly validated (viewport bounds, allowlists, length caps).
- The relay never logs page content, typed text, URLs, or tokens —
  only the method, the session id, the time, and auth failures (IP
  only, no secret).

## Speed

- TLS 1.3 + HTTP keepalive keep latency low; the screencast already
  arrives as JPEG, so no gzip/brotli is applied to it — JPEG frames
  are already compressed, and re-compressing them would burn CPU for
  ~0 bytes saved.
- The WebSocket heartbeat (30s ping) keeps the connection alive
  through Cloudflare's ~100s idle close; the WebApp reconnects
  automatically onto the same session if the socket drops.

## Test

```sh
npm test   # smoke test: no Chrome needed (auth, /health, static files,
           # WebSocket auth). Live Chrome behaviour is tested on the
           # server with real Chrome; see ../docs/server-browser-setup.md.
```
