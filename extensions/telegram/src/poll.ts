// Long-poll only for messages. Keep an album together until polling goes quiet
// for a second, or Telegram sends a different message.

import { setTimeout as delay } from "node:timers/promises";
import type { TelegramApi } from "./api";
import type { TelegramMessage } from "./prompt";
import type { openState } from "./state";

type Update = { update_id: number; message?: TelegramMessage };
type PollOptions = {
  api: TelegramApi;
  allowedUserId: number;
  state: Pick<ReturnType<typeof openState>, "offset" | "saveOffset">;
  signal: AbortSignal;
  dispatch: (messages: TelegramMessage[]) => Promise<void>;
  setError: (error?: string) => void;
};

const authorizedMessage = ({ message }: Update, userId: number): TelegramMessage | undefined =>
  message?.chat.type === "private" &&
  message.chat.id === userId &&
  message.from?.id === userId &&
  !message.from.is_bot
    ? message
    : undefined;

export const poll = async ({
  api,
  allowedUserId,
  state,
  signal,
  dispatch,
  setError,
}: PollOptions): Promise<void> => {
  let offset = state.offset;
  let album: TelegramMessage[] = [];

  const flushAlbum = async () => {
    if (!album.length || offset === undefined) return;
    state.saveOffset(offset);
    const messages = album;
    album = [];
    await dispatch(messages);
  };

  for (; !signal.aborted; ) {
    try {
      const updates = await api.call<Update[]>(
        "getUpdates",
        {
          offset,
          timeout: album.length ? 1 : 30,
          allowed_updates: ["message"],
        },
        signal,
      );
      signal.throwIfAborted();
      setError();
      if (!updates.length) await flushAlbum();
      for (const update of updates) {
        signal.throwIfAborted();
        const message = authorizedMessage(update, allowedUserId);
        if (message && message.media_group_id !== album[0]?.media_group_id) await flushAlbum();
        signal.throwIfAborted();

        const nextOffset = update.update_id + 1;
        if (message?.media_group_id) album.push(message);
        // Commit before dispatch so a Telegram /new is not replayed by the replacement session.
        if (!album.length) state.saveOffset(nextOffset);
        offset = nextOffset;
        if (message && !album.length) await dispatch([message]);
      }
    } catch (error) {
      if (signal.aborted) return;
      setError(error instanceof Error ? error.message : "Telegram polling failed");
      await delay(3000, undefined, { signal }).catch(() => undefined);
    }
  }
};
