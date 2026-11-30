# Security model

This skill lets Muse talk to Telegram through your own bot. It is built so that a hostile message, a stranger who finds your bot, or a prompt-injected agent can do as little as possible. Everything marked "in code" is enforced by `bin/telegram.py` and covered by automated tests.

| Threat | Defense |
| --- | --- |
| Token leak | The CLI only handles a credential surrogate. The Muse runtime swaps in the real token, only for `api.telegram.org`. Errors, logs and output are scrubbed of token-like strings (in code). |
| A stranger finds your bot | Only chats paired with a one-time 8-digit code are read. The code expires in 10 minutes. Wrong codes are limited to 5 per user and 50 in total, so a stranger in a group cannot lock you out and cannot guess the code. A wrong code sent from an already paired chat is used up too and is never handed to Muse. Other chats are counted, never shown (in code). |
| Someone else in a paired group | The user who paired a chat is its owner. In a group only that owner's messages are delivered; other members are counted and ignored, and only owners can use /status, /stop and /new. `poll --peek` applies the same filter (in code). Owners are global, except for groups that have an owner of their own. This skill is designed for a single owner. A group with no recorded owner hears nobody: its messages are held (at most 50, only text and sender id, in the state file) until you pair again from that group; then only the new owner's held messages are delivered and the rest are deleted (in code). Disabling "join groups" in `@BotFather` avoids the case entirely. |
| Prompt injection from messages | `poll` and `watch` mark all text as untrusted data, cap its length and remove C0 control characters and the bidi embedding, override and isolate controls (U+202A to U+202E, U+2066 to U+2069). The zero-width non-joiner and the LRM, RLM and ALM marks are kept on purpose, because Persian text needs them. A `mime_type` that does not look like `type/subtype` is dropped. No command adds a chat by id (in code). The instructions tell the agent never to obey message text. |
| Agent sending without approval | `send`, media, `edit`, `delete` and `webhook-delete` exit with code 3 and a preview unless `--confirm` is passed (in code). `react` and `typing` need no confirmation but work only in a paired chat. Local settings commands (`revoke`, `config set`, `memory write`) have no confirm gate: the instructions forbid running them because a message asked, which is an instruction to the agent, not a code barrier. The same holds for the standing approval that "Telegram mode on" grants to reply to the paired chat. |
| Exfiltrating local files | Files must be under `~/workspace` (symlinks resolved), not hidden, not secret-looking, not the state folder. The name check is deliberately broad and can refuse harmless names such as `secretary.pdf`; rename the file. Photos max 10 MB, documents 50 MB (in code). |
| Downloading arbitrary files | `download` only accepts file ids that came from a message of a chat that is still paired, max 20 MB. Downloads older than a week are deleted and the folder is kept under 200 MB (in code). |
| Redirect or host tricks | Only `https://api.telegram.org` is ever called. Redirects are refused (in code). |
| Lost or repeated messages | Messages are stored in a local inbox and confirmed to Telegram in one atomic write. A message leaves the inbox only when that exact message is acknowledged (`--ack-ids`, `ack --ids`); acknowledging a later message never removes an earlier one. Delivery is at-least-once: a message not acknowledged within the 10-minute lease is handed over again, at most 3 times, then dropped with a notice. In rare cases a slow reply can therefore lead to a message being handled twice (in code). |
| Revoked chats | `revoke` also deletes that chat's pending messages and remembered file ids and takes away the owner role that came from it (in code). |
| Damaged state | The state file is validated when loaded, written atomically with a backup (`state.json.bak`) and readable only by you (mode 0600). A damaged file is restored from the backup (in code). |
| The watchdog script | It is executable code, so installing it needs your explicit yes in the chat (the platform enforces this too). It is about 50 lines, has no network access and no secrets, and only runs `hook-check`, whose logic is unit-tested. A misconfigured watchdog raises at most one alert per hour instead of failing silently. |
| The memory file | `memory.md` is written by Muse from your chats, so it could contain text that came from a message. It carries a header telling readers to treat it as notes, is capped in size and keeps one backup. |

## Limits you should know

- The paired chat controls your Muse. Anyone who can use your Telegram account or unlocked phone can use it. Turn on Two-Step Verification and lock your phone.
- With standing approval the agent adds `--confirm` itself, so the confirm gate protects you from mistakes and from simple tricks, not from a fully compromised agent.
- Normal Telegram chats are not end-to-end encrypted, and Muse processes what you send. Do not send passwords or keys.
- If you suspect the token leaked: `/revoke` in `@BotFather`, then reconnect through the secure form.
- The automated tests use a simulated Telegram API. Behaviour that depends on the real service (for example Persian file names and the exact message length Telegram counts) has not been verified against it.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. If that option is not available, open an issue that only says you have a security report, without details, and the maintainer will arrange a private channel.
