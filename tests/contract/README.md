# Black-box contract tests (Stage 1, part A)

Language-neutral contract suite for a future reimplementation (e.g. Rust)
of the watchman / gateway / relay hot paths. It pins **observable**
behaviour only — argv, stdout/stderr JSON, exit codes, durable state
files, HTTP status/JSON — and never imports product code. The JSON
fixtures in `fixtures/` are the contract; the Python files are just the
current runner and can be re-pointed at another build:

```sh
CONTRACT_CLI_CMD="/path/to/new-cli" \
CONTRACT_GATEWAY_CMD="/path/to/new-gateway" \
CONTRACT_RELAY_CMD="/path/to/new-relay" \
python3 -m unittest discover -s tests -t . -p 'test_contract_*.py' -v
# or simply, with the current implementation:
python3 -m unittest tests.contract.test_contract_cli \
  tests.contract.test_contract_state tests.contract.test_contract_updates \
  tests.contract.test_contract_hook tests.contract.test_contract_gateway \
  tests.contract.test_contract_relay -v
```

They also run as part of the normal `python3 -m unittest discover -s tests`.

## Coverage

| Area | File | Fixture |
|---|---|---|
| Hot CLI (`send`/`watch`/`watch-both`/`ack`/`typing`, `status`/`chats`): JSON shape, exit codes 0/1/2/3/4, confirm preview, ack-on-success only, launcher (`tg.py -S`) parity | `test_contract_cli.py` | `fixtures/cli_hot.json` |
| Durable state: healthy, missing, old/minimal (v2/v3), legacy keys + bad config normalized, corrupt JSON / non-object root / damaged critical fields recovering from `state.json.bak`, unrecoverable = exit 5 (never a silent reset), upgrade-on-save, backup-on-save, 0700/0600 perms, main/file state separation | `test_contract_state.py` | `fixtures/state_cases.json` |
| Telegram updates: batch order, `ack_ids` ascending, offset confirmed past ignored strangers, lease blocks immediate redelivery, typing (`sendChatAction`) fired at raw receipt **before** the durable offset advances and before the native reply, no typing for strangers / `ack: none` | `test_contract_updates.py` | `fixtures/updates_ordering.json` |
| Hook decision (`hook-check`): 25 s grace with a pending message, 90 s grace with nothing pending, recovery spawn past the grace, not-configured / intentionally-stopped silence, never disables itself | `test_contract_hook.py` | `fixtures/hook_grace.json` |
| File gateway HTTP: `/health` schema, Bearer auth + error shape, `/api/*` allowlist + owner-chat restriction, SSRF refusal (scheme/userinfo/port/private literal IPs) before connect, owner-only fetch, chunked-upload resume + duplicate-chunk byte check + gap refusal, upload-send dedupe, cancel-before-send (499), fetch dedupe from retained spool incl. split result schema (`parts`/`message_ids`) | `test_contract_gateway.py` | `fixtures/gateway_cases.json` |
| Relay HTTP schema: `/health` liveness-only (no session count/secret), Bearer auth, unknown session 404, panel refresh-status/snapshot, panel-data rejection, downloads list, chrome-unavailable 503, bad `cdp_url` type 400 | `test_contract_relay.py` | `fixtures/relay_schema.json` |

## The one implementation-specific seam

`fixtures/fake_transport.py` is installed as `sitecustomize.py` for the
Python CLI subprocess: it scripts the Bot API (updates, failures,
delays), logs every call as JSONL (including the durable state offset at
call time, which is what proves typing-before-processing), and arms the
CLI's isolated-state fake-transport marker. Everything runs in a temp
`TELEGRAM_SKILL_HOME` with an isolated global lock dir, so a contract
run can never poll a live bot. A non-Python implementation replaces this
adapter (e.g. a local fake Bot API server) and keeps the fixtures.

The gateway and relay are driven over real local HTTP; the gateway's
local Bot API is a fake HTTP server in the harness. The relay test
skips when node or its `ws` dependency is unavailable (CI runs the
Python suite before `npm ci`; the relay node suite covers it there).

## Known black-box limits (honest gaps)

- **Live dual-bot polling** (`watch-both` with both bots configured)
  cannot run in an isolated harness: by design the CLI refuses live
  access from test state, and its children strip the fake marker. The
  contract pins the idle (intentionally-down) and already-running
  shapes instead; dual delivery stays covered by the existing suite.
- **Gateway split parts**: producing real parts needs a >2 GB origin
  download. The split *result schema* and dedupe-from-spool behaviour
  are pinned via a seeded retained spool entry; part production itself
  stays covered by the existing gateway tests.
- **Fetch resume from a partial spool** needs a public https origin
  (SSRF guard), so resume is pinned through the chunked-upload offset
  contract, which is the same resumable-offset semantics.
- Hook grace ages are threshold ± a few seconds (process startup), not
  exact-boundary probes; the 25 s / 90 s thresholds are recorded in the
  fixture as the contract values.
