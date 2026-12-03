import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { TelegramApi } from "./api";
import { poll } from "./poll";
import { listenForPosts } from "./post";
import { buildPrompt, type TelegramMessage } from "./prompt";
import { openState } from "./state";
import { createTurn } from "./turn";

type Options = { api: TelegramApi; allowedUserId: number; botId: string; env?: NodeJS.ProcessEnv };
const NEW_COMMAND = "telegram-new-session";

export const telegram = (pi: ExtensionAPI, { api, allowedUserId, botId, env }: Options): void => {
  const turn = createTurn(pi, api, allowedUserId);
  let controller: AbortController | undefined;
  let closeSession: (() => Promise<void>) | undefined;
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
    const sessionId = ctx.sessionManager.getSessionId();
    const session = new AbortController();
    controller = session;
    const { signal } = session;
    const closePosts = await listenForPosts({
      runtimeDir: state.runtimeDir,
      sessionId,
      signal,
      post: (text, signal) => api.sendText(allowedUserId, text, signal),
    });
    try {
      signal.throwIfAborted();
      const withdrawSessionId = state.publishSessionId(sessionId);
      closeSession = async () => {
        try {
          withdrawSessionId();
        } finally {
          await closePosts();
        }
      };
    } catch (error) {
      session.abort();
      await closePosts();
      throw error;
    }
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
    await close?.();
  });
};
