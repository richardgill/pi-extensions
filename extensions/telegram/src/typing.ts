import type { TelegramApi } from "./api";
import type { LogDiagnostic, TypingOutcome } from "./diagnostics";

const TYPING_INTERVAL_MS = 4_000;

export const createTyping = (
  api: TelegramApi,
  chatId: number,
  shouldType: () => boolean,
  getLog: () => LogDiagnostic | undefined,
) => {
  let running: { controller: AbortController; timer: NodeJS.Timeout } | undefined;

  const stop = () => {
    if (!running) return;
    clearInterval(running.timer);
    running.controller.abort();
    running = undefined;
  };
  const refresh = () => {
    if (!shouldType()) {
      stop();
      return;
    }
    if (running) return;
    const controller = new AbortController();
    const log = getLog();
    let lastOutcome: TypingOutcome | undefined;
    const report = (outcome: TypingOutcome, signal: AbortSignal) => {
      // A timeout can win the race even if the span stops before the API call rejects.
      if (controller.signal.aborted && signal.reason === controller.signal.reason) return;
      if (lastOutcome === outcome) return;
      lastOutcome = outcome;
      log?.({ event: "typing_api", outcome });
    };
    const tick = () => {
      if (!shouldType()) {
        stop();
        return;
      }
      // Don't let retries outlive the next tick or the typing span.
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(TYPING_INTERVAL_MS - 250),
      ]);
      void api.call("sendChatAction", { chat_id: chatId, action: "typing" }, signal).then(
        () => report("succeeded", signal),
        () => report("failed", signal),
      );
    };
    running = { controller, timer: setInterval(tick, TYPING_INTERVAL_MS) };
    tick();
  };

  return { refresh, stop };
};
