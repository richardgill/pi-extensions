// Poll top-level channel messages after a saved cursor and dispatch the user's own
// messages in order. Thread replies are not read. Bridge output comes from the webhook's
// bot user, so the user filter also keeps it from looping back.

import { setTimeout as delay } from "node:timers/promises";
import type { SlackApi } from "./api";
import { compareTs, type SlackMessage } from "./messages";
import type { SlackState } from "./state";

type PollOptions = {
  api: Pick<SlackApi, "readSince" | "latestTs">;
  userId: string;
  state: Pick<SlackState, "cursor" | "saveCursor">;
  intervalMs: number;
  signal: AbortSignal;
  dispatch: (message: SlackMessage) => Promise<void>;
  setError: (error?: string) => void;
  // Posts to Slack once when reading keeps failing and once when it recovers.
  alert: (text: string) => Promise<void>;
};

const MAX_BACKOFF_MS = 60_000;
// Rides out short blips: with backoff, about 30s at the default 5s poll.
const ALERT_AFTER_FAILURES = 3;

export const poll = async ({
  api,
  userId,
  state,
  intervalMs,
  signal,
  dispatch,
  setError,
  alert,
}: PollOptions): Promise<void> => {
  let cursor = state.cursor;
  let failures = 0;

  for (; !signal.aborted; ) {
    try {
      if (cursor === undefined) {
        // Start from the newest existing message rather than replaying channel history.
        cursor = (await api.latestTs(signal)) ?? "0.000000";
        state.saveCursor(cursor);
      }
      const after = cursor;
      const messages = (await api.readSince(after, signal)).filter(
        ({ ts }) => compareTs(ts, after) > 0,
      );
      signal.throwIfAborted();
      setError();
      if (failures >= ALERT_AFTER_FAILURES) await alert("Slack bridge can read Slack again.");
      failures = 0;
      for (const message of messages) {
        signal.throwIfAborted();
        // Commit before dispatch so a Slack /new is not replayed by the replacement session.
        state.saveCursor(message.ts);
        cursor = message.ts;
        if (message.userId === userId) await dispatch(message);
      }
      await delay(intervalMs, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error ? error.message : "Slack polling failed";
      setError(reason);
      failures += 1;
      if (failures === ALERT_AFTER_FAILURES)
        await alert(`Slack bridge cannot read Slack: ${reason}`);
      const backoff = Math.min(intervalMs * 2 ** failures, MAX_BACKOFF_MS);
      await delay(backoff, undefined, { signal }).catch(() => undefined);
    }
  }
};
