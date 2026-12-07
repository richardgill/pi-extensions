import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { SlackApi } from "./api";
import { poll } from "./poll";
import { openState } from "./state";
import { createTurn } from "./turn";

type Options = {
  api: SlackApi;
  channelId: string;
  userId: string;
  pollSeconds: number;
  env?: NodeJS.ProcessEnv;
};
const NEW_COMMAND = "slack-new-session";
// pi-ipc emits this once per accepted note, on arrival, even while Pi is busy.
const NOTE_RECEIVED_EVENT = "pi-ipc:note";
const noteSchema = z.object({ message: z.string(), displayText: z.string().optional() });

const forwardNote = (api: SlackApi, ctx: ExtensionContext, data: unknown, signal: AbortSignal) => {
  const note = noteSchema.safeParse(data);
  if (!note.success) return;
  void api.post(note.data.displayText ?? note.data.message, signal).catch((error: unknown) => {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : "unknown error";
    ctx.ui.notify(`Could not forward the note to Slack: ${reason}`, "error");
  });
};

export const slack = (pi: ExtensionAPI, options: Options): void => {
  const { api, channelId, userId, pollSeconds, env } = options;
  const turn = createTurn(pi, api);
  let controller: AbortController | undefined;
  let closeSession: (() => void) | undefined;
  let finishNew: ((reply: string) => void) | undefined;

  // Only a command context can create a session. Do not expose arbitrary Pi commands to Slack.
  pi.registerCommand(NEW_COMMAND, {
    description: "Run a pending Slack /new request",
    handler: async (_args, ctx) => {
      const finish = finishNew;
      finishNew = undefined;
      if (!finish) return;
      try {
        const result = await ctx.newSession();
        finish(result.cancelled ? "New session cancelled." : "New session started.");
      } catch {
        finish("Could not start a new Pi session.");
      }
    },
  });

  const dispatch = async (prompt: string, ctx: ExtensionContext, signal: AbortSignal) => {
    const text = prompt.trim();
    const command = text.toLowerCase();
    const reply = (notice: string) => api.post(notice, signal);
    if (command === "/stop") {
      await reply(turn.abort(ctx) ? "Aborted current run." : "No active run.");
      return;
    }
    if (command === "/new") {
      if (!ctx.isIdle()) {
        await reply("Cannot start a new session while Pi is busy. Send /stop first.");
        return;
      }
      const confirmation = await new Promise<string>((resolveNew) => {
        finishNew = resolveNew;
        const options = { deliverAs: undefined, expandPromptTemplates: true };
        pi.sendUserMessage(`/${NEW_COMMAND}`, options);
      });
      // The command can replace the extension instance and abort this poll before confirming.
      await api.post(confirmation);
      return;
    }

    const slash = text.match(/^\/(\S+)/)?.[1];
    if (
      slash &&
      pi.getCommands().some(({ source, name }) => source === "extension" && name === slash)
    ) {
      await reply("That command is only available in Pi.");
      return;
    }
    if (!text) return;
    if (!ctx.model) {
      await reply("No model is selected in Pi.");
      return;
    }
    turn.submit(text, ctx, signal);
  };

  pi.on("session_start", async (_event, ctx) => {
    const state = openState(channelId, env);
    const session = new AbortController();
    controller = session;
    const { signal } = session;
    const withdrawSessionId = state.publishSessionId(ctx.sessionManager.getSessionId());
    const stopNotes = pi.events.on(NOTE_RECEIVED_EVENT, (data) =>
      forwardNote(api, ctx, data, signal),
    );
    closeSession = () => {
      stopNotes();
      withdrawSessionId();
    };
    void poll({
      api,
      userId,
      state,
      intervalMs: pollSeconds * 1000,
      signal,
      dispatch: async (message) => {
        try {
          await dispatch(message.text, ctx, signal);
        } catch {
          if (signal.aborted) return;
          await api.post("Could not process the Slack message.", signal);
        }
      },
      setError: (error) => ctx.ui.setStatus("slack", error),
      alert: (text) => api.post(text, signal).catch(() => undefined),
    });
  });

  pi.on("session_shutdown", () => {
    // A Slack /new awaits its command inside the poll; awaiting the poll here would deadlock.
    controller?.abort();
    const close = closeSession;
    closeSession = undefined;
    close?.();
  });
};
