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
};

const MAX_BACKOFF_MS = 60_000;

export const poll = async ({
  api,
  userId,
  state,
  intervalMs,
  signal,
  dispatch,
  setError,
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
      setError(error instanceof Error ? error.message : "Slack polling failed");
      failures += 1;
      const backoff = Math.min(intervalMs * 2 ** failures, MAX_BACKOFF_MS);
      await delay(backoff, undefined, { signal }).catch(() => undefined);
    }
  }
};
