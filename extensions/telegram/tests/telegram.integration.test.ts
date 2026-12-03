import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createEventBus, type EventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, test as testCases, vi } from "vitest";
import { createApi } from "../src/api";
import { telegram } from "../src/extension";
import { ipc, sendUserMessage } from "../../ipc/src/extension";
import { buildPrompt, type TelegramMessage } from "../src/prompt";

const userId = 42;
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const dm = (message_id: number, fields: Partial<TelegramMessage> = {}): TelegramMessage => ({
  message_id,
  chat: { type: "private", id: userId },
  from: { id: userId, is_bot: false },
  ...fields,
});

const update = (update_id: number, message: TelegramMessage) => ({ update_id, message });

const createMockTelegram = (maxUpdates = Infinity) => {
  type Update = { update_id: number; message?: TelegramMessage; edited_message?: TelegramMessage };
  const updates: Update[] = [];
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const fetchMock: typeof fetch = async (url, init) => {
    const method = new URL(url instanceof Request ? url.url : url).pathname.split("/").at(-1)!;
    if (init?.body instanceof FormData) {
      calls.push({ method, body: Object.fromEntries(init.body) });
      return Response.json({ ok: true, result: true });
    }
    const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as Record<
      string,
      unknown
    >;
    calls.push({ method, body });
    if (method === "getUpdates") {
      await delay(5, undefined, { signal: init?.signal ?? undefined });
      return Response.json({
        ok: true,
        result: updates
          .filter((item) => item.update_id >= Number(body.offset ?? 0))
          .slice(0, maxUpdates),
      });
    }
    if (method === "getFile")
      return Response.json({ ok: true, result: { file_path: body.file_id } });
    if (method === "photo") return new Response("fake-jpeg");
    if (method === "sendMessage" && body.text === "Reject this note") {
      return Response.json({ ok: false, error_code: 400 }, { status: 400 });
    }
    return Response.json({ ok: true, result: true });
  };
  const api = createApi("123:mock-only", fetchMock);
  const richMessages = () => calls.filter(({ method }) => method === "sendRichMessage");
  const plainMessages = () => calls.filter(({ method }) => method === "sendMessage");
  return { api, calls, richMessages, plainMessages, updates };
};

const fakePi = (
  id: string,
  cwd: string,
  startNew?: () => Promise<void>,
  events: EventBus = createEventBus(),
) => {
  type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, Command>();
  const tools: Parameters<ExtensionAPI["registerTool"]>[0][] = [];
  let idle = true;
  const ctx = {
    cwd,
    model: {},
    sessionManager: { getSessionId: () => id },
    isIdle: () => idle,
    abort: vi.fn(),
    ui: { setStatus: vi.fn(), notify: vi.fn() },
    newSession: async () => {
      await startNew?.();
      return { cancelled: false };
    },
  };
  const emit = (event: string, value?: unknown) => handlers.get(event)?.(value, ctx);
  const sendUserMessage = vi.fn((message, options) => {
    if (typeof message === "string") {
      const command = commands.get(message.slice(1));
      void command?.handler("", ctx as never);
    }
    if (options?.deliverAs === "steer") return;
    if (!Array.isArray(message)) return;
    emit("input", { source: "extension", text: message[0]?.text });
    idle = false;
    emit("agent_start");
  });
  const api = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(event, handler),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    getCommands: () => Array.from(commands.keys(), (name) => ({ name, source: "extension" })),
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.push(tool),
    sendUserMessage,
    events,
  } as unknown as ExtensionAPI;
  const endAssistant = (
    content: string | AssistantMessage["content"],
    stopReason?: AssistantMessage["stopReason"],
  ) =>
    emit("agent_end", {
      messages: [
        {
          role: "assistant",
          content: typeof content === "string" ? [{ type: "text", text: content }] : content,
          stopReason,
        },
      ],
    });
  const settle = () => {
    idle = true;
    emit("agent_settled");
  };
  return { api, ctx, tools, emit, sendUserMessage, endAssistant, settle };
};

