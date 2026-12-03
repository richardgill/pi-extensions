import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { z } from "zod";
import type { TelegramApi } from "./api";
import { poll } from "./poll";
import { buildPrompt, type TelegramMessage } from "./prompt";
import { openState } from "./state";
import { createTurn } from "./turn";

type Options = { api: TelegramApi; allowedUserId: number; botId: string; env?: NodeJS.ProcessEnv };
const NEW_COMMAND = "telegram-new-session";
// pi-ipc emits this once per accepted note, on arrival, even while Pi is busy.
const NOTE_RECEIVED_EVENT = "pi-ipc:note";
const noteSchema = z.object({ message: z.string(), displayText: z.string().optional() });

export const telegram = (pi: ExtensionAPI, { api, allowedUserId, botId, env }: Options): void => {
  let controller: AbortController | undefined;
  const turn = createTurn(pi, api, allowedUserId, () => controller?.signal);
  let closeSession: (() => void) | undefined;
  let finishNew: ((reply: string) => void) | undefined;

  // Only a command context can create a session. Do not expose arbitrary Pi commands to Telegram.
  pi.registerCommand(NEW_COMMAND, {
    description: "Run a pending Telegram /new request",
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

  const dispatch = async (
    messages: TelegramMessage[],
    ctx: ExtensionContext,
    signal: AbortSignal,
  ) => {
    const command = messages.length === 1 ? messages[0].text?.trim().toLowerCase() : undefined;
    const reply = (text: string) => api.sendText(allowedUserId, text, signal);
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
      await api.sendText(allowedUserId, confirmation);
      return;
    }

    const first = messages
      .map((message) => (message.text ?? message.caption ?? "").trim())
      .find(Boolean);
    const slash = first?.match(/^\/(\S+)/)?.[1];
    if (
      slash &&
      pi.getCommands().some(({ source, name }) => source === "extension" && name === slash)
    ) {
      await reply("That command is only available in Pi.");
      return;
    }
    const prompt = await buildPrompt(api, messages, signal);
    signal.throwIfAborted();
    if (!prompt.length) return;
    if (!ctx.model) {
      await reply("No model is selected in Pi.");
      return;
    }
    turn.submit(prompt, ctx, signal);
  };

  pi.registerTool({
    name: "telegram_attach",
    label: "Telegram attachment",
    description: "Send a local file to the authorized Telegram DM.",
    parameters: Type.Object({ path: Type.String({ description: "Local file path" }) }),
    executionMode: "sequential",
    async execute(_id, { path }, signal, _onUpdate, ctx) {
      await api.sendAttachment(allowedUserId, resolve(ctx.cwd, path.replace(/^@/, "")), signal);
      return {
        content: [{ type: "text", text: "Sent the file to Telegram." }],
        details: undefined,
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const state = openState(botId, env);
    const session = new AbortController();
    controller = session;
    const { signal } = session;
    const withdrawSessionId = state.publishSessionId(ctx.sessionManager.getSessionId());
    // Notes are display text shared with the Pi transcript, so send them literally.
    const stopNotes = pi.events.on(NOTE_RECEIVED_EVENT, (data) => {
      const note = noteSchema.safeParse(data);
      if (!note.success) return;
      const text = note.data.displayText ?? note.data.message;
      void api.sendPlainText(allowedUserId, text, signal).catch((error: unknown) => {
        if (signal.aborted) return;
        const reason = error instanceof Error ? error.message : "unknown error";
        // Polling clears this status on its next successful update.
        ctx.ui.setStatus("telegram", `Could not forward a note: ${reason}`);
        ctx.ui.notify(`Could not forward the note to Telegram: ${reason}`, "error");
      });
    });
    closeSession = () => {
      stopNotes();
      withdrawSessionId();
    };
    void poll({
      api,
      allowedUserId,
      state,
      signal,
      dispatch: async (messages) => {
        try {
          await dispatch(messages, ctx, signal);
        } catch {
          if (signal.aborted) return;
          await api.sendText(allowedUserId, "Could not process the Telegram message.", signal);
        }
      },
      setError: (error) => ctx.ui.setStatus("telegram", error),
    });
  });

  pi.on("session_shutdown", async () => {
    // A Telegram /new awaits its command inside the poll; awaiting the poll here would deadlock.
    controller?.abort();
    const close = closeSession;
    closeSession = undefined;
    close?.();
  });
};
