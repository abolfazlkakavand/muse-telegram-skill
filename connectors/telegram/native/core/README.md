# Rust core — stage 10 (read-only + state + send/ack/typing + watch + watch-both)

Std-only Rust, zero crates, offline build:
`cargo build --release --offline --locked --manifest-path connectors/telegram/native/core/Cargo.toml`

Implemented, with output equivalent to the Python CLI on identical
input (differential tests in `tests/test_lang_stage7_core_readonly.py`):

- `status`, `chats` — exact JSON/exit contract, including watchman
  pid/health staleness, pending notices (both bots), hook summary,
  restart-journal count and latency medians from `events.log`.
- `doctor` — offline variant in Python's shape/order. Checks that
  need the credential helper, Telegram, a relay, or the file gateway
  are reported as explicitly `skipped` (doctor stays offline even
  though stage 8 added the Telegram client) and the top level
  carries `"offline":true`;
  every offline check (version, bot, skill files manifest, state
  folder, paired chats, file-gateway configuration) is computed
  exactly like Python.
- `hook-check [--dry-run] [--reset]` — the watchdog **decision**
  only, equivalent to Python `hook-check --dry-run` (25s pending /
  90s idle attached grace, pending-wake cooldown, rotating /
  intentionally-stopped / not-configured). It never spawns a
  watchman, sends a notice, or writes hook state; `--reset` is
  reported, not performed. The acting hook stays Python; in
  stage 9 it may spawn this core's single-bot `watch` (below).
- `state-roundtrip --confirm-copy` — the one writing command, for a
  **copied** state directory only. It refuses the default live home
  and any run without an explicit `TELEGRAM_SKILL_HOME` plus
  `--confirm-copy`. Load uses Python's recovery semantics (corrupt
  or critically damaged state recovers from `state.json.bak`, else
  exit 5, never a silent reset); migration pins `version: 4`, drops
  the legacy `done` key, fills blank defaults, and normalizes the
  fields this core answers from (critical offset/allowed_chats,
  config, delivered incl. the poison-record guard, session,
  rotation prompt). Unknown top-level fields and complex nested
  records are preserved verbatim — Python re-normalizes them on
  every load, so preserving cannot lose pairing, inbox, or alarms.
  Save keeps the previous good state as `state.json.bak` first,
  then writes atomically (tmp 0600 + fsync + rename + directory
  fsync) under Python's `state.lock` flock. A Python-written
  healthy state round-trips byte-identically (`changed:false`, no
  write at all).
- `core-info` — implementation/version/commands, for install
  verification.

Read-only commands never create, modify, or delete any file —
unlike Python, which creates state dirs, quarantines a corrupt
notices file, tombstones stale notices, and logs events. This core
computes the same answers in memory only. Commands outside the
stage 10 scope are refused with exit 2 and nothing done; they
stay Python.

## Stage 8: send / ack / typing

`send`, `ack`, and `typing` are equivalent to the Python CLI on
identical input (differential tests in
`tests/test_lang_stage8_core_send.py` against a fake Bot API):
paired-chat guard, `--confirm` preview (exit 3), Markdown/HTML
formats and splitting, buttons/options, reply/thread/silent/
no-preview, `--typing` fired before the send with a 2s timeout and
swallowed failure, `--ack-ids`/`--ack-upto` validated before
sending, the automatic ack of leased owner messages when no ack
flags are given, ack only after a fully successful send, the
operation ledger (fingerprint, started/completed, resume at
`next_part`, definite-rejection forget, unknown-outcome refusal —
never a duplicate send), ack tombstones/session count/live-status
auto-delete, and the same error JSON/exit codes (argparse-shaped
usage errors included).

The Bot API client mirrors Python `api()`: main bot via
`https://api.telegram.org/bot<surrogate>/<method>` with the authd
surrogate (unix socket, raw in the path), file bot via its gateway
(`POST /api/<method>`, bearer surrogate or legacy secret, browser
User-Agent), environment proxy (CONNECT + proxy auth, `no_proxy`
bypass), 429 wait-and-retry-once, no retry on sends, redirect
refusal. TLS is the system OpenSSL dlopen'd at runtime (std Rust
has none; same approach as the gateway), so the HTTPS path needs
`libssl.so.3` — present in the Muse environment (glibc build);
a static musl build fails closed with a clear network error on
HTTPS until the distribution/TLS decision (still open after
stage 10; see below). Isolated
test/build state refuses live access exactly like Python;
`TELEGRAM_CORE_API_BASE` points the client at a fake Bot API
server in tests and is refused outside isolated state, so it can
never redirect a live send. State writes are atomic (tmp 0600 +
fsync + rename + directory fsync, previous good file kept as
`.bak`) under the same `state.lock` flock Python uses.

Nothing is installed live in stage 8 either; the live watchman
and the live send path stay Python until an explicit swap.

## Stage 9: single-bot watch