const tempDirectory = async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-telegram-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
};

const startBridge = async (mock = createMockTelegram(), events?: EventBus) => {
  const root = await tempDirectory();
  const pi = fakePi("one", root, undefined, events);
  const env = { XDG_RUNTIME_DIR: root, XDG_STATE_HOME: root };
  telegram(pi.api, { api: mock.api, allowedUserId: userId, botId: "123", env });
  await pi.emit("session_start");
  cleanups.push(() => pi.emit("session_shutdown"));
  return { mock, pi, env };
};

testCases.each([
  { name: "delegate completion", customType: "pi-ipc.delegate-settled", mirrored: true },
  { name: "unrelated notification", customType: "other-extension", mirrored: false },
  { name: "terminal prompt", customType: undefined, mirrored: false },
])(
  "mirrors only eligible runs started outside Telegram: $name",
  async ({ customType, mirrored }) => {
    const { mock, pi } = await startBridge();

    pi.emit(
      "before_agent_start",
      customType ? { messageType: "custom", message: { customType } } : { messageType: "user" },
    );
    pi.emit("agent_start");
    pi.endAssistant("Not yet settled");
    expect(mock.richMessages()).toEqual([]);

    pi.endAssistant("The delegate finished");
    pi.settle();
    pi.settle();
    expect(mock.richMessages()).toEqual(
      mirrored
        ? [
            {
              method: "sendRichMessage",
              body: { chat_id: userId, rich_message: { markdown: "The delegate finished" } },
            },
          ]
        : [],
    );
  },
);

it("authorizes one DM, groups albums across polls, steers, and sends only settled answer text", async () => {
  const { mock, pi } = await startBridge(createMockTelegram(5));

  mock.updates.push(
    update(1, dm(1, { from: { id: 7, is_bot: false }, text: "unauthorized" })),
    update(2, dm(2, { chat: { type: "group", id: userId }, text: "group" })),
    update(3, dm(3, { chat: { type: "private", id: 7 }, text: "different DM" })),
    { update_id: 4, edited_message: dm(4, { text: "edited" }) },
    update(
      5,
      dm(5, {
        caption: "Explain these",
        media_group_id: "album",
        photo: [{ file_id: "small" }, { file_id: "photo" }],
      }),
    ),
    update(
      6,
      dm(6, {
        caption: "Include the second",
        media_group_id: "album",
        photo: [{ file_id: "photo" }],
      }),
    ),
  );
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(1));
  expect(mock.calls).toContainEqual({
    method: "getUpdates",
    body: { offset: 6, timeout: 1, allowed_updates: ["message"] },
  });
  const [prompt] = pi.sendUserMessage.mock.calls[0];
  expect(prompt[0].text).toContain(
    "Explain these\n\nInclude the second\n\nAttachments saved locally:",
  );
  const paths = prompt[0].text.match(/^- (.+)$/gm).map((line: string) => line.slice(2)) as string[];
  for (const path of paths)
    cleanups.push(() => rm(join(path, ".."), { recursive: true, force: true }));
  expect(prompt.slice(1)).toEqual(
    Array.from({ length: 2 }, () => ({
      type: "image",
      mimeType: "image/jpeg",
      data: Buffer.from("fake-jpeg").toString("base64"),
    })),
  );
  expect(
    mock.calls.filter(({ method }) => method === "getFile").map(({ body }) => body.file_id),
  ).toEqual(["photo", "photo"]);

  mock.updates.push(update(7, dm(7, { text: "Focus on the first" })));
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(2));
  expect(pi.sendUserMessage.mock.calls[1][1]).toMatchObject({
    deliverAs: "steer",
    expandPromptTemplates: true,
  });
  pi.emit("tool_execution_start", { toolName: "bash" });
  pi.emit("tool_execution_update", { partialResult: "tool progress" });
  pi.endAssistant("Preamble");
  expect(mock.richMessages()).toEqual([]);
  pi.endAssistant([
    { type: "thinking", thinking: "private thoughts" },
    { type: "text", text: "**Final** answer" },
  ]);
  pi.settle();
  await vi.waitFor(() =>
    expect(mock.richMessages()).toEqual([
      {
        method: "sendRichMessage",
        body: { chat_id: userId, rich_message: { markdown: "**Final** answer" } },
      },
    ]),
  );
  expect(new Set(mock.calls.map(({ method }) => method))).toEqual(
    new Set(["getUpdates", "getFile", "photo", "sendChatAction", "sendRichMessage"]),
  );
});

