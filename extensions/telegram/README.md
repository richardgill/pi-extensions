# Pi Telegram bridge

Private extension for one Telegram bot and one authorized private DM. Based on [Qusic/pi-telegram at `6a81075`](https://github.com/Qusic/pi-telegram/tree/6a81075897da34ea7cb2a84855cd5005e708ec60), copyright 2026 Bang Lee, under the [MIT license](./LICENSE).

## Configure and launch

Use stock Pi 1.8.0 and Node 24+. From the repository root, run `pnpm install --frozen-lockfile`. Add `telegram.jsonc` to `$PI_EXTENSION_CONFIG_DIR` if set, otherwise to Pi's agent directory (normally `~/.pi/agent`):

```jsonc
{
  "botTokenFile": "/absolute/path/to/private/telegram-bot-token",
  "allowedUserId": 123456789,
}
```

The file named by `botTokenFile` must be readable by Pi and contain only the token. Keep it owner-readable and do not add the token to `telegram.jsonc`. Set the Telegram user's numeric ID explicitly; the bridge does not pair automatically.

Run each bridge in a dedicated Pi process, one process per bot. The launcher must hold the lock for the lifetime of Pi, and must not run another poller or webhook for this bot (including from another host). On Linux, from the repository root:

```sh
: "${XDG_RUNTIME_DIR:?set to your private per-user runtime directory}"
(umask 077; flock --nonblock --close "$XDG_RUNTIME_DIR/pi-telegram.lock" \
  pi -e "$PWD/extensions/telegram/src/index.ts")
```

This adds the bridge to the session without disabling normal Pi configuration or other extensions. Don't add the bridge to global autoload. The polling cursor is separate from config under `${XDG_STATE_HOME:-$HOME/.local/state}/pi-telegram/`; it is scoped by bot ID. An unset cursor reads Telegram's available backlog. The cursor is committed before dispatch, so an update can be lost if Pi stops between those steps.

## Use

- DMs start a run or steer the current one. `/new` replaces the session when idle; `/stop` aborts the current run. Other Pi extension commands must be run in Pi. Skills and prompt templates are expanded by Pi as usual.
- Photos and image documents are included as model image input. Albums are grouped using a short poll for additional items. Animations, audio, voice, videos and documents are also saved as local files for Pi to use; there is no transcription. Downloaded files live in private temp directories and are not removed on session replacement, so references keep working until the host cleans its temp files.
- **Typing and replies from runs you start in the bot's Rex tab (or terminal) are mirrored to the configured Telegram DM.** The bridge treats every run in its dedicated Pi process as bot work, including runs started by a delegate completion. It shows typing and sends only the final assistant text or an error. For supervised delegates registered during a run, typing resumes after the progress reply until all delegates finish or their 15-minute waits expire. Replies are Telegram Rich Messages with Markdown. Long replies are split at available text boundaries; formatting may not span chunks.
- `telegram_attach({ path: "./report.pdf" })` sends the named file as a document to the configured DM. It is an explicit tool call, not an automatic upload of tool results.

## Post from a local job

Local jobs send a [pi-ipc](../ipc/README.md#inbound-user-messages) note to the bridge session; load `pi-ipc` in the same Pi process (add `-e "$PWD/extensions/ipc/src/index.ts"` to the launcher if not already loaded). The bridge forwards each note to the configured DM as soon as it arrives, even while Pi is busy. The note's `--display` text is what reaches Telegram (the note message if there is none); the message itself is model context for later replies.

```sh
IFS= read -r session_id < "$XDG_RUNTIME_DIR/pi-telegram/session-id" || exit 1
pi-ipc-send "$session_id" --note \
  --display $'org/my_repo#7 · PR comment · @octo\nhttps://github.com/org/my_repo/pull/7' \
  'PR 7 got a review comment asking for a test; CI is green.'
```

The display text is shared with the Pi transcript, so it is sent as plain text (no Markdown parsing, link previews off; Telegram still links URLs). Write it as plain text without Markdown escapes. One accepted note produces one message (pi-ipc deduplicates retried request IDs). A note ACK means pi-ipc accepted the note, not that Telegram did; a failed send is retried briefly, then reported in Pi's status line and as a notification.

The bridge publishes `session-id` atomically on session start, replaces it on `/new`, and withdraws it on orderly shutdown. Re-read it for each notification; don't infer it from saved sessions. A replacement session rejects notes targeting the old one. An abrupt exit can leave a stale pointer. See [pi-ipc](../ipc/README.md#inbound-user-messages) for note delivery and persistence semantics.

## Debug outbound Telegram delivery

The bridge appends JSON lines to `${XDG_STATE_HOME:-$HOME/.local/state}/pi-telegram/outbound.jsonl` (file mode `0600`, directory mode `0700`). Before calling Telegram, it tries to record `attempted` with the timestamp, API method, and outgoing text or attachment filename. Typing and deletion record metadata only. Polls and downloads are excluded. Treat the log as private: it retains message text (with Telegram bot credentials redacted) and does not rotate automatically.

The result shares the attempt's `correlationId` and `attempt` number. `accepted` means Telegram acknowledged the operation, not that anyone read it; it includes the message ID when returned. `rejected` includes the numeric error code. `unknown`, or an attempt without a result, means the send could not be confirmed. Retries share a `correlationId` and increment `attempt`. If an append fails, Pi warns on stderr. The audit is best-effort: a write failure does not block or retry the send, so records can be missing.

```sh
log="${XDG_STATE_HOME:-$HOME/.local/state}/pi-telegram/outbound.jsonl"
jq -c 'select(.outcome == "unknown" or .outcome == "rejected")' "$log"
jq -c 'select(.method == "sendMessage" or .method == "sendRichMessage")' "$log"
grep -F '<correlation-id>' "$log"
```

## Diagnose delegate typing

A supervised launcher sends a [local IPC event](../ipc/README.md#local-extension-events) on `delegate.lifecycle` with `{ phase: "started", childSessionId }` before launch and the same ID with `phase: "finished"` if launch fails. On normal completion the bridge stops waiting for that worker when Pi receives its existing `pi-ipc.delegate-settled` custom message, not when IPC acknowledges receipt. If the worker exits without a result, the 15-minute wait expires on its own.

The bridge records best-effort JSON Lines (one JSON object per line) in `${XDG_STATE_HOME:-$HOME/.local/state}/pi-telegram/typing.jsonl`. The file is owner-only and rotates at 1 MiB with one backup, `typing.jsonl.1`. Rotation relies on the launcher lock described above to keep one writer. The log does not record prompts, reply text, chat details, bot tokens, URLs, or API payloads.

Each record includes UTC `time`, process `pid`, and the parent Pi `sessionId`. Use `session_start` and the PID to tell processes apart even when they share the same session ID. `runId` links records for a run within that bridge instance.

```jsonl
{"time":"2026-01-01T12:00:01.000Z","pid":1234,"sessionId":"parent","event":"delegate_lifecycle","phase":"started","childSessionId":"worker","decision":"accepted","runId":1}
{"time":"2026-01-01T12:00:02.000Z","pid":1234,"sessionId":"parent","event":"reply_handoff","runId":1,"reply":"sent","delegateRegistered":true,"delegateTyping":true}
{"time":"2026-01-01T12:00:02.100Z","pid":1234,"sessionId":"parent","event":"typing_api","outcome":"succeeded"}
```

- `delegate_lifecycle`: start events are accepted or ignored with a reason, and finish events are matched or unmatched. `delegate_expired` records a worker whose registration timed out. Both include the worker's `childSessionId`.
- `reply_handoff`: `reply` is `sent` (including an error reply), `no_reply`, or `failed`. `delegateRegistered` means this bridge accepted a worker start for the run, even if the worker already finished. `delegateTyping` means a worker from this run was still keeping the typing timer active after the reply decision. A sent reply with both flags false means no worker start was accepted for that turn.
- `typing_api`: the first result per continuous typing span and subsequent changes between `succeeded` and `failed`. Timeouts count as failures; intentionally cancelled refreshes do not. One timer serves both active runs and delegate work, so a handoff that keeps an existing span alive may not produce a new result record.

## Test

```sh
pnpm test --run extensions/telegram extensions/ipc
```

The tests use fake Telegram responses and do not require a Telegram token or a model provider.
