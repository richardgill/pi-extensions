# pi-ipc

Lightweight extension that automatically starts or steers a parent model turn when a delegated child finishes. It uses a private Unix socket. It registers no tools or commands.

## Integration

Load `extensions/ipc` in every parent and child Pi through the global Pi `settings.json`. A launcher starts a delegated child with `PI_CHILD=1`, `PI_PARENT_SESSION_ID="$PI_SESSION_ID"`, and `PI_TASK_SLUG=<task-slug>`. `PI_TASK_SLUG` is required whenever `PI_CHILD=1`; it must match `[a-z0-9](?:[a-z0-9-]{0,11}[a-z0-9])?`. Omit `PI_PARENT_SESSION_ID` to disable callbacks. Parent Pi processes do not need a task slug. The extension captures the inherited parent ID and task slug at load time. It derives the parent's short Unix socket path from the ID; no socket path is passed through the environment.

Because the tmux server is an environment boundary, launchers must pass these values explicitly when creating the child. Supervision should react to the model-visible `pi-ipc.delegate-settled` message. Pi runs the configured inspection command, renders its output under `[<task-slug> finished]`, and includes it in model context.

## Configure

Create `ipc.jsonc` in `~/.pi/agent`, or in `$PI_EXTENSION_CONFIG_DIR` when set:

```jsonc
{
  "inspectionCommand": ["pi-jq", "{{childSessionId}}", "--messages", "3", "--role", "assistant"],
  "inspectionTimeoutMs": 5000,
  "supervisionPrompt": "Continue supervision.",
}
```

`inspectionCommand` is executed directly with `pi.exec`, never through a shell. It must contain exactly one `{{childSessionId}}` placeholder. `inspectionTimeoutMs` must be a positive integer no greater than 60000.

When upgrading, remove `liveEventsDir` from `ipc.jsonc` and replace any `PI_DELEGATE*` launcher variables with the ones above.

## Inbound user messages

The per-session private socket also accepts versioned `user_message` requests. `requestId` is required and bounded; retries with the same ID return the original response without delivering twice. Requests have non-empty `message`, `deliverAs: "steer" | "followUp" | "note"`, and optional `expandPromptTemplates`, which defaults to `true`. Only notes may carry optional `displayText`.

With the private package installed or linked, send from the command line:

```sh
pi-ipc-send <sessionId> [--after-turn|--follow-up|--note [--display <label>]] <message>
printf 'Review the changes.' | pi-ipc-send <sessionId>
printf 'The build passed.' | pi-ipc-send <sessionId> --note
printf 'Build 414 passed; no action needed.' | pi-ipc-send <sessionId> --note --display 'Build passed'
```

| Flag | Delivery | Effect |
|---|---|---|
| `--after-turn` (default) | `steer` | Starts a turn when idle, otherwise steers after the current assistant turn |
| `--follow-up` | `followUp` | Queued until the current agent run finishes |
| `--note` | `note` | Adds context to the transcript; never starts or steers a turn |
| `--display <label>` | with `--note` | Label shown in Pi and forwarded by the Slack and Telegram bridges |

`--note` appends an `External note:` message to the transcript and future model context without starting or steering a run. Notes are shown immediately when idle, or in arrival order when the full run settles. Notes are literal text; commands, skills, and prompt templates are not expanded. `--display` replaces only what Pi's transcript renders, not the model content. Both are stored on the same note. Labels must be nonblank, at most 4096 UTF-8 bytes, and have no control characters except tabs or newlines. The note body and other user messages are capped at 8192 UTF-8 bytes. The full encoded JSON request is capped at 16384 UTF-8 bytes, including the envelope and any JSON escaping.

Other extensions in the same Pi can react to notes as they arrive, even while Pi is busy: each accepted note is emitted once on `pi.events` as `pi-ipc:note` with `{ message, displayText? }`. For example, the [Slack bridge](../slack/README.md#post-from-a-local-job) forwards them as push notifications.

The command prints a successful JSON response to stdout and exits nonzero when delivery is unavailable. If a user message, label, or encoded request exceeds its limit, the command reports the actual size and limit in bytes to stderr without sending or truncating the request. A note ACK means accepted, not necessarily shown or written to disk. Notes waiting on a run are kept in memory. On a brand-new session Pi does not create its session file until the first conversation message, so an idle note is visible immediately but is only saved to disk once that conversation begins.

Use the exported sender API rather than deriving socket paths:

```ts
import { sendUserMessage } from "./extensions/ipc/src/extension";

const response = await sendUserMessage(sessionId, {
  requestId: crypto.randomUUID(),
  message: "Review the changes.",
  deliverAs: "steer",
});
```

Successful responses include `delivery: "immediate" | "steer" | "followUp" | "note"`. Idle sessions deliver prompts immediately; busy sessions use `steer` after the current assistant turn and tools, or `followUp` after the current agent run. Notes return `delivery: "note"` regardless of whether they were buffered. Malformed or oversized frames are disconnected without a response. Delegate notifications retain their existing `ACK` response.

## Local extension events

`pi-ipc-send <sessionId> --event <topic>` reads one JSON value from stdin, with no arguments after the topic:

```sh
jq -nc --arg commit "$commit" '{commit: $commit, status: "passed"}' |
  pi-ipc-send "$session_id" --event build.status
```

The same socket accepts `{ "version": 1, "type": "event", "topic": "build.status", "payload": ... }`. Topics are 1-128 ASCII characters: an alphanumeric first character followed by letters, digits, or `._:-`. Stdin and the wire frame (including the envelope) are each capped at 16384 UTF-8 bytes. Malformed or oversized input is not acknowledged; the CLI exits nonzero for invalid input or if it cannot obtain an ACK.

A valid event is dispatched on `pi.events` as `pi-ipc:event` with `{ topic, payload }`. Subscribers choose which topics to handle. An ACK means the transport accepted the event for local dispatch, even if no extension subscribes. It does not confirm what a subscriber did. Events are not deduplicated, saved, or sent to the model.

## Manual smoke test

From the repository root, load only this extension:

```bash
pi --no-extensions -e ./extensions/ipc/src/index.ts
```

Launch delegated children through tmux with the parent's current Pi session ID, for example `tmux new-session -e PI_CHILD=1 -e PI_PARENT_SESSION_ID="$PI_SESSION_ID" -e PI_TASK_SLUG=review ...`. A delegated child launching a grandchild passes its own `PI_SESSION_ID` the same way. The extension sends a bounded, acknowledged notification once per settled child leaf, deduplicating receipts by the child session ID and leaf ID; a later leaf produces a new notification.