// The real pi-ipc extension, sharing the bridge's event bus as extensions do in one Pi.
const startIpc = async (events: EventBus, sessionId: string, isIdle: () => boolean) => {
  const runtimeDir = await tempDirectory();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const api = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerMessageRenderer: () => undefined,
    appendEntry: () => undefined,
    sendMessage: () => undefined,
    events,
    // Typed from ipc itself: CI installs the latest Pi at the root, but ipc resolves its own copy.
  } as unknown as Parameters<typeof ipc>[0];
  const ctx = {
    isIdle,
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => sessionId,
      getLeafId: () => "leaf",
    },
  };
  const emit = async (event: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
  };
  ipc(api, { runtimeDir });
  await emit("session_start");
  cleanups.push(() => emit("session_shutdown"));
  return (note: { requestId: string; message: string; displayText?: string }) =>
    sendUserMessage(sessionId, { ...note, deliverAs: "note" }, { runtimeDir });
};

it("forwards each pi-ipc note once as plain text, idle or busy", async () => {
  const events = createEventBus();
  const { mock, pi } = await startBridge(createMockTelegram(), events);
  const sendNote = await startIpc(events, "one", () => pi.ctx.isIdle());

  const display = "org/my_repo#7 · PR comment · @octo\nhttps://github.com/org/my_repo/pull/7";
  const idleNote = { requestId: randomUUID(), message: "Model context", displayText: display };
  await sendNote(idleNote);
  await sendNote(idleNote);
  mock.updates.push(update(1, dm(1, { text: "Start a run" })));
  await vi.waitFor(() => expect(pi.ctx.isIdle()).toBe(false));
  await sendNote({ requestId: randomUUID(), message: "Busy *context* with no label" });
  await sendNote({ requestId: randomUUID(), message: "Context", displayText: "Reject this note" });

  const plain = (text: string) => ({
    chat_id: userId,
    text,
    link_preview_options: { is_disabled: true },
  });
  await vi.waitFor(() =>
    expect(mock.plainMessages().map(({ body }) => body)).toEqual([
      plain(display),
      plain("Busy *context* with no label"),
      plain("Reject this note"),
    ]),
  );
  await vi.waitFor(() =>
    expect(pi.ctx.ui.notify).toHaveBeenCalledWith(
      "Could not forward the note to Telegram: Telegram sendMessage failed (HTTP 400)",
      "error",
    ),
  );
  expect(mock.richMessages()).toEqual([]);
  expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
});

it("reports failed runs without showing partial text, and handles /stop while busy", async () => {
  const { mock, pi } = await startBridge();

  mock.updates.push(update(1, dm(1, { text: "Fail this run" })));
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(1));
  pi.endAssistant("Partial text", "error");
  pi.settle();
  expect(mock.richMessages().map(({ body }) => body.rich_message)).toEqual([
    {
      markdown: "Pi failed while processing the request. See the Pi session for details.",
    },
  ]);

  mock.updates.push(update(2, dm(2, { text: "Start another run" })));
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(2));
  mock.updates.push(update(3, dm(3, { text: "/stop" })));
  await vi.waitFor(() => expect(pi.ctx.abort).toHaveBeenCalledOnce());
  pi.endAssistant("Aborted partial", "aborted");
  pi.settle();
  expect(mock.richMessages()).toHaveLength(2);
  expect(mock.richMessages()[1].body.rich_message).toEqual({ markdown: "Aborted current run." });
});

