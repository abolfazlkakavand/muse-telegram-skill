# Browser relay — live browser on the owner's own server

A small Node service (stdlib + `ws` only) that sits between headless Google
Chrome and the outside world:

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
`RELAY_TLS_CERT` / `RELAY_TLS_KEY` (direct-TLS fallback, e.g. port 8443).

Full install steps for Ubuntu 24 over Termius SSH are in
`../docs/server-browser-setup.md`.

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
  with a valid TLS certificate.
- Session tokens are issued per session and rotated on
  `POST /sessions/<id>/refresh-token`.
- The relay never logs page content, typed text, URLs, or tokens — only
  the method, the session id, and the time.

## Test

```sh
npm test   # smoke test: no Chrome needed (auth, /health, static files,
           # WebSocket auth). Live Chrome behaviour is tested on the
           # server with real Chrome; see ../docs/server-browser-setup.md.
```
