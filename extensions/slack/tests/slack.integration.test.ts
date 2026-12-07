import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { createApi, type McpClient } from "../src/api";
import { slack } from "../src/extension";
import { compareTs } from "../src/messages";

const userId = "U0ME";
const channelId = "C0TEST";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Stored = { ts: string; userId: string; text: string };

const render = (messages: Stored[]) =>
  `Channel: #test (${channelId})\n\n` +
  messages
    .map(
      (message) =>
        `=== Message from Someone (${message.userId}) at 2026-12-03 12:00:00 GMT === \n` +
        `Message TS: ${message.ts}\n` +
        message.text
          .split("\n")
          .map((line) => (line ? `> ${line}` : ">"))
          .join("\n"),
    )
    .join("\n\n");

const toolResult = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

// Webhook posts land in the channel as the workflow bot, like the real webhook.
const createFakeSlack = ({ pageSize = 100 } = {}) => {
  const channel: Stored[] = [];
  const posts: string[] = [];
  let connects = 0;
  let sessionLive = true;
  let failingReads = 0;
  let clock = 1000;

  const post = (from: string, text: string) => {
    const ts = `${clock++}.000100`;
    channel.push({ ts, userId: from, text });
    return ts;
  };

  const readChannel = (body: { oldest?: string; limit: number; cursor?: string }) => {
    const newest = channel
      .filter(({ ts }) => !body.oldest || compareTs(ts, body.oldest) > 0)
      .reverse();
    const start = Number(body.cursor ?? 0);
    const page = newest.slice(start, start + Math.min(body.limit, pageSize));
    const more = start + page.length < newest.length;
    return toolResult({
      messages: render(page),
      pagination_info: more
        ? `There are more messages available. To view the next page, use cursor: \`${start + page.length}\``
        : "There are no more messages available.\n",
    });
  };

  // Each connection is one MCP session; a dropped session fails until the bridge reconnects.
  const connect = async () => {
    connects += 1;
    sessionLive = true;
    const callTool = async ({ name, arguments: body }: { name: string; arguments: never }) => {
      if (!sessionLive) throw new Error("Session not found");
      if (name !== "slack_read_channel") throw new Error(`Unexpected tool ${name}`);
      if (failingReads > 0) {
        failingReads -= 1;
        return { content: [{ type: "text", text: "ratelimited" }], isError: true };
      }
      return readChannel(body);
    };
    return { callTool, close: async () => undefined } as unknown as McpClient;
  };

  let failNextPost = false;
  const request: typeof fetch = async (_url, init) => {
    if (failNextPost) {
      failNextPost = false;
      return new Response("busy", { status: 503 });
    }
    const { text } = JSON.parse(init?.body as string) as { text: string };
    posts.push(text);
    post("B0WORKFLOW", text);
    return new Response("ok");
  };

  const api = createApi({ channelId, webhookUrl: "https://hooks.test/secret", connect, request });
  return {
    api,
    post,
    posts,
    connects: () => connects,
    dropSession: () => (sessionLive = false),
    failReads: (count: number) => (failingReads = count),
    failPost: () => (failNextPost = true),
  };
};

const fakePi = (id: string, startNew?: () => Promise<void>, events = createEventBus()) => {
  type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, Command>();
  let idle = true;
  const ctx = {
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
  const sendUserMessage = vi.fn((message: string, options?: { deliverAs?: string }) => {
    const command = commands.get(message.slice(1));
    if (command) {
      void command.handler("", ctx as never);
      return;
    }
    if (options?.deliverAs === "steer") return;
    emit("input", { source: "extension", text: message });
    idle = false;
    emit("agent_start");
  });
  const api = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(event, handler),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    getCommands: () => [
      ...Array.from(commands.keys(), (name) => ({ name, source: "extension" })),
      { name: "other-extension-command", source: "extension" },
    ],
    sendUserMessage,
    events,
  } as unknown as ExtensionAPI;
  const finish = (text: string, stopReason?: AssistantMessage["stopReason"]) => {
    emit("agent_end", {
      messages: [{ role: "assistant", content: [{ type: "text", text }], stopReason }],
    });
    idle = true;
    emit("agent_settled");
  };
  return { api, ctx, emit, sendUserMessage, finish };
};

const tempEnv = async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-slack-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { XDG_RUNTIME_DIR: join(root, "run"), XDG_STATE_HOME: join(root, "state") };
};

const options = (fake: ReturnType<typeof createFakeSlack>, env: NodeJS.ProcessEnv) => ({
  api: fake.api,
  channelId,
  userId,
  pollSeconds: 0.005,
  env,
});

const waitForCursor = (env: NodeJS.ProcessEnv) =>
  vi.waitFor(() => readFile(join(env.XDG_STATE_HOME!, "pi-slack", `${channelId}.cursor`), "utf8"));

const startBridge = async (fake = createFakeSlack(), env?: NodeJS.ProcessEnv) => {
  const bridgeEnv = env ?? (await tempEnv());
  const pi = fakePi("one");
  slack(pi.api, options(fake, bridgeEnv));
  await pi.emit("session_start");
  cleanups.push(() => pi.emit("session_shutdown"));
  return { fake, pi, env: bridgeEnv };
};

it("starts after existing history, steers, and posts settled replies without reading them back", async () => {
  const fake = createFakeSlack({ pageSize: 2 });
  fake.post(userId, "old prompt that must not replay");
  const { pi, env } = await startBridge(fake);
  await waitForCursor(env);

  fake.post("B0WORKFLOW", "webhook notification");
  fake.post("U0SOMEONE", "someone else");
  fake.post(userId, "what is 2+2\n\nshow working");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(1));
  expect(pi.sendUserMessage.mock.calls[0]).toEqual([
    "what is 2+2\n\nshow working",
    { deliverAs: undefined, expandPromptTemplates: true },
  ]);

  fake.post(userId, "use **bold**");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(2));
  expect(pi.sendUserMessage.mock.calls[1]).toEqual([
    "use **bold**",
    { deliverAs: "steer", expandPromptTemplates: true },
  ]);

  pi.finish("**4**, see [the docs](https://example.com/sum).");
  await vi.waitFor(() =>
    expect(fake.posts).toEqual(["4, see the docs (https://example.com/sum)."]),
  );
  // Give the poller several cycles to (not) pick up the bridge's own reply.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
});