it("publishes /new's replacement ID and uses the saved cursor", async () => {
  const root = await tempDirectory();
  const mock = createMockTelegram();
  const env = { XDG_RUNTIME_DIR: join(root, "run"), XDG_STATE_HOME: join(root, "state") };
  const pointer = join(env.XDG_RUNTIME_DIR, "pi-telegram", "session-id");
  const options = { api: mock.api, allowedUserId: userId, botId: "123", env };
  const next = fakePi("two", root);
  telegram(next.api, options);
  const pi = fakePi("one", root, async () => {
    await pi.emit("session_shutdown");
    await next.emit("session_start");
  });
  telegram(pi.api, options);
  await pi.emit("session_start");
  cleanups.push(
    () => pi.emit("session_shutdown"),
    () => next.emit("session_shutdown"),
  );
  expect(await readFile(pointer, "utf8")).toBe("one\n");
  expect((await stat(pointer)).mode & 0o777).toBe(0o600);

  mock.updates.push(
    update(1, dm(1, { text: "/new" })),
    update(2, dm(2, { text: "next session prompt" })),
  );
  await vi.waitFor(() => expect(next.sendUserMessage).toHaveBeenCalledTimes(1));
  expect(pi.sendUserMessage.mock.calls.map(([msg]) => msg)).toEqual(["/telegram-new-session"]);
  expect(await readFile(pointer, "utf8")).toBe("two\n");
  expect(await readFile(join(env.XDG_STATE_HOME, "pi-telegram/123.offset"), "utf8")).toBe("3\n");
  expect(mock.richMessages().map(({ body }) => body.rich_message)).toEqual([
    { markdown: "New session started." },
  ]);
  await next.emit("session_shutdown");
  await expect(readFile(pointer, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("uploads a file explicitly and splits long Rich Messages without splitting a character", async () => {
  const mock = createMockTelegram();
  const root = await tempDirectory();
  const pi = fakePi("one", root);
  telegram(pi.api, { api: mock.api, allowedUserId: userId, botId: "123" });
  await writeFile(join(root, "notes.txt"), "a file");
  const tool = pi.tools[0];
  expect(tool.name).toBe("telegram_attach");
  await tool.execute("test", { path: "notes.txt" }, undefined, undefined, pi.ctx as never);
  const upload = mock.calls[0];
  expect(upload.method).toBe("sendDocument");
  expect(upload.body.chat_id).toBe(String(userId));
  expect(await (upload.body.document as File).text()).toBe("a file");

  const text = "x".repeat(32767) + "🙂tail";
  await mock.api.sendText(userId, text);
  const parts = mock
    .richMessages()
    .map(({ body }) => (body.rich_message as { markdown: string }).markdown);
  expect(parts).toEqual(["x".repeat(32767), "🙂tail"]);
});

testCases.each([
  ["animation", "animation-1.gif", { mime_type: "image/gif" }],
  ["video", "video-1.mp4", {}],
  ["audio", "audio-1.mp3", {}],
  ["voice", "voice-1.ogg", {}],
  ["document", "notes.pdf", { file_name: "notes.pdf" }],
] as const)("passes %s to Pi as a local path", async (kind, name, fields) => {
  const download = vi.fn(async (_id: string, name: string) => `/attachments/${name}`);
  const message = dm(1, { caption: "See file", [kind]: { file_id: "a", ...fields } });
  if (kind === "animation") message.document = { file_id: "legacy-duplicate" };
  const signal = new AbortController().signal;
  expect(await buildPrompt({ download }, [message], signal)).toEqual([
    { type: "text", text: `See file\n\nAttachments saved locally:\n- /attachments/${name}` },
  ]);
  expect(download).toHaveBeenCalledExactlyOnceWith("a", name, signal);
});
