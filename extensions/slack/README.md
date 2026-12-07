# Pi Slack bridge

Private extension that bridges one Slack channel to a running Pi session. Modelled on the [Telegram bridge](../telegram/README.md), which is based on [Qusic/pi-telegram](https://github.com/Qusic/pi-telegram/tree/6a81075897da34ea7cb2a84855cd5005e708ec60), copyright 2026 Bang Lee, under the [MIT license](./LICENSE).

It uses two Slack paths:

- **Slack's MCP server** (through the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)), only to read the channel.
- **A Workflow Builder webhook** for all output: replies, command confirmations, errors and local job notes. Webhook messages come from the workflow's bot, so each one notifies you. The workflow renders `text` verbatim (no Markdown), but auto-links raw URLs.

## Configure and launch

Use native Pi 1.7.0 (tested) and Node 24+. From the repository root, run `pnpm install --frozen-lockfile`, then log in to Slack once (separate from Pi's own MCP login):

```sh
pnpm --filter pi-slack pi-slack-login
```

It listens on `localhost:3118`, the callback registered for the public Slack MCP client. Open `http://localhost:3118/` in a browser whose `localhost` reaches this machine (for example with `rex open`), and approve. If the browser cannot load the final `localhost:3118/callback?...` page, paste that URL into the terminal instead. The tokens go to `${XDG_STATE_HOME:-$HOME/.local/state}/pi-slack/oauth.json` (owner-only), so the login survives reboots; the bridge refreshes the 12-hour access token itself and reconnects dropped MCP sessions. Add `slack.jsonc` to `$PI_EXTENSION_CONFIG_DIR` if set, otherwise to Pi's agent directory (normally `~/.pi/agent`):

```jsonc
{
  "teamId": "T02EM6F031P",
  "channelId": "C0CP34GHKUN",
  "userId": "U0CH632ED9D", // only this user's messages are prompts
  "pollSeconds": 5, // default 5
}
```

Export the webhook URL as `SLACK_WEBHOOK_URL` (the bridge fails to load without it, and never prints it). Run one Pi per channel and hold the lock for the lifetime of Pi. On Linux, from the repository root:

```sh
: "${XDG_RUNTIME_DIR:?set to your private per-user runtime directory}"
(umask 077; flock --nonblock --close "$XDG_RUNTIME_DIR/pi-slack.lock" \
  pi -e "$PWD/extensions/slack/src/index.ts" -e "$PWD/extensions/ipc/src/index.ts")
```

Don't add the bridge to global autoload. The polling cursor (the last seen message timestamp) lives under `${XDG_STATE_HOME:-$HOME/.local/state}/pi-slack/<channelId>.cursor`. With no saved cursor, the bridge starts after the newest existing message instead of replaying history. The cursor is committed before dispatch, so a message can be lost if Pi stops between those steps.

## Use

- Top-level messages from `userId` start a run or steer the current one. `/new` replaces the session when idle; `/stop` aborts the current run. Other Pi extension commands must be run in Pi. Skills and prompt templates are expanded by Pi as usual.
- The bridge sends just the final assistant text or an error, as a top-level webhook message. Pi's Markdown is converted to plain text first: emphasis markers and code fences are dropped, `[label](url)` becomes `label (url)`, and lists and line breaks are kept. Replies over 10,000 characters are split at text boundaries into several messages (the webhook silently drops messages of about 15,000 characters while still returning HTTP 200).
- Only top-level channel messages are read: replies you write inside a thread are ignored. Files and attachments are not supported, and there is no typing indicator.
- Messages are polled every `pollSeconds` via `slack_read_channel`, whose human-readable output is parsed. Slack MCP renders messages as Slack mrkdwn (for example `**bold**` arrives as `*bold*`), and appends a `*Sent using* Claude` line to messages sent through MCP; the parser strips that and trailing thread/reaction lines.
- Only messages from `userId` are prompts, so the bridge's own webhook messages (from the workflow bot) are never fed back to Pi.
- If reading fails three times in a row (about 30 seconds at the default poll), the bridge posts the reason once, such as `Slack login required: run pi-slack-login`, and posts again when reading recovers. The current error is also shown in Pi's status bar.

## Post from a local job

Local jobs don't post to Slack themselves. They send a [pi-ipc](../ipc/README.md#inbound-user-messages) note to the bridge session, and the bridge forwards it to the webhook as soon as it arrives, even while Pi is busy. The note's `--display` text is posted verbatim (or the note message if there is none), so put the alert text and any URL there; the message is the model context. Load `pi-ipc` in the same Pi process.

```sh
IFS= read -r session_id < "$XDG_RUNTIME_DIR/pi-slack/session-id" || exit 1
pi-ipc-send "$session_id" --note \
  --display $'PR #12 needs review\nhttps://github.com/org/repo/pull/12' \
  'PR 12 changed the billing job; CI is green.'
```

One accepted note produces one webhook post (pi-ipc deduplicates retried requests); the display text is not converted from Markdown. A note ACK means pi-ipc accepted the note, not that the webhook post succeeded; failed posts are retried briefly and then reported in Pi. The bridge publishes `session-id` atomically on session start, replaces it on `/new`, and withdraws it on orderly shutdown. Re-read it for each notification; an abrupt exit can leave a stale pointer.

## Test

```sh
pnpm test --run extensions/slack extensions/ipc
```

The tests use a fake MCP client and webhook, and need no Slack access or model provider.
