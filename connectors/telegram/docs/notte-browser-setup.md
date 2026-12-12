# Notte browser — setup (cloud browser with the country you want)

Notte is a cloud browser: the browser runs on Notte's servers, not on
yours, with an IP from the country you pick (202 countries). You need
only a Notte API key — no server, no domain. With your own server
connected, Notte opens live in the same WebApp as the own-server
browser; without a server, Muse drives it for you and sends a photo
after each step, like the Muse browser.

## 1. Get the API key

1. Open `console.notte.cc` and sign in (or create the account).
2. Find the API keys section and create a key.

## 2. Store the key (never in chat)

Give the key to Muse through the secure capture flow — never paste it
in chat, never put it in a file:

- Provider: `notte`, API key, bearer header, API host `api.notte.cc`
  (registered as the `custom.notte` connector).

Then verify it works and mark Notte as configured:

```sh
python3 ~/workspace/custom-connectors/custom.notte/bin/notte.py usage
# check: it prints a balance and a total cost, no error
```

```sh
python3 bin/telegram.py config set notte_configured true
```

`usage` is the check that proves the key works: if it fails, the key
is wrong or missing — re-store it, never paste it in chat. The
`notte_configured` flag is what makes «☁️ مرورگر Notte» appear in the
`/browser` picker and `/openmebrowser` / `/closemebrowser` appear in
the bot menu. To disconnect Notte later, run
`config set notte_configured false` (the key stays stored in the
connector until it is removed there).

## 3. Use it

Tap `/browser` and pick «☁️ مرورگر Notte». The bot asks
«کشور مورد نظر برای مرورگر را انتخاب کنید» — answer with a country
name in Persian or English («آمریکا»، «آلمان»، «Japan») or a
two-letter code (`us`, `de`, `jp`); «هر کشور» means any country.
Country names are resolved from `connectors/telegram/data/countries.json`
(about 50 common countries); a known two-letter code from the table
is accepted directly (`UK` resolves to `gb`), and an unknown code
is rejected instead of being passed to Notte.

- **With a server connected:** Notte opens live in the WebApp, with
  the same controls and optimizations as the own-server browser
  (the relay drives Notte's Chrome over remote CDP).
- **Without a server:** Muse drives the Notte session and sends a
  photo after each step, exactly like the Muse browser.
  `/openmebrowser` opens Notte's own viewer link as a WebApp button —
  a live watch-only view; the driving still happens in chat.

Only ONE Notte session at a time. It starts at the same 1280x900
viewport as the own-server browser (`viewport_width` /
`viewport_height` in the start request; Notte's own default is
1365x681), so both browsers have the same size and touch lands
where the finger points. Close it when you are done
(`/browser close`, or `/closemebrowser`): Muse stops the Notte
session through the Notte API, verifies it is closed, and only then
reports «بسته شد». Never leave it open by mistake — sessions cost
credits. Note: an IP-reputation score (for example on ipfighter)
mostly reflects the exit IP Notte gave the session — a blacklist
listing or a DNS-country mismatch is the proxy pool's, not
something the skill can fix; a fresh session is the only lever.

## 4. Costs and limits

- A new Notte account starts with a **$10 one-time free credit**.
  After it runs out, sessions cost credits (pay-as-you-go, roughly
  **$0.01 per session** at current pricing — prices can change, so
  check the balance any time with `notte.py usage`).
- A session lasts at most **15 minutes on this account**
  (`--max-duration 15` — Notte's docs say up to 24 hours / 1440
  minutes, but this account rejects longer values with HTTP 422,
  verified live 2026-12-08, so never ask for 120). A screenshots
  session uses the 15-minute default.
- A session **closes by itself after its idle timeout**
  (`--idle-timeout`) with no API activity. A live session uses
  `--idle-timeout 15`, and the relay's keepalive pings the remote
  tab from session creation, so a live session stays alive until the
  owner opens the WebApp (and while they read); a screenshots session
  uses the 3-minute default.
- The session start returns a `cdp_url` (the live browser connection)
  and a `viewer_url` (the watch link). `cdp_url` is a credential:
  never print it, never send it to the phone — only the relay needs
  it. The viewer link is what `/openmebrowser` opens in screenshots
  mode.
- If a country cannot be used, Notte may fall back to another proxy
  and warn about it (`PROXY_FALLBACK_USED`); the bot tells the owner
  which country the session actually got.
- **Google "unusual traffic" / captcha:** if Google shows its
  "unusual traffic" page (or a captcha) during a search, that is the
  shared proxy IP's reputation — many automated queries come from the
  same IP, so Google flags it. It is **not** the cookie choice:
  rejecting cookies does not cause it, and accepting them does not
  prevent it. The fix is a fresh session in another country (a new
  proxy IP): close this one and start again with a different country.
  If a captcha widget is shown, solve it yourself in the WebApp. The
  relay detects the page and tells the bot, so the bot will suggest
  the fresh session for you.

## 5. Day-to-day

```sh
python3 ~/workspace/custom-connectors/custom.notte/bin/notte.py usage
# balance and total cost
```

- If `/browser` does not offer Notte, check `config show`:
  `notte_configured` must be `true`.
- If a Notte command fails with an authentication error, the API key
  is wrong — re-store it through the secure capture flow, never in chat.
- A session that is gone (closed by its idle timeout, or the 15-minute
  limit) cannot be reopened: start a fresh one with `/browser`.
