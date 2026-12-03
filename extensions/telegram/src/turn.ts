// Mirror only the final assistant text after the entire Pi run settles.

import type { AssistantMessage, ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TelegramApi } from "./api";

type Run = {
  signal: AbortSignal;
  stopTyping: () => void;
  response?: AssistantMessage;
};

const startRun = (api: TelegramApi, chatId: number, signal: AbortSignal): Run => {
  const typing = new AbortController();
  const tick = () => {
    void api
      .call("sendChatAction", { chat_id: chatId, action: "typing" }, typing.signal)
      .catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, 4000);
  return {
    signal,
    stopTyping: () => {
      clearInterval(timer);
      typing.abort();
    },
  };
};

export const createTurn = (
  pi: ExtensionAPI,
  api: TelegramApi,
  chatId: number,
  sessionSignal: () => AbortSignal | undefined,
) => {
  let pending: { text?: string; signal: AbortSignal } | undefined;
  let active: Run | undefined;

  const stopRun = () => {
    const run = active;
    active = undefined;
    run?.stopTyping();
    return run;
  };

  pi.on("input", (event) => {
    // An input hook can consume a Telegram prompt without ever starting an agent.
    if (
      !event.streamingBehavior &&
      (event.source !== "extension" || event.text !== pending?.text)
    ) {
      pending = undefined;
    }
  });
  pi.on("before_agent_start", (event) => {
    // Native Pi exposes the opening custom message before the SDK types do.
    if (!("messageType" in event) || event.messageType !== "custom") return;
    pending = undefined;
    const message = "message" in event ? (event.message as { customType: string }) : undefined;
    if (message?.customType !== "pi-ipc.delegate-settled") return;
    const signal = sessionSignal();
    if (signal && !signal.aborted) pending = { signal };
  });
  pi.on("agent_start", () => {
    if (pending && !active) active = startRun(api, chatId, pending.signal);
    pending = undefined;
  });
  pi.on("agent_end", (event) => {
    if (active)
      active.response = event.messages.filter((message) => message.role === "assistant").at(-1);
  });
  pi.on("agent_settled", (_event, ctx) => {
    const run = stopRun();
    const response = run?.response;
    if (!run || !response || response.stopReason === "aborted") return;

    const text =
      response.stopReason === "error"
        ? "Pi failed while processing the request. See the Pi session for details."
        : response.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n\n")
            .trim();
    const { signal } = run;
    if (!text || signal.aborted) return;
    void api.sendText(chatId, text, signal).catch(() => {
      if (!signal.aborted) ctx.ui.notify("Could not send the Telegram reply", "error");
    });
  });
  pi.on("session_shutdown", () => {
    pending = undefined;
    stopRun();
  });

  return {
    submit: (
      prompt: (TextContent | ImageContent)[],
      ctx: ExtensionContext,
      signal: AbortSignal,
    ) => {
      const idle = ctx.isIdle();
      if (idle) {
        const text = prompt.find((block) => block.type === "text")?.text;
        if (text !== undefined) pending = { text, signal };
      } else if (!active) {
        active = startRun(api, chatId, signal);
      }

      const options = {
        deliverAs: idle ? undefined : ("steer" as const),
        expandPromptTemplates: true,
      };
      pi.sendUserMessage(prompt, options);
    },
    abort: (ctx: ExtensionContext) => {
      if (ctx.isIdle()) return false;
      pending = undefined;
      stopRun();
      ctx.abort();
      return true;
    },
  };
};