`watch [--max-loops N] [--detached] [--if-running-ok]` long-polls
ONE bot (`--bot main|file`) with Python-equivalent behaviour on
its supported surface (differential tests in
`tests/test_lang_stage9_watch_single.py` against a fake Bot API):
global per-bot fence (state lock + identity locks) taken before
the first poll, inbox/offset in one atomic state write, lease /
redelivery (owner-private never dropped, others dropped after 3
deliveries with the Persian notice), typing fired at raw receipt
before the offset advances, group screening (owner / everyone /
allowlist, held owner-less groups, rate limit), plain callbacks,
attachments/reply/forward metadata, owner commands
`/start /help /chats /clear /new /used /task /alarms /stop`,
important-only notices with seq ordering and journal dedupe,
pid/mode/alive/heartbeat/health files the Python hook reads for
its 25s/90s grace, username/menu sync after the first successful
poll, and poll-error classification/backoff (transient, 409 +
webhook check, credential, 429, max-errors; stays alive and
retries sparsely, recovery notice only for important outages).

Anything outside that surface execs the Python watch
**immediately** — same PID, fence fds adopted, offset untouched
when the batch was not applied, no lease taken when the due set
needs Python (work live-status, synthetic wakes). Fallback
triggers include pairing, `my_chat_member`/`poll`/`poll_answer`
and unknown update types, reserved/internal callbacks, native
`/status /events /memory /data /browser /checkupdate
/openmebrowser /closemebrowser /panel`, `batch_wait > 0`,
alarm-edit/group-role pending state, due schedules/polls, panel
relays, active live statuses, and an installed-version change
(update disconnect notice queued, Python completes the pair).
The fallback reason is logged as `watch_fallback_python` without
message text.

Selection is default-off: Python's detached spawn uses this core
only when `TELEGRAM_CORE_WATCH_BOT` names exactly that bot and
`TELEGRAM_CORE_BIN` is an existing executable. Nothing was
installed live in stage 9; tests use a fake Bot API and isolated
state only.

## Stage 10: watch-both dual hot hold + full-swap preparation

`watch-both` is one foreground parent owning one attached `watch`
child per configured bot, returning on the first child's wake
output and terminating the sibling (durable inbox; the next hold
restarts both) — the Python v3.9.55 semantics, differential-tested
in `tests/test_lang_stage10_watch_both.py` against one fake Bot
API serving both bots. Neither bot queues behind the other (a
3s-delayed poll on one bot does not delay the other's wake;
typing is fired at raw receipt, before the offset advances).
Takeover stops existing per-bot watchmen verified (SIGTERM, then
SIGKILL) with a suppressed handoff notice per bot in
main-then-file seq order; a second parent answers
`already_running`/`both`. A bot intentionally down
(`watchman.stopped` or session rotation) is never spawned or
revived, and its silent exit ends the hold `idle/<bot>` while the
sibling keeps polling (stop-one). A crashed/killed child respawns
after 0.2s unless an external watchman already polls that bot.
Parent SIGTERM/SIGKILL leaves children polling (no silent death,
no lost message); the next parent takes over verified. Children
are this binary's `watch`, so each keeps the stage 9 fence,
inbox/lease, important-only notices and immediate Python fallback
exec — including the version-change update notice pair per bot,
separate and in order.

Full core swap is prepared, not performed. Selection stays
explicit-env and default-off, Python fallback retained:

- `TELEGRAM_CORE_WATCH_BOT=main|file` — Rust watch for that bot
  (detached hook spawn and `watch-both` attached children).
- `TELEGRAM_CORE_WATCH_BOT=both` — Rust watch for BOTH bots.
- `TELEGRAM_CORE_WATCH_BOTH=1` — Python `watch-both` execs the
  Rust parent (same PID).
- `TELEGRAM_CORE_BIN` must name an existing executable in all
  cases; anything else stays Python exactly as before.

Rollback: unset `TELEGRAM_CORE_WATCH_BOT` /
`TELEGRAM_CORE_WATCH_BOTH` / `TELEGRAM_CORE_BIN` (or delete the
binary) — Python watch/watch-both resume with the same
state/inbox/offset/notices. Nothing is installed live in stage
10 either; the distribution/TLS decision (glibc asset with
dlopen'd OpenSSL vs another TLS route; static musl fails closed
on HTTPS) and the owner's phone test across restart/update/
outage cycles are still required before any live swap.

## Distribution (prepared, not installed)

Stage 3 proved a static musl binary runs inside Muse and that the
toolchain is not present there, so the binary ships prebuilt:
`.github/workflows/core-release-asset.yml` builds
`telegram-core-x86_64-unknown-linux-musl.tar.gz` once per version
tag, attaches it plus its `.sha256` to that tag's immutable GitHub
Release (never overwriting), with build-provenance attestation.
`hooks/core-rust-install.sh` downloads that asset only when
`CORE_PREBUILT_URL`/`CORE_PREBUILT_SHA256` are pinned in a reviewed
commit (they are empty placeholders until the first core release),
verifies the checksum before touching anything, requires two
explicit confirmations, installs beside the state (never replacing
Python), verifies `core-info`, and rolls back by deleting the
binary. Nothing is installed live in stages 7–9; the live
watchman and send path stay Python. Note the stage 8 TLS caveat
above: before any live swap the asset target must
be decided (glibc build with dlopen'd OpenSSL, or another TLS
route), because a static musl binary cannot dlopen glibc libssl.

Rollback of stages 7–10 as a whole: delete the core binary (and
unset `TELEGRAM_CORE_WATCH_BOT`/`TELEGRAM_CORE_WATCH_BOTH`/
`TELEGRAM_CORE_BIN`); watch, watch-both and send/ack/typing
return to Python with the same state format. Live state was
never touched.
