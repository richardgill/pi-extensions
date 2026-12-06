// Mirror only the final assistant text after the entire Pi run settles.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TelegramApi } from "./api";
import type { LogDiagnostic, ReplyOutcome } from "./diagnostics";
import { createTyping } from "./typing";

const DELEGATE_WAIT_MS = 15 * 60_000;

type Session = { signal: AbortSignal; log: LogDiagnostic };
type Run = Session & {
  id: number;
  delegateRegistered: boolean;
  progressSent?: boolean;
  response?: AssistantMessage;
};

const replyText = (response: AssistantMessage | undefined): string | undefined => {
  if (!response || response.stopReason === "aborted") return;
  if (response.stopReason === "error") {
    return "Pi failed while processing the request. See the Pi session for details.";
  }
  return response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
};

export const createTurn = (
  pi: ExtensionAPI,
  api: TelegramApi,
  chatId: number,
  getSession: () => Session | undefined,
) => {
  let active: Run | undefined;
  let nextRunId = 0;
  const delegates = new Map<string, { run: Run; deadline: number }>();
  const shouldType = () => {
    const now = Date.now();
    let waiting = false;
    for (const [id, { run, deadline }] of delegates) {
      if (deadline <= now || run.signal.aborted) {
        delegates.delete(id);
        if (deadline <= now)
          run.log({ event: "delegate_expired", childSessionId: id, runId: run.id });
      } else if (run.progressSent) waiting = true;
    }
    return Boolean(active) || waiting;
  };
  const typing = createTyping(api, chatId, shouldType, () => getSession()?.log);

  const forgetDelegates = (run: Run) => {
    for (const [id, delegate] of delegates) {
      if (delegate.run === run) delegates.delete(id);
    }
  };

  const finishRun = async (run: Run, text: string | undefined, ctx: ExtensionContext) => {
    let reply: ReplyOutcome = "no_reply";
    try {
      if (!text || run.signal.aborted) return;
      await api.sendText(chatId, text, run.signal);
      reply = "sent";
      run.progressSent = run.response?.stopReason !== "error";
    } catch {
      reply = "failed";
      if (!run.signal.aborted) ctx.ui.notify("Could not send the Telegram reply", "error");
    } finally {
      if (!run.progressSent) forgetDelegates(run);
      typing.refresh();
      run.log({
        event: "reply_handoff",
        runId: run.id,
        reply,
        delegateRegistered: run.delegateRegistered,
        delegateTyping: Boolean(
          run.progressSent && [...delegates.values()].some((entry) => entry.run === run),
        ),
      });
    }
  };

  pi.on("agent_start", () => {
    const session = getSession();
    if (!session || session.signal.aborted) return;
    active = active ?? { ...session, id: ++nextRunId, delegateRegistered: false };
    typing.refresh();
  });
  pi.on("agent_end", (event) => {
    if (active)
      active.response = event.messages.filter((message) => message.role === "assistant").at(-1);
  });
  pi.on("agent_settled", (event, ctx) => {
    const run = active;
    if (!run) return;
    active = undefined;
    typing.refresh();
    const aborted = "aborted" in event && event.aborted === true;
    void finishRun(run, aborted ? undefined : replyText(run.response), ctx);
  });
  pi.on("session_shutdown", () => {
    active = undefined;
    delegates.clear();
    typing.stop();
  });

  return {
    delegate: (
      { phase, childSessionId }: { phase: "started" | "finished"; childSessionId: string },
      log: LogDiagnostic,
    ) => {
      const event = { event: "delegate_lifecycle", phase, childSessionId } as const;
      if (phase === "finished") {
        const delegate = delegates.get(childSessionId);
        if (delegates.delete(childSessionId)) typing.refresh();
        log({ ...event, decision: delegate ? "matched" : "unmatched", runId: delegate?.run.id });
        return;
      }
      if (!active) {
        log({ ...event, decision: "ignored", reason: "no_active_run" });
        return;
      }
      if (delegates.has(childSessionId)) {
        log({ ...event, decision: "ignored", reason: "duplicate" });
        return;
      }
      delegates.set(childSessionId, { run: active, deadline: Date.now() + DELEGATE_WAIT_MS });
      active.delegateRegistered = true;
      log({ ...event, decision: "accepted", runId: active.id });
    },
    abort: (ctx: ExtensionContext) => {
      if (ctx.isIdle()) return false;
      if (active) forgetDelegates(active);
      active = undefined;
      typing.refresh();
      ctx.abort();
      return true;
    },
  };
};
