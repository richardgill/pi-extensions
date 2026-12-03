// Mirror only the final assistant text, as plain text, after the entire Pi run settles.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SlackApi } from "./api";
import { markdownToPlainText } from "./plain-text";

type Run = { signal: AbortSignal; response?: AssistantMessage };

export const createTurn = (pi: ExtensionAPI, api: Pick<SlackApi, "post">) => {
  let pending: { text: string; signal: AbortSignal } | undefined;
  let active: Run | undefined;

  const stopRun = () => {
    const run = active;
    active = undefined;
    return run;
  };

  pi.on("input", (event) => {
    // An input hook can consume a Slack prompt without ever starting an agent.
    if (
      !event.streamingBehavior &&
      (event.source !== "extension" || event.text !== pending?.text)
    ) {
      pending = undefined;
    }
  });
  pi.on("before_agent_start", (event) => {
    if ("messageType" in event && event.messageType === "custom") pending = undefined;
  });
  pi.on("agent_start", () => {
    if (pending && !active) active = { signal: pending.signal };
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
    if (!text || run.signal.aborted) return;
    void api.post(markdownToPlainText(text), run.signal).catch((error: unknown) => {
      if (run.signal.aborted) return;
      const reason = error instanceof Error ? error.message : "unknown error";
      ctx.ui.notify(`Could not send the Slack reply: ${reason}`, "error");
    });
  });
  pi.on("session_shutdown", () => {
    pending = undefined;
    stopRun();
  });

  return {
    submit: (text: string, ctx: ExtensionContext, signal: AbortSignal) => {
      const idle = ctx.isIdle();
      if (idle) {
        pending = { text, signal };
      } else if (!active) {
        active = { signal };
      }

      const options = {
        deliverAs: idle ? undefined : ("steer" as const),
        expandPromptTemplates: true,
      };
      pi.sendUserMessage(text, options);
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
