# Pi Telegram bridge

Private extension for one Telegram bot and one authorized private DM. Based on [Qusic/pi-telegram at `6a81075`](https://github.com/Qusic/pi-telegram/tree/6a81075897da34ea7cb2a84855cd5005e708ec60), copyright 2026 Bang Lee, under the [MIT license](./LICENSE).

## Configure and launch

Use native Pi 1.7.0 (tested) and Node 24+. From the repository root, run `pnpm install --frozen-lockfile`. Add `telegram.jsonc` to `$PI_EXTENSION_CONFIG_DIR` if set, otherwise to Pi's agent directory (normally `~/.pi/agent`):

```jsonc
{
  "botTokenFile": "/absolute/path/to/private/telegram-bot-token",
  "allowedUserId": 123456789,
}
```

The file named by `botTokenFile` must be readable by Pi and contain only the token. Keep it owner-readable and do not add the token to `telegram.jsonc`. Set the Telegram user's numeric ID explicitly; the bridge does not pair automatically.

Run one Pi per bot. The launcher must hold the lock for the lifetime of Pi, and must not run another poller or webhook for this bot (including from another host). On Linux, from the repository root:

```sh
: "${XDG_RUNTIME_DIR:?set to your private per-user runtime directory}"
(umask 077; flock --nonblock --close "$XDG_RUNTIME_DIR/pi-telegram.lock" \
  pi -e "$PWD/extensions/telegram/src/index.ts")
```

This adds the bridge to the session without disabling normal Pi configuration or other extensions. Don't add the bridge to global autoload. The polling cursor is separate from config under `${XDG_STATE_HOME:-$HOME/.local/state}/pi-telegram/`; it is scoped by bot ID. An unset cursor reads Telegram's available backlog. The cursor is committed before dispatch, so an update can be lost if Pi stops between those steps.

## Use

- DMs start a run or steer the current one. `/new` replaces the session when idle; `/stop` aborts the current run. Other Pi extension commands must be run in Pi. Skills and prompt templates are expanded by Pi as usual.
- Photos and image documents are included as model image input. Albums are grouped using a short poll for additional items. Animations, audio, voice, videos and documents are also saved as local files for Pi to use; there is no transcription. Downloaded files live in private temp directories and are not removed on session replacement, so references keep working until the host cleans its temp files.
- The bridge shows typing and sends just the final assistant text or an error. Replies are Telegram Rich Messages with Markdown. Long replies are split at available text boundaries; formatting may not span chunks.
- `telegram_attach({ path: "./report.pdf" })` sends the named file as a document to the configured DM. It is an explicit tool call, not an automatic upload of tool results.

## Post from a local job

The running bridge accepts Markdown notifications over its private Unix socket. It checks the addressed session ID and posts to the configured DM as a Telegram Rich Message, just like agent replies, even while Pi is busy. Posting does not send anything to the model. The sender needs the same Unix user and `XDG_RUNTIME_DIR`, Node 24+, and the dependencies from `pnpm install --frozen-lockfile`. It does not read `telegram.jsonc` or need a bot token.

From the repository root:

```sh
IFS= read -r session_id < "$XDG_RUNTIME_DIR/pi-telegram/session-id" || exit 1
node --import tsx ./extensions/telegram/src/post-cli.ts "$session_id" '**Nightly build passed.**'
# Or pipe Markdown on stdin with no text argument.
```

The sender prints `ACK` only once Telegram confirms the send. No ACK produces a nonzero exit; there is no direct Telegram fallback or automatic caller retry. Text must be nonblank and at most 4096 UTF-16 code units.

To also inform Pi, load `pi-ipc` in the same Pi process (add `-e "$PWD/extensions/ipc/src/index.ts"` to the launcher if not already loaded). After the successful post, use the **same ID** for the separate note:

```sh
printf '%s\n' 'Build 414 passed on main; no action needed.' | \
  node --import tsx ./extensions/ipc/src/cli.ts "$session_id" --note --display 'Nightly build passed.'
```

The bridge publishes `session-id` atomically after opening the listener, replaces it on `/new`, and withdraws it on orderly shutdown. Re-read it for each new notification; don't infer it from saved sessions. A replacement rejects posts and notes targeting the old session. A post already delivered when Pi shuts down cannot be undone, and the companion note may fail if Pi switches sessions in between. An abrupt exit can leave a stale pointer. See [pi-ipc](../ipc/README.md#inbound-user-messages) for note delivery and persistence semantics.

TypeScript callers can import `postTelegramText({ sessionId, text })` from `./src/post.ts`; it returns whether the post was acknowledged.

## Test

```sh
pnpm test --run extensions/telegram extensions/ipc
```

The tests use fake Telegram responses and do not require a Telegram token or a model provider.
