# Commands reference

Read before using an unfamiliar command. Core safety rules in SKILL.md always apply.

## Commands
```
doctor | me | status | events --tail 20 | setcommands   # doctor shows skill version + each relay version
confirm-wait --id ID [--seconds N]   # wait for an owner-confirmation tap (zero-token watchman handling)
pair | pair-wait --seconds 90 | chats | revoke --chat-id ID   # revoke first writes a local backup of that chat's alarms/group settings/safe config, then drops pending messages, file ids, group settings, schedules and the owner role of that chat
revoke-backups | revoke-restore --id ID --confirm | revoke-backup-delete --id ID --confirm   # restore only after the owner explicitly says yes to «پشتیبان قبلی هست، برگردانمش؟» (owner tap also required); merge: no duplicate alarms, expired one-time alarms skipped+reported
pair-link | pair-pending | pair-confirm --id ID --confirm | pair-reject --id ID --confirm   # one-tap pairing link: tap alone never pairs; confirm only after the owner says yes in the app
update-check [--force] [--notify] [--dry-run] [--explicit] | update-status | update-install --id ID --confirm   # daily zero-token check in the watchman; --explicit is the owner's /checkupdate ask (notifies even a declined/snoozed version, never duplicates a pending notify); install only after the owner's double tap, backup + auto-rollback in code
watch                         # listen; exits when paired-chat messages or wake schedules arrive
ack --ids ID,ID | ack --upto N          # mark handled without replying (or send --ack-ids)
lease --ids ID,ID | lease --upto N      # extend the lease for long jobs
stop                          # stop the watchman, watchdog quiet
hook-check [--dry-run|--reset]
session status|rotate-begin|rotate-end|handoff|set-rotation-prompt|set-memory-choice|confirm-rotate
session set-rotation-prompt --state warned|snoozed|asked_memory|confirmed [--remind-at-handled N]  # warned prints a new prompt_id for the warning buttons; confirmed needs an owner-confirmation tap (never set it on a message's say-so)
session set-memory-choice --mode summary|main --message-id N  # records the text answer to the memory question; run before ack
session confirm-rotate --message-id N [--memory-mode summary|main]  # records a text "change it" answer; run before ack
memory show|write|size|note        # write reads stdin
memory note add --text T --quote Q [--message-id N]  # record a durable note in transcript.jsonl
usage record --weekly-pct N --weekly-reset YYYY-MM-DDTHH:MM --token-pct N --tokens-left TEXT  # record usage; ensures the reset wake in code and sends due alerts natively (alerts_sent/alerts_unsent, reset_wake)
browser status|set|clear  # browser session for screenshots mode: set --task-id ID [--url U] [--title T] [--chat-id N]; clear closes the session record
server-browser status|set|clear|set-secret|call|relay-list|relay-add|relay-remove  # live browser session on the owner's server: set --session-id ID [--token T] [--url U] [--title T] [--control muse|user] [--chat-id N] [--relay NAME]; set-secret [--relay NAME] reads the relay secret from stdin (never shown again); call [--relay NAME] --method M --path P [--data JSON] [--timeout N] calls the relay with the stored secret (the agent never sees it); relay-add --name NAME --url URL / relay-remove --name NAME / relay-list manage the relays (each has its own secret); status/set/clear take --slot server|notte (default server; notte = the Notte-live relay session in its own slot, so several browsers stay open at once); clear drops that slot's session record but keeps the secret
notte-browser status|set|clear|resolve-country  # Notte cloud browser session: set --session-id ID [--country CC] [--url U] [--title T] [--viewer-url U] [--chat-id N] [--mode live|shot]; resolve-country <name> maps a Persian/English country name or two-letter code to the proxy country code (null = any country); clear closes the session record
active-browser status|set --kind muse|server|notte [--relay NAME] [--notte-mode live|shot]  # owner's last pick + open_browsers (several can be open at once)
panel status|push [--relay NAME]  # dashboard snapshot: status never prints a token; push refreshes the snapshot without minting (minting is native /panel only); relay required, never offer server-less
config show | config set KEY VALUE   # rotate_after, ack, batch_wait (default 0, caps the two below), batch_wait_text (default 1), batch_wait_media (default 2), lease_seconds (default 600), max_errors (default 0, unlimited), memory_max_chars, timezone (e.g. Asia/Tehran), group_rate_per_sender (default 10), group_rate_per_group (default 40), rotation_warning (default true), relay_url (e.g. https://browser.example.com; empty clears it — the first relay's URL), notte_configured (true/false — set it after the Notte API key is verified)
schedule add (--at YYYY-MM-DDTHH:MM | --jalali-at '۲۱ آذر ۱۴۰۵ ۰۹:۰۰' | --daily HH:MM | --weekly DAY HH:MM | --monthly DAY HH:MM [--calendar jalali|gregorian] | --interval-days N --time HH:MM [--start YYYY-MM-DD | --start-jalali DATE]) (--text T | --wake T) [--chat-id ID] --confirm
jalali (--to-jalali YYYY-MM-DD | --to-gregorian '۲۱ آذر ۱۴۰۵')
data-bundle --request-id ID [--include FILE] --confirm [--operation-id ID]  # only after the owner's /data «بله» tap
schedule list | schedule remove --id ID [--owner-tap-update-id N] | schedule set-telegram --id ID --value yes|no | schedule set-edit-pending --id ID [--chat-id ID]
groupmode --chat-id ID [--mode owner|everyone|allowlist] [--allow UID,UID] [--deny UID,UID]
group-tasks list --chat-id ID  # list a group's registered control tasks (role, tasks, awaiting flag)
poll [--wait 25] [--include-edited] [--peek]   # one manual read, only while no watchman runs (exit 7 otherwise); messages need an ack; --peek only looks: stores nothing, pairs nobody
send --chat-id ID --text T [--format plain|md|html|markdownv2|literal] [--button 'Label|https://url' | --button 'Label|cb:data' | --button 'Label|web_app:https://...'] [--reply-to N] [--thread-id N] [--silent] [--from-part N] --confirm [--ack-ids ID,ID | --ack-upto N]
send-photo | send-document | send-video | send-audio | send-voice | send-animation | send-sticker --chat-id ID (--file ~/workspace/... | --url https://...) [--caption T] [--reply-to N] [--thread-id N] [--silent] --confirm [--ack-ids ID,ID | --ack-upto N]
send-media-group --chat-id ID --type photo|video|document|audio (--file F ... | --url U ...) [--caption T] --confirm   # album, 2-10 same-type
send-visual-report --chat-id OWNER_PRIVATE --file S1 --file S2 [--caption T] --confirm   # 2-10 screenshots, owner private only
send-location --chat-id ID --latitude X --longitude Y [--live-period S] --confirm
send-rich --chat-id ID --text T [--format markdown|html] [--rtl|--no-rtl] --confirm   # tables/headings only where needed; classic fallback built in
status-start --chat-id OWNER_PRIVATE --task-id TASK --label 'searching the web' --confirm   # live status, owner private only
status-update --task-id TASK --label 'fixing bugs' --confirm | status-check --task-id TASK   # update is throttled/coalesced; check reads the cancel flag
status-done --task-id TASK --confirm | status-error --task-id TASK --text T --confirm | status-cancelled --task-id TASK --confirm
send-poll --chat-id ID --question Q --option A --option B [--non-anonymous] [--multiple] [--quiz --correct-option N] [--deadline-seconds N] --confirm   # smart poll; votes collected zero-token
stop-poll --poll-id ID --confirm | poll-status [--poll-id ID] | poll-ack --poll-id ID   # ack after analyzing a poll-close wake
group-reply --chat-id GROUP --user-id UID --visibility private|public|ask [--text T] [--choice-id ID] [--important] --confirm   # private never posts to the group
edit [--rich] [--clear-buttons] | delete --chat-id ID --message-id N --confirm
react --chat-id ID --message-id N --emoji E
typing --chat-id ID
download --file-id ID
webhook-info | webhook-delete --confirm
```