it("splits long replies into several posts at text boundaries", async () => {
  const { fake, pi, env } = await startBridge();
  await waitForCursor(env);
  fake.post(userId, "write a lot");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledOnce());
  pi.finish(`${"x".repeat(9999)} ${"y".repeat(10)}`);
  await vi.waitFor(() => expect(fake.posts.map((text) => text.length)).toEqual([10_000, 10]));
});

it("reports failed runs, handles /stop while busy, and blocks other extension commands", async () => {
  const { fake, pi, env } = await startBridge();
  await waitForCursor(env);

  fake.post(userId, "Fail this run");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledOnce());
  pi.finish("Partial text", "error");
  await vi.waitFor(() =>
    expect(fake.posts).toEqual([
      "Pi failed while processing the request. See the Pi session for details.",
    ]),
  );

  fake.post(userId, "Start another run");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledTimes(2));
  fake.post(userId, "/STOP");
  await vi.waitFor(() => expect(pi.ctx.abort).toHaveBeenCalledOnce());
  pi.finish("Aborted partial", "aborted");
  fake.post(userId, "/other-extension-command now");
  await vi.waitFor(() => expect(fake.posts).toHaveLength(3));
  expect(fake.posts.slice(1)).toEqual([
    "Aborted current run.",
    "That command is only available in Pi.",
  ]);
  expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
});

it("replaces the session on /new, publishes its ID, and resumes from the saved cursor", async () => {
  const env = await tempEnv();
  const fake = createFakeSlack();
  const pointer = join(env.XDG_RUNTIME_DIR, "pi-slack", "session-id");
  const next = fakePi("two");
  slack(next.api, options(fake, env));
  const pi = fakePi("one", async () => {
    await pi.emit("session_shutdown");
    await next.emit("session_start");
  });
  slack(pi.api, options(fake, env));
  await pi.emit("session_start");
  cleanups.push(() => next.emit("session_shutdown"));
  expect(await readFile(pointer, "utf8")).toBe("one\n");
  expect((await stat(pointer)).mode & 0o777).toBe(0o600);
  await waitForCursor(env);

  fake.post(userId, "/new");
  fake.post(userId, "next session prompt");
  await vi.waitFor(() => expect(next.sendUserMessage).toHaveBeenCalledOnce());
  expect(pi.sendUserMessage.mock.calls.map(([message]) => message)).toEqual(["/slack-new-session"]);
  expect(await readFile(pointer, "utf8")).toBe("two\n");
  expect(fake.posts).toEqual(["New session started."]);

  await next.emit("session_shutdown");
  await expect(readFile(pointer, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  // A restart reads only after the saved cursor, so neither prompt nor /new replays.
  fake.post(userId, "after restart");
  const { pi: restarted } = await startBridge(fake, env);
  await vi.waitFor(() => expect(restarted.sendUserMessage).toHaveBeenCalledOnce());
  expect(restarted.sendUserMessage.mock.calls[0][0]).toBe("after restart");
});

it("reconnects a dropped MCP session, surfaces tool errors, and alerts while reading keeps failing", async () => {
  const { fake, pi, env } = await startBridge();
  await waitForCursor(env);
  expect(fake.connects()).toBe(1);

  fake.dropSession();
  fake.post(userId, "after reconnect");
  await vi.waitFor(() => expect(pi.sendUserMessage).toHaveBeenCalledOnce());
  expect(fake.connects()).toBe(2);

  fake.failReads(1);
  await vi.waitFor(() =>
    expect(pi.ctx.ui.setStatus).toHaveBeenCalledWith(
      "slack",
      "Slack slack_read_channel failed: ratelimited",
    ),
  );
  await vi.waitFor(() => expect(pi.ctx.ui.setStatus).toHaveBeenLastCalledWith("slack", undefined));
  expect(fake.posts).toEqual([]);

  fake.failReads(3);
  await vi.waitFor(() =>
    expect(fake.posts).toEqual([
      "Slack bridge cannot read Slack: Slack slack_read_channel failed: ratelimited",
      "Slack bridge can read Slack again.",
    ]),
  );
});

it("forwards each pi-ipc note to the webhook on arrival, even while busy, until shutdown", async () => {
  const events = createEventBus();
  const fake = createFakeSlack();
  const pi = fakePi("one", undefined, events);
  const env = await tempEnv();
  slack(pi.api, options(fake, env));
  await pi.emit("session_start");
  await waitForCursor(env);

  fake.post(userId, "long task");
  await vi.waitFor(() => expect(pi.ctx.isIdle()).toBe(false));
  const alert = "PR #12 needs review\nhttps://github.com/org/repo/pull/12";
  events.emit("pi-ipc:note", { message: "Model context for PR 12", displayText: alert });
  fake.failPost();
  events.emit("pi-ipc:note", { message: "Nightly build passed" });
  events.emit("pi-ipc:note", { unexpected: true });
  // The second post is retried after a webhook 503.
  await vi.waitFor(() => expect(fake.posts).toEqual([alert, "Nightly build passed"]), {
    timeout: 3000,
  });

  await pi.emit("session_shutdown");
  events.emit("pi-ipc:note", { message: "after shutdown" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.posts).toHaveLength(2);
});
