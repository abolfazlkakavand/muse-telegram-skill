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
- **Serves the WebApp page itself** (`public/` at `/app/`) and terminates
  TLS itself in direct-TLS mode — no nginx needed; a reverse proxy in
  front is optional.
- **Mini-app dashboard** (`public/panel.html` + `panel.js` at `/panel`,
  same origin/port, separate path): the skill pushes a minimized
  status snapshot (`POST /panel/snapshot`, Bearer secret) and
  registers the paired owner id + a 2-hour panel-token hash; the page
  reads it back (`POST /panel/data`) only with that token plus
  Telegram `initData` for the owner with Telegram's HMAC signature
  verified against `TELEGRAM_INITDATA_SECRET_HEX` (mandatory for the
  panel since v3.9.27 — without it `/panel` fails closed). See
  `lib/panel.js` for the auth design. Snapshot + refresh button,
  zero model tokens, no live ticking.

## Layout

`server.js` is only the entry point (wiring, listen, graceful
shutdown; `node server.js`, same environment as always). The
TypeScript sources live in `src/` (`src/server.ts`,
`src/lib/*.ts`, `src/client/*.ts` for the WebApp/panel pages);
`server.js`, `lib/*.js` and `public/*.js` are the prebuilt
output of `npm run build` (`scripts/build-ts.mjs`), marked
GENERATED and checksummed in `ARTIFACT.sha256` — edit `src/**`,
never the generated JS, and the owner's server installs no
compiler (`typescript` is a pinned devDependency only). Modules
(stage 11 split, code moved not changed): `config`
(environment/constants), `util`, `runtime-state` (panel state,
downloads, SSRF opts), `guard` (in-page SSRF guards), `chrome`
(Chrome/Xvfb supervision), `cdp`, `stealth`, `session`, `tabs`,
`screencast`, `page`, `zoom`, `keyboard`, `http` (API +
static/panel), `ws` (WebApp socket + viewer input), `types`
(shared session/tab/viewer/CDP shapes), plus the stage-12
strict-TypeScript `auth`, `initdata`, `panel`, `downloads`,
`ssrf`. Typing: the stage-12 libs are `strict` +
`noUncheckedIndexedAccess` (`tsconfig.json`); the relay core is
gradual (`tsconfig.core.json`: `noImplicitAny`,
`noUncheckedIndexedAccess`, `strictFunctionTypes` and friends
on, `strictNullChecks` still off — CDP/viewer payloads are
untyped protocol JSON, validated at runtime as before); the
client is gradual (`tsconfig.client.json`). `npm run typecheck`
checks all three; `npm run verify` checks the prebuilt artifact
against `ARTIFACT.sha256` (the update hook runs it before
restarting and rolls back on mismatch).

## Run

```sh
npm ci
RELAY_SECRET=$(openssl rand -hex 32)  # store it: the skill needs it once
node server.js
```

Environment (see `server.js` header for the full list): `RELAY_SECRET`
(required), `RELAY_HOST` (default `127.0.0.1`), `RELAY_PORT` (default
`3000`), `RELAY_PUBLIC_URL` (e.g. `https://browser.example.com`),
`CHROME_BIN` (default `google-chrome`), `CHROME_PORT` (default `9222`,
localhost only), `CHROME_PROFILE` (default `./chrome-profile`),
`CHROME_HEADED` (default on: headed under Xvfb 1366x1024,
stock Chrome graphics with software compositing; `0` forces
headless), `CHROME_ANGLE` (headed ANGLE backend: `default`
omits the flag and Mesa pins for performance; set `gl` /
`gl-egl` / `vulkan` only for an explicit WebGL A/B),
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
`TELEGRAM_INITDATA_SECRET_HEX` (required for `/panel`; also binds the
WebApp socket — only the HMAC-SHA256("WebAppData", bot token) value,
never the token itself) / `TELEGRAM_OWNER_ID`,
`CHROME_EXTERNAL=1` (Chrome owned by `muse-chrome.service` under the dedicated firewall user; relay attaches only, never spawns a fallback), `EGRESS_FIREWALL_ACTIVE=1` (set after applying
`hooks/browser-egress-firewall.sh`; reported on `/health` so `doctor`
warns honestly when it is missing),
`SCREENCAST_QUALITY` / `SCREENCAST_MAX_WIDTH` /
`SCREENCAST_MAX_HEIGHT` (live frame JPEG, performance-first
defaults 60 and 896x630 for comfortable unzoomed readability; raise them on a stronger server),
`SCREENCAST_MAX_FPS` / `SCREENCAST_IDLE_FPS`
(frame-generation caps while interacting / reading, defaults
18 / 8, `0` = uncapped; ack pacing enforces them),
`SCREENCAST_MOTION_WIDTH` / `SCREENCAST_MOTION_HEIGHT` /
`SCREENCAST_MOTION_QUALITY` / `SCREENCAST_ADAPTIVE` (frame
size/quality while scrolling, dragging or zooming, defaults
640x450 q50; base size plus a full-viewport settled screenshot
return when motion stops, `SCREENCAST_ADAPTIVE=0` disables
stepping),
`WS_HEARTBEAT_MS` (default 30000), `NOTTE_KEEPALIVE_MS` (default
60000, remote sessions only — see below), `ALLOW_LOCAL_CDP_URL`
(test-only: `"1"` lets a remote session use a loopback `ws://` CDP
URL; never set in production).

