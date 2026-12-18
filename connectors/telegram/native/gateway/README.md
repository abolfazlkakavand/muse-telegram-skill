# Rust file gateway — stage 6 (fetch/split/cancel + swap)

Complete gateway, std-only Rust, zero crates, offline build:
`cargo build --release --offline --locked`. Health reports
`fetch_send:true`, `chunked_upload:true`, `implementation:"rust"`.

Implemented, with the exact Python meta/spool format
(`FETCH_SPOOL_DIR`, `<op>.bin/.json`, `uploads/<id>.bin/.json`;
Python-written meta resumes in Rust and vice versa, unknown fields
preserved):

- Health/version/capabilities, Bearer auth (constant-time),
  owner-chat restriction, exact Bot API method allowlist, Bot API
  proxy (large multipart joins the one-transfer queue), and
  `/file/<id>` download (data-dir confined, deleted after delivery).
- Spool store: 10-minute retention, 10 GB cap prune that never cuts
  an active transfer, owner warning over the cap on the live port.
- Chunked upload init/chunk/status/send: per-upload locking,
  duplicate-chunk content check, duplicate-send dedupe by the
  persistent meta ledger, video→document fallback on definite
  rejection.
- Fetch probe/send: SSRF guard at connect level — the hostname is
  resolved once, every answer must be a public IP, and the TCP
  connection goes to that validated IP (TLS SNI + hostname
  verification against the URL host, system trust store, via the
  system OpenSSL `libssl.so.3` dlopen'd at runtime; std has no TLS
  and no crate is vendored). Redirects are re-validated per hop.
  Validated resume (`Range` + `If-Range`, 206 checked against the
  retained partial, invalid continuation restarts), tee
  origin→Telegram+spool for known sizes, spool-first for unknown
  sizes and split, video fallback from the completed spool.
- Split over the 2000 MB cap: parts are claimed and recorded in a
  persistent per-part ledger in meta (`split_parts`), so a retry
  after cancel, a definite rejection, a crash, or a rollback to
  Python resumes at the first unsent part and never repeats a sent
  one. An unknown Bot API outcome (full request sent, no definite
  answer) is recorded as state `unknown` — for a whole file, an
  upload, or one split part — and a retry is refused with 409
  unless the owner explicitly passes `resend`.
- Cancel in every phase (queued, downloading, fetching/tee,
  sending, between split parts, before start) and one large
  transfer at a time across fetch, upload-send and large proxy.

Safety defaults: loopback bind only (a non-loopback
`GATEWAY_BIND` is refused) and default port 2055, distinct from the
live gateway port 2054. `shadow` in health is true unless the port
is 2054. Same env contract as Python: `BOT_TOKEN`,
`GATEWAY_SECRET`, `OWNER_CHAT_ID`, `LOCAL_BOT_API`, `GATEWAY_PORT`,
`FETCH_SPOOL_DIR`, `BOT_API_DATA_DIR`.

Test-only hooks (`FETCH_TEST_RESOLVE`, `FETCH_TEST_ALLOW_PRIVATE`,
`FETCH_TEST_CA_FILE`, `FETCH_TEST_LIMITS`) let tests run a fake TLS
origin on loopback with shrunken size limits. The binary refuses to
start with any of them set on the live port 2054, and private
answers are only ever accepted from the test resolve map, never
for IP literals or real DNS.

## Live swap

`hooks/file-gateway-rust-swap.sh` installs this binary as
`/usr/local/bin/file-gateway-rust` behind a systemd drop-in on the
live port, with the same env file, spool and Bot API data, after a
preflight (binary runs, `tls-check`, optional SHA256 pin, no active
large transfer) and a backup; it health-checks for the Rust
implementation with `fetch_send:true` and automatically rolls back
to the Python gateway on any failure. Manual rollback:
`sudo bash hooks/file-gateway-rust-swap.sh --rollback`. The Python
gateway stays installed as the fallback.