Full install steps for Ubuntu 24 over Termius SSH are in
`../docs/server-browser-setup.md`.

`GET /health` is unauthenticated liveness only and returns
`{"ok":true,"version":"3.8.4","chrome":...}` — no secret, no session
count. The skill's `doctor` reads it (without sending the relay secret)
to show which relay build is actually running; an older relay without
`version`, or an unreachable relay, is reported honestly. Bump
`RELAY_VERSION` here and `VERSION` in `../bin/telegram.py` together for
every release.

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
- Keepalive: from session creation the relay sends one trivial
  `Runtime.evaluate` every `NOTTE_KEEPALIVE_MS` so Notte's idle timer
  does not close the session before the owner opens the WebApp (or
  while they only read). Local sessions have no keepalive.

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
- The relay listens on `127.0.0.1` by default. Public use is direct
  TLS on the relay itself (the setup guide's mode, no nginx needed)
  or a reverse proxy you control in front. It refuses to start plain
  HTTP on a public interface at all.
- TLS: minimum 1.2, 1.3 preferred, Mozilla intermediate AEAD ciphers
  in direct-TLS mode; HSTS on every HTTPS response.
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
- InitData binding (`TELEGRAM_INITDATA_SECRET_HEX` +
  `TELEGRAM_OWNER_ID`): mandatory for `/panel` (fail-closed without
  the secret); the WebApp must also prove with Telegram's
  signature that the owner's account opened it. The relay holds only
  the HMAC-SHA256("WebAppData", bot token) value — never the token itself.
- Dashboard (`/panel`): the static page holds no data or secrets.
  `POST /panel/snapshot` needs the Bearer secret; `POST /panel/data`
  needs the short-lived panel token (only its SHA-256 hash is kept,
  in memory) plus `initData` bound to the registered owner id, and
  Telegram's signature (1-hour replay window); without
  `TELEGRAM_INITDATA_SECRET_HEX` the panel is closed, not unsigned. Failed panel auth counts toward the IP
  lockout; tokens/initData travel in POST bodies and are never logged.
- SSRF guard: the browser is never sent to loopback, private
  (RFC1918), CGNAT, link-local (incl. `169.254.169.254`), multicast,
  reserved or the relay's own host; hostnames are resolved and every
  answer checked. Subresource requests are paused before dispatch
  (`Fetch.enable` on http/https/ws/wss) and checked the same way, so
  a page cannot fetch a private address the navigation guard never
  saw. Local names (`localhost.`, `ip6-localhost`, `*.local` /
  `*.internal`, single-label names Chrome could expand via /etc/hosts
  or search domains, the server's own hostname) are blocked before
  DNS, a pure-DNS miss is re-checked through the system NSS lookup,
  and page WebSockets also get `Network.setBlockedURLs` plus a
  `webSocketCreated` guard. The kernel egress firewall
  (`hooks/browser-egress-firewall.sh`, dedicated Chrome user) is the
  DNS-rebinding-proof layer; `doctor` warns until
  `CHROME_EXTERNAL=1` (Chrome owned by `muse-chrome.service` under the dedicated firewall user; relay attaches only, never spawns a fallback), `EGRESS_FIREWALL_ACTIVE=1` is reported. The
  final URL is checked again after navigation (redirects into the
  private range pull the browser back to `about:blank`). Honest
  remainder: Chrome resolves DNS itself on the navigation path, so
  that path is mitigated (pre-check + Fetch interception + final-URL
  check), not pinned to the checked address; the remote-CDP
  connection itself is pinned. API and WebSocket inputs are strictly
  validated (viewport bounds, allowlists, length caps).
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
npm test   # full relay suite against a fake Chrome (auth, sessions,
           # screencast pacing, zoom, keyboard, SSRF, WebSocket) — no
           # real Chrome needed. Live Chrome behaviour is verified on
           # the server; see ../docs/server-browser-setup.md.
```
