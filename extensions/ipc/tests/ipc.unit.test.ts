import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createEventBus,
  type ExecResult,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageRenderer,
  type MessageRenderOptions,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, test as testCases, vi } from "vitest";

import {
  CHILD_ENV,
  eventKey,
  IPC_EVENT,
  ipc,
  MESSAGE_TYPE,
  NOTE_RECEIVED_EVENT,
  PARENT_SESSION_ENV,
  parseEnvelope,
  parseUserMessageRequest,
  RECEIPT_TYPE,
  sendEnvelope,
  sendUserMessage,
  socketPathForSession,
  startReceiver,
  TASK_SLUG_ENV,
  truncatePiJqOutput,
  type DelegateSettledEnvelope,
  type IpcOptions,
  type UserMessageInput,
  type UserMessageRequest,
} from "../src/extension";
import { DEFAULT_IPC_CONFIG, IpcConfigSchema } from "../src/config";
import { sendEvent } from "../src/protocol";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type SentMessage = { message: unknown; options: unknown };
type FakePi = {
  api: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  receipts: { customType: string; data: unknown }[];
  messages: SentMessage[];
  userMessages: SentMessage[];
  renderers: Map<string, MessageRenderer<unknown>>;
  exec: ReturnType<typeof vi.fn>;
  events: { channel: string; data: unknown }[];
};

const tempDirs: string[] = [];

const renderOptions: MessageRenderOptions = {
  expanded: false,
  outputPad: 0,
  keyText: () => "",
  keyHint: () => "",
};

const createTempDir = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "pi-ipc-test-"));
  tempDirs.push(directory);
  return directory;
};

const envelope = (overrides: Partial<DelegateSettledEnvelope> = {}): DelegateSettledEnvelope => ({
  childSessionId: randomUUID(),
  taskSlug: "ipc-task",
  leafId: randomUUID(),
  cwd: "/tmp/project",
  timestamp: Date.now(),
  ...overrides,
});

const createPi = (
  execResult: ExecResult = {
    stdout: "task complete",
    stderr: "",
    code: 0,
    killed: false,
    truncated: false,
  },
): FakePi => {
  const handlers = new Map<string, Handler[]>();
  const receipts: { customType: string; data: unknown }[] = [];
  const messages: SentMessage[] = [];
  const userMessages: SentMessage[] = [];
  const renderers = new Map<string, MessageRenderer<unknown>>();
  const exec = vi.fn(async () => execResult);
  const events: { channel: string; data: unknown }[] = [];
  const api = {
    exec,
    events: { emit: (channel: string, data: unknown) => events.push({ channel, data }) },
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    appendEntry: (customType: string, data: unknown) => receipts.push({ customType, data }),
    registerMessageRenderer: (customType: string, renderer: MessageRenderer<unknown>) =>
      renderers.set(customType, renderer),
    sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
    sendUserMessage: (message: unknown, options: unknown) =>
      userMessages.push({ message, options }),
  } as unknown as ExtensionAPI;

  return { api, handlers, receipts, messages, userMessages, renderers, exec, events };
};

const createContext = ({
  idle = true,
  entries = [],
  sessionId = randomUUID(),
  leafId = randomUUID(),
}: {
  idle?: boolean | (() => boolean);
  entries?: unknown[];
  sessionId?: string;
  leafId?: string;
} = {}): ExtensionContext =>
  ({
    cwd: "/tmp/project",
    isIdle: () => (typeof idle === "function" ? idle() : idle),
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => sessionId,
      getLeafId: () => leafId,
    },
  }) as unknown as ExtensionContext;

const emit = async (
  fake: FakePi,
  event: string,
  ctx: ExtensionContext,
  value: unknown = {},
): Promise<void> => {
  for (const handler of fake.handlers.get(event) ?? []) await handler(value, ctx);
};

type ParentHarnessOptions = {
  idle?: boolean | (() => boolean);
  entries?: unknown[];
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  execResult?: ExecResult;
  configureFake?: (fake: FakePi) => void;
  ipcOptions?: Omit<IpcOptions, "env" | "runtimeDir">;
};

const startParentHarness = async ({
  idle,
  entries,
  sessionId = randomUUID(),
  env = {},
  execResult,
  configureFake,
  ipcOptions,
}: ParentHarnessOptions = {}) => {
  const runtimeDir = await createTempDir();
  const fake = createPi(execResult);
  configureFake?.(fake);
  const ctx = createContext({ idle, entries, sessionId });
  const socketPath = socketPathForSession(sessionId, runtimeDir);
  ipc(fake.api, { env, runtimeDir, ...ipcOptions });
  await emit(fake, "session_start", ctx, { type: "session_start", reason: "startup" });

  return {
    runtimeDir,
    sessionId,
    socketPath,
    env,
    fake,
    ctx,
    send: (value: DelegateSettledEnvelope, options: Parameters<typeof sendEnvelope>[2] = {}) =>
      sendEnvelope(socketPath, value, options),
    sendUserMessage: (request: UserMessageInput) =>
      sendUserMessage(sessionId, request, { runtimeDir }),
    shutdown: () =>
      emit(fake, "session_shutdown", ctx, { type: "session_shutdown", reason: "quit" }),
  };
};

const renderFriendlyNotification = (taskSlug: string): string[] => {
  const fake = createPi();
  const value = envelope({ taskSlug });
  ipc(fake.api, { env: {} });
  const renderer = fake.renderers.get(MESSAGE_TYPE);
  if (!renderer) throw new Error("IPC message renderer was not registered");

  const component = renderer(
    {
      role: "custom",
      customType: MESSAGE_TYPE,
      content: "model-only content",
      display: true,
      details: { ...value, output: "task complete" },
      timestamp: 0,
    },
    renderOptions,
    {
      fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
    } as never,
  );
  return component?.render(200).map((line) => line.trimEnd()) ?? [];
};

const rawExchange = (socketPath: string, chunks: (Buffer | string)[]): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const response: Buffer[] = [];
    socket.on("connect", () => {
      chunks.forEach((chunk) => socket.write(chunk));
      socket.end();
    });
    socket.on("data", (chunk: Buffer) => response.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(response).toString("utf8")));
    socket.on("error", reject);
  });

const wireUserMessage = (request: UserMessageInput): string =>
  JSON.stringify({ version: 1, type: "user_message", ...request });

const runCli = (args: string[]) => {
  const cli = new URL("../src/cli.ts", import.meta.url);
  // An invalid session ID ensures validation tests cannot contact a live IPC socket.
  return spawnSync(process.execPath, ["--import", "tsx", cli.pathname, "invalid ID", ...args], {
    encoding: "utf8",
    input: "",
    timeout: 5000,
  });
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("parseEnvelope", () => {
  testCases.each([
    ["non-JSON", "nope"],
    ["an array", "[]"],
    ["an unexpected envelope field", JSON.stringify({ ...envelope(), extra: "value" })],
    ["a missing session ID", JSON.stringify({ ...envelope(), childSessionId: undefined })],
    ["a missing task slug", JSON.stringify({ ...envelope(), taskSlug: undefined })],
    ["an invalid task slug", JSON.stringify(envelope({ taskSlug: "bad slug" }))],
    ["an invalid timestamp", JSON.stringify(envelope({ timestamp: -1 }))],
    ["an oversized cwd", JSON.stringify(envelope({ cwd: "x".repeat(2049) }))],
    ["an oversized frame", JSON.stringify(envelope()).padEnd(16385)],
  ])("rejects %s", (_name, input) => {
    expect(parseEnvelope(input)).toBeUndefined();
  });

  it("accepts a valid envelope", () => {
    const value = envelope();
    expect(parseEnvelope(JSON.stringify(value))).toEqual(value);
  });
});

describe("parseUserMessageRequest", () => {
  const request = (overrides: Partial<UserMessageRequest> = {}): UserMessageRequest => ({
    version: 1,
    requestId: randomUUID(),
    type: "user_message",
    message: "Review this",
    deliverAs: "steer",
    expandPromptTemplates: true,
    ...overrides,
  });

  it("allows bounded display text only for notes", () => {
    const labeledNote = request({ deliverAs: "note", displayText: "Build passed\nSee Telegram" });
    expect(parseUserMessageRequest(JSON.stringify(labeledNote))).toEqual(labeledNote);
    for (const invalid of [
      { ...labeledNote, deliverAs: "steer" },
      { ...labeledNote, deliverAs: "followUp" },
      { ...labeledNote, displayText: null },
      { ...labeledNote, displayText: " " },
      { ...labeledNote, displayText: "text\x1b[31m" },
    ]) {
      expect(parseUserMessageRequest(JSON.stringify(invalid))).toBeUndefined();
    }
  });

  it("defaults prompt expansion and rejects malformed requests", () => {
    const { expandPromptTemplates: _expandPromptTemplates, ...withoutExpansion } = request();
    expect(parseUserMessageRequest(JSON.stringify(withoutExpansion))).toEqual({
      ...withoutExpansion,
      expandPromptTemplates: true,
    });
    expect(parseUserMessageRequest(JSON.stringify(request({ message: " " })))).toBeUndefined();
    expect(
      parseUserMessageRequest(JSON.stringify(request({ requestId: "bad id" }))),
    ).toBeUndefined();
    expect(
      parseUserMessageRequest(JSON.stringify(request({ message: "x".repeat(8193) }))),
    ).toBeUndefined();
    expect(
      parseUserMessageRequest(JSON.stringify({ ...request(), unexpected: true })),
    ).toBeUndefined();
  });
});

describe("user message size limits", () => {
  const note = {
    requestId: randomUUID(),
    deliverAs: "note",
    message: "é".repeat(4096),
    displayText: "é".repeat(2048),
  } as const;
  const escaped = { ...note, message: "\x01".repeat(1000) };
  const frameLimit = {
    ...escaped,
    message: escaped.message + "x".repeat(16384 - Buffer.byteLength(wireUserMessage(escaped))),
  };

  testCases.each([
    {
      name: "ASCII display text",
      atLimit: { ...note, displayText: "x".repeat(4096) },
      overLimit: { ...note, displayText: "x".repeat(4097) },
      error: "Display text is 4097 bytes (limit: 4096 bytes)",
    },
    {
      name: "multibyte display text",
      atLimit: note,
      overLimit: { ...note, displayText: `${note.displayText}x` },
      error: "Display text is 4097 bytes (limit: 4096 bytes)",
    },
    {
      name: "hidden note context",
      atLimit: note,
      overLimit: { ...note, message: `${note.message}x` },
      error: "Note message is 8193 bytes (limit: 8192 bytes)",
    },
    {
      name: "encoded JSON after escaping",
      atLimit: frameLimit,
      overLimit: { ...frameLimit, message: `${frameLimit.message}x` },
      error: "Encoded JSON request is 16385 bytes (limit: 16384 bytes)",
    },
  ])(
    "enforces the $name limit and reports the byte count",
    async ({ atLimit, overLimit, error }) => {
      const { socketPath, sendUserMessage, fake, shutdown } = await startParentHarness();
      try {
        expect(parseUserMessageRequest(wireUserMessage(atLimit))).toMatchObject(atLimit);
        expect(await sendUserMessage(atLimit)).toMatchObject({ ok: true, delivery: "note" });
        expect(fake.events).toEqual([
          {
            channel: NOTE_RECEIVED_EVENT,
            data: { message: atLimit.message, displayText: atLimit.displayText },
          },
        ]);
        expect(parseUserMessageRequest(wireUserMessage(overLimit))).toBeUndefined();
        expect(await sendUserMessage(overLimit)).toBeUndefined();
        expect(await rawExchange(socketPath, [wireUserMessage(overLimit)])).toBe("");

        const cli = runCli(["--note", "--display", overLimit.displayText, overLimit.message]);
        expect(cli.status).toBe(1);
        expect(cli.stdout).toBe("");
        expect(cli.stderr.trim()).toBe(error);
      } finally {
        await shutdown();
      }
    },
  );
});

describe("ipc configuration", () => {
  it("uses the documented defaults", () => {
    const config = IpcConfigSchema.parse({});

    expect({
      ...config,
      inspectionCommand: config.inspectionCommand.map((argument) => argument.template),
    }).toEqual(DEFAULT_IPC_CONFIG);
  });

  it("accepts a spaced placeholder", () => {
    const config = IpcConfigSchema.parse({ inspectionCommand: ["pi-jq", "{{ childSessionId }}"] });

    expect(config.inspectionCommand.map((argument) => argument({ childSessionId: "s1" }))).toEqual([
      "pi-jq",
      "s1",
    ]);
  });

  testCases.each([
    [[], "no placeholder"],
    [["pi-jq", "{{childSessionId}}", "{{childSessionId}}"], "two placeholders"],
    [
      ["pi-jq", "{{childSessionId}}", "{{ childSessionId }}"],
      "two differently spaced placeholders",
    ],
    [["pi-jq", "{{sessionId}}"], "an unknown placeholder"],
    [["pi-jq", "{{childSessionId}}", "{{other}}"], "an extra unknown placeholder"],
    [["pi-jq", "{{childSessionId"], "a malformed placeholder"],
    [["pi-jq", "{{childSessionId}}", ""], "an empty argument"],
    [["pi-jq", "{{childSessionId}}"], "a timeout above the bound", 60_001],
  ])("rejects %s", (inspectionCommand, _name, inspectionTimeoutMs?: number) => {
    expect(IpcConfigSchema.safeParse({ inspectionCommand, inspectionTimeoutMs }).success).toBe(
      false,
    );
  });
});

describe("Unix socket protocol", () => {
  it("uses connection end as framing and returns a validated ACK", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const received: DelegateSettledEnvelope[] = [];
    const value = envelope();
    const payload = JSON.stringify(value);
    const receiver = await startReceiver(socketPath, (message) => received.push(message));

    const ack = await rawExchange(socketPath, [payload.slice(0, 10), payload.slice(10)]);

    expect(ack).toBe("ACK");
    expect(received).toEqual([value]);
    await receiver.close();
  });

  it("does not ACK malformed input", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const received: DelegateSettledEnvelope[] = [];
    const receiver = await startReceiver(socketPath, (message) => received.push(message));

    expect(await rawExchange(socketPath, ["{}"])).toBe("");
    expect(received).toEqual([]);
    await receiver.close();
  });

  it("refuses to steal a live socket", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const receiver = await startReceiver(socketPath, () => undefined);

    await expect(startReceiver(socketPath, () => undefined)).rejects.toThrow("already active");

    await receiver.close();
  });

  it("removes a socket left by a hard crash", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const script =
      "const net=require('node:net');net.createServer().listen(process.argv[1],()=>console.log('ready'))";
    const child = spawn(process.execPath, ["-e", script, socketPath], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    await once(child.stdout!, "data");
    child.kill("SIGKILL");
    await once(child, "exit");
    await expect(access(socketPath)).resolves.toBeUndefined();

    const receiver = await startReceiver(socketPath, () => undefined);

    await receiver.close();
  });

  it("closes a client that does not finish its frame", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const receiver = await startReceiver(socketPath, () => undefined, 20);
    const stalled = createConnection(socketPath);
    await once(stalled, "connect");

    await once(stalled, "close");

    await receiver.close();
  });

  it("retries a startup race and bounds connection failure", async () => {
    const directory = await createTempDir();
    const socketPath = join(directory, "s");
    const value = envelope();
    let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;
    const start = setTimeout(() => {
      void startReceiver(socketPath, () => undefined).then((started) => {
        receiver = started;
      });
    }, 20);

    await expect(
      sendEnvelope(socketPath, value, {
        ackTimeoutMs: 30,
        retryDelaysMs: [0, 40, 80],
      }),
    ).resolves.toBe(true);
    clearTimeout(start);
    await receiver?.close();

    await expect(
      sendEnvelope(join(directory, "missing"), value, {
        ackTimeoutMs: 10,
        retryDelaysMs: [0, 1],
      }),
    ).resolves.toBe(false);
  });
});

describe("socket paths and event keys", () => {
  it("derives the same short path from a session ID", () => {
    const sessionId = randomUUID();
    expect(socketPathForSession(sessionId)).toBe(socketPathForSession(sessionId));
    expect(Buffer.byteLength(socketPathForSession(sessionId))).toBeLessThanOrEqual(100);
  });

  it("rejects invalid IDs and long runtime paths", () => {
    expect(() => socketPathForSession("bad id")).toThrow("Invalid Pi session ID");
    expect(() => socketPathForSession(randomUUID(), `/${"x".repeat(100)}`)).toThrow(
      "exceeds 100 bytes",
    );
  });

  it("derives one event key per child leaf", () => {
    const value = envelope();
    expect(eventKey(value)).toBe(eventKey(value));
    expect(eventKey({ ...value, leafId: randomUUID() })).not.toBe(eventKey(value));
  });
});

describe("inbound user messages", () => {
  it("returns a wire response and delivers immediately when idle", async () => {
    const harness = await startParentHarness({ idle: true });
    const requestId = randomUUID();

    await expect(
      harness.sendUserMessage({
        requestId,
        message: "Use /review",
        deliverAs: "steer",
      }),
    ).resolves.toEqual({ version: 1, requestId, ok: true, delivery: "immediate" });
    expect(harness.fake.userMessages).toEqual([
      { message: "Use /review", options: { expandPromptTemplates: true } },
    ]);
    await harness.shutdown();
  });

  testCases.each([
    ["steers after the current turn", "steer"],
    ["follows up after the agent run", "followUp"],
  ])("%s while busy", async (_name, deliverAs) => {
    if (deliverAs !== "steer" && deliverAs !== "followUp") throw new Error("Invalid delivery mode");
    const harness = await startParentHarness({ idle: false });
    const requestId = randomUUID();

    await expect(
      harness.sendUserMessage({
        requestId,
        message: "Continue",
        deliverAs,
        expandPromptTemplates: false,
      }),
    ).resolves.toEqual({ version: 1, requestId, ok: true, delivery: deliverAs });
    expect(harness.fake.userMessages).toEqual([
      { message: "Continue", options: { deliverAs, expandPromptTemplates: false } },
    ]);
    await harness.shutdown();
  });

  it("immediately appends idle notes as visible custom messages without expanding commands", async () => {
    const harness = await startParentHarness();
    const request = {
      requestId: randomUUID(),
      message: "/skill:review",
      deliverAs: "note",
    } as const;

    await expect(harness.sendUserMessage(request)).resolves.toEqual({
      version: 1,
      requestId: request.requestId,
      ok: true,
      delivery: "note",
    });
    expect(harness.fake.messages).toEqual([
      {
        message: {
          customType: "pi-ipc.external-note",
          content: "External note:\n/skill:review",
          display: true,
        },
        options: { triggerTurn: false },
      },
    ]);
    expect(harness.fake.userMessages).toEqual([]);
    await harness.shutdown();
  });

  it("renders a supplied label without changing the note's model content", async () => {
    const harness = await startParentHarness();
    await harness.sendUserMessage({
      requestId: randomUUID(),
      message: "See build 414; only the integration job changed.",
      deliverAs: "note",
      displayText: "Build passed",
    });
    const message = {
      role: "custom",
      timestamp: 0,
      customType: "pi-ipc.external-note",
      display: true,
      content: "External note:\nSee build 414; only the integration job changed.",
      details: { displayText: "Build passed" },
    } as const;
    expect(harness.fake.messages).toEqual([
      {
        message: {
          customType: message.customType,
          content: message.content,
          display: true,
          details: message.details,
        },
        options: { triggerTurn: false },
      },
    ]);
    const render = harness.fake.renderers.get(message.customType)!;
    const theme = { fg: (_color: string, text: string) => text } as never;
    expect(
      render(message, renderOptions, theme)
        ?.render(200)
        .map((line) => line.trimEnd()),
    ).toEqual(["Build passed"]);
    expect(render({ ...message, details: undefined }, renderOptions, theme)).toBeUndefined();
    await harness.shutdown();
  });

  it("waits for the full run and flushes accepted notes in order, once", async () => {
    let idle = false;
    const harness = await startParentHarness({ idle: () => idle });
    const { sendUserMessage, fake, ctx } = harness;
    const first = { requestId: randomUUID(), message: "first", deliverAs: "note" } as const;

    const ack = await sendUserMessage(first);
    expect(ack).toMatchObject({ ok: true, delivery: "note" });
    expect(await sendUserMessage(first)).toEqual(ack);
    await sendUserMessage({ ...first, requestId: randomUUID(), message: "second" });
    await emit(fake, "turn_end", ctx);
    await emit(fake, "agent_end", ctx);
    expect(fake.messages).toEqual([]);

    idle = true;
    await emit(fake, "agent_settled", ctx);
    await emit(fake, "agent_settled", ctx);
    expect(fake.messages).toEqual(
      ["first", "second"].map((note) => ({
        message: {
          customType: "pi-ipc.external-note",
          content: `External note:\n${note}`,
          display: true,
        },
        options: { triggerTurn: false },
      })),
    );
    expect(fake.userMessages).toEqual([]);
    await harness.shutdown();
  });

  it("announces each accepted note on arrival, even while busy", async () => {
    const harness = await startParentHarness({ idle: false });
    const note = {
      requestId: randomUUID(),
      message: "Build 414 failed in the integration job.",
      deliverAs: "note",
      displayText: "Build failed\nhttps://github.com/org/repo/actions/runs/414",
    } as const;

    await harness.sendUserMessage(note);
    await harness.sendUserMessage(note);
    await harness.sendUserMessage({ requestId: randomUUID(), message: "plain", deliverAs: "note" });
    await harness.sendUserMessage({ requestId: randomUUID(), message: "go", deliverAs: "steer" });
    expect(harness.fake.messages).toEqual([]);
    expect(harness.fake.events).toEqual([
      {
        channel: NOTE_RECEIVED_EVENT,
        data: { message: note.message, displayText: note.displayText },
      },
      { channel: NOTE_RECEIVED_EVENT, data: { message: "plain", displayText: undefined } },
    ]);
    await harness.shutdown();
  });

  it("does not carry a pending note into the next session", async () => {
    const harness = await startParentHarness({ idle: false });
    await harness.sendUserMessage({ requestId: randomUUID(), message: "old", deliverAs: "note" });
    await harness.shutdown();
    const next = createContext();
    await emit(harness.fake, "session_start", next);
    await emit(harness.fake, "agent_settled", next);
    expect(harness.fake.messages).toEqual([]);
    await emit(harness.fake, "session_shutdown", next);
  });

  it("deduplicates request IDs and ignores malformed frames", async () => {
    const harness = await startParentHarness();
    const requestId = randomUUID();
    const request = {
      requestId,
      message: "Once",
      deliverAs: "steer" as const,
    };

    await harness.sendUserMessage(request);
    await harness.sendUserMessage(request);
    expect(harness.fake.userMessages).toHaveLength(1);
    expect(await rawExchange(harness.socketPath, ["{}"]).then((response) => response)).toBe("");
    await harness.shutdown();
  });

  testCases.each([
    ["--display", "label", "would be a prompt"],
    ["--after-turn", "--display", "label"],
    ["--follow-up", "--display=label", "would be a prompt"],
    ["--note", "--display"],
  ])("rejects invalid CLI display flags (%s)", (...args) => {
    const result = runCli(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage: pi-ipc-send");
  });

  it("rejects stale requests after shutdown without using Pi APIs", async () => {
    const harness = await startParentHarness();
    const requestId = randomUUID();
    await harness.shutdown();

    await expect(
      sendUserMessage(
        harness.sessionId,
        {
          requestId,
          message: "Too late",
          deliverAs: "steer",
        },
        { runtimeDir: harness.runtimeDir },
      ),
    ).resolves.toBeUndefined();
    expect(harness.fake.userMessages).toEqual([]);
  });
});

describe("generic IPC events", () => {
  const topic = "build.status";
  const frame = { version: 1, type: "event", topic, payload: { count: 3 } };

  it("round trips JSON only on the IPC event channel, without model or session writes", async () => {
    const { socketPath, fake, shutdown } = await startParentHarness();
    const payloads = [{ paths: ["README.md", "résumé.md"], success: true }, false, null];
    try {
      for (const payload of payloads) {
        expect(await sendEvent(socketPath, { topic, payload })).toBe(true);
      }
      expect(fake.events).toEqual(
        payloads.map((payload) => ({
          channel: IPC_EVENT,
          data: { topic, payload },
        })),
      );
      expect(fake.messages).toEqual([]);
      expect(fake.userMessages).toEqual([]);
      expect(fake.receipts).toEqual([]);
      expect(fake.exec).not.toHaveBeenCalled();
    } finally {
      await shutdown();
    }
  });

  it("acknowledges without a local listener", async () => {
    const { socketPath, shutdown } = await startParentHarness({
      configureFake: ({ api }) => {
        api.events = createEventBus();
      },
    });
    try {
      await expect(sendEvent(socketPath, { topic, payload: 42 })).resolves.toBe(true);
    } finally {
      await shutdown();
    }
  });

  it("accepts events at the shared frame limit but not one byte over", async () => {
    const { socketPath, fake, shutdown } = await startParentHarness();
    const payload = "x".repeat(
      16384 - Buffer.byteLength(JSON.stringify({ ...frame, payload: "" })),
    );
    try {
      expect(await sendEvent(socketPath, { topic, payload })).toBe(true);
      await expect(sendEvent(socketPath, { topic, payload: `${payload}x` })).resolves.toBe(false);
      expect(
        await rawExchange(socketPath, [JSON.stringify({ ...frame, payload: `${payload}x` })]),
      ).toBe("");
      expect(fake.events).toEqual([{ channel: IPC_EVENT, data: { topic, payload } }]);
    } finally {
      await shutdown();
    }
  });

  it("disconnects malformed event frames without dispatch or ACK", async () => {
    const { socketPath, fake, shutdown } = await startParentHarness();
    const invalidUtf8 = Buffer.from(JSON.stringify({ ...frame, payload: "?" }));
    invalidUtf8[invalidUtf8.indexOf("?")] = 0xff;
    const invalid = [
      "not JSON",
      invalidUtf8,
      JSON.stringify({ ...frame, version: 2 }),
      JSON.stringify({ ...frame, payload: undefined, extra: null }),
      JSON.stringify({ ...frame, extra: true }),
      JSON.stringify({ ...frame, topic: "invalid topic" }),
      JSON.stringify({ ...frame, topic: "x".repeat(129) }),
    ];
    try {
      for (const input of invalid) expect(await rawExchange(socketPath, [input])).toBe("");
      expect(fake.events).toEqual([]);
    } finally {
      await shutdown();
    }
  });

  testCases.each([
    { args: ["--event"], input: "{}", error: "Usage: pi-ipc-send" },
    { args: ["--event", topic, "{}"], input: "{}", error: "Usage: pi-ipc-send" },
    { args: ["--event", topic], input: "{} []", error: "Invalid JSON" },
    { args: ["--event", topic], input: Buffer.from([0x22, 0xff, 0x22]), error: "Invalid UTF-8" },
    { args: ["--event", topic], input: "x".repeat(16385), error: "16384 bytes" },
  ])("rejects invalid event CLI input: $args / $error", ({ args, input, error }) => {
    const cli = new URL("../src/cli.ts", import.meta.url);
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", cli.pathname, randomUUID(), ...args],
      { encoding: "utf8", input, timeout: 5000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
  });
});

describe("pi-jq output", () => {
  it("keeps the last 2000 lines", () => {
    const sessionId = randomUUID();
    const output = Array.from({ length: 2001 }, (_, index) => `line-${index}`).join("\n");

    const truncated = truncatePiJqOutput(output, sessionId, IpcConfigSchema.parse({}));

    expect(truncated.startsWith("line-1\n")).toBe(true);
    expect(truncated).toContain("showing last 2000 of 2001 lines");
    expect(truncated).toContain(
      `Full output: "pi-jq" "${sessionId}" "--messages" "3" "--role" "assistant"`,
    );
  });

  it("keeps at most 50KB of output", () => {
    const sessionId = randomUUID();
    const truncated = truncatePiJqOutput(
      "x".repeat(60 * 1024),
      sessionId,
      IpcConfigSchema.parse({}),
    );
    const [output = ""] = truncated.split("\n\n[Output truncated:");

    expect(Buffer.byteLength(output)).toBe(50 * 1024);
    expect(truncated).toContain("50.0KB of 60.0KB");
  });
});

describe("extension lifecycle", () => {
  testCases.each([
    [
      "notify-review",
      [
        "<muted>[</muted><accent>notify-review</accent><muted> finished]</muted>",
        "",
        "task complete",
      ],
    ],
    [
      "task-2",
      ["<muted>[</muted><accent>task-2</accent><muted> finished]</muted>", "", "task complete"],
    ],
  ])("renders a friendly notification for slug=%s", (taskSlug, expectedLines) => {
    expect(renderFriendlyNotification(taskSlug)).toEqual(expectedLines);
  });

  testCases.each([
    [true, { triggerTurn: true }],
    [false, { deliverAs: "steer" }],
  ])("delivers once with idle=%s", async (idle, expectedOptions) => {
    const harness = await startParentHarness({ idle });
    const value = envelope();

    expect(harness.env[PARENT_SESSION_ENV]).toBeUndefined();
    expect(await harness.send(value)).toBe(true);
    expect(await harness.send(value)).toBe(true);
    await expect.poll(() => harness.fake.messages.length).toBe(1);

    expect(harness.fake.receipts).toEqual([{ customType: RECEIPT_TYPE, data: value }]);
    expect(harness.fake.exec).toHaveBeenCalledExactlyOnceWith(
      "pi-jq",
      [value.childSessionId, "--messages", "3", "--role", "assistant"],
      { signal: expect.any(AbortSignal), timeout: 5000 },
    );
    expect(harness.fake.messages[0]?.options).toEqual(expectedOptions);
    expect(harness.fake.messages[0]?.message).toMatchObject({
      customType: MESSAGE_TYPE,
      content: `Delegate ${value.taskSlug} (${value.childSessionId}) finished.\n\ntask complete\n\nContinue supervision.`,
      details: { ...value, output: "task complete" },
      display: true,
    });

    await harness.shutdown();
    expect(harness.env[PARENT_SESSION_ENV]).toBeUndefined();
    await expect(access(harness.socketPath)).rejects.toThrow();
  });

  it("uses a custom inspection command and supervision prompt", async () => {
    const harness = await startParentHarness({
      ipcOptions: {
        inspectionCommand: ["inspect-child", "--session", "{{childSessionId}}"],
        inspectionTimeoutMs: 1234,
        supervisionPrompt: "Review the child result.",
      },
    });
    const value = envelope();
    await harness.send(value);
    await expect.poll(() => harness.fake.messages.length).toBe(1);

    expect(harness.fake.exec).toHaveBeenCalledWith(
      "inspect-child",
      ["--session", value.childSessionId],
      { signal: expect.any(AbortSignal), timeout: 1234 },
    );
    expect(harness.fake.messages[0]?.message).toMatchObject({
      content: expect.stringContaining("Review the child result."),
    });
    await harness.shutdown();
  });

  it("ACKs the receipt before pi-jq finishes", async () => {
    let resolveExec: ((result: ExecResult) => void) | undefined;
    const harness = await startParentHarness({
      configureFake: (fake) =>
        fake.exec.mockImplementation(
          () =>
            new Promise<ExecResult>((resolve) => {
              resolveExec = resolve;
            }),
        ),
    });

    expect(await harness.send(envelope(), { ackTimeoutMs: 30, retryDelaysMs: [0] })).toBe(true);
    expect(harness.fake.messages).toEqual([]);

    if (!resolveExec) throw new Error("pi-jq was not started");
    resolveExec({
      stdout: "child complete",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    await expect.poll(() => harness.fake.messages.length).toBe(1);
    await harness.shutdown();
  });

  it("does not inject a notification after session shutdown", async () => {
    let resolveExec: ((result: ExecResult) => void) | undefined;
    const harness = await startParentHarness({
      configureFake: (fake) =>
        fake.exec.mockImplementation(
          () =>
            new Promise<ExecResult>((resolve) => {
              resolveExec = resolve;
            }),
        ),
    });
    await harness.send(envelope());

    const execOptions = harness.fake.exec.mock.calls[0]?.[2] as
      | { signal?: AbortSignal }
      | undefined;
    expect(execOptions?.signal?.aborted).toBe(false);
    await harness.shutdown();
    expect(execOptions?.signal?.aborted).toBe(true);

    if (!resolveExec) throw new Error("pi-jq was not started");
    resolveExec({
      stdout: "child complete",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    await expect.poll(() => harness.fake.messages).toEqual([]);
  });

  it("replays a pending receipt and deduplicates a retry", async () => {
    const value = envelope();
    const harness = await startParentHarness({
      entries: [{ type: "custom", customType: RECEIPT_TYPE, data: value }],
    });

    expect(harness.fake.messages[0]?.message).toMatchObject({
      details: { ...value, output: "task complete" },
    });

    expect(await harness.send(value)).toBe(true);
    expect(harness.fake.receipts).toEqual([]);
    expect(harness.fake.exec).toHaveBeenCalledTimes(1);
    expect(harness.fake.messages).toHaveLength(1);
    await harness.shutdown();
  });

  it("restores delivered event deduplication across reloads", async () => {
    const value = envelope();
    const harness = await startParentHarness({
      entries: [
        { type: "custom", customType: RECEIPT_TYPE, data: value },
        {
          type: "custom_message",
          customType: MESSAGE_TYPE,
          details: { ...value, output: "task complete" },
        },
      ],
    });

    expect(await harness.send(value)).toBe(true);
    expect(harness.fake.receipts).toEqual([]);
    expect(harness.fake.exec).not.toHaveBeenCalled();
    expect(harness.fake.messages).toEqual([]);
    await harness.shutdown();
  });

  testCases.each([
    ["a parent", {}, undefined],
    ["a child with a valid slug", { [CHILD_ENV]: "1", [TASK_SLUG_ENV]: "child-task" }, undefined],
    ["a child with no slug", { [CHILD_ENV]: "1" }, TASK_SLUG_ENV],
    [
      "a child with an invalid slug",
      { [CHILD_ENV]: "1", [TASK_SLUG_ENV]: "bad slug" },
      TASK_SLUG_ENV,
    ],
  ])("validates %s at extension load", (_name, env, expectedError) => {
    const fake = createPi();

    if (expectedError) {
      expect(() => ipc(fake.api, { env })).toThrow(expectedError);
      return;
    }
    expect(() => ipc(fake.api, { env })).not.toThrow();
  });

  it("captures the inherited parent ID and task slug at load time", async () => {
    const runtimeDir = await createTempDir();
    const parentSessionId = randomUUID();
    const parentSocket = socketPathForSession(parentSessionId, runtimeDir);
    const received: DelegateSettledEnvelope[] = [];
    const parent = await startReceiver(parentSocket, (message) => received.push(message));
    const env: NodeJS.ProcessEnv = {
      [CHILD_ENV]: "1",
      [PARENT_SESSION_ENV]: parentSessionId,
      [TASK_SLUG_ENV]: "child-task",
    };
    const fake = createPi();
    const childSessionId = randomUUID();
    const leafId = randomUUID();
    const ctx = createContext({ sessionId: childSessionId, leafId });

    ipc(fake.api, { env, runtimeDir, ackTimeoutMs: 30, retryDelaysMs: [0] });
    const changedParentSessionId = randomUUID();
    env[PARENT_SESSION_ENV] = changedParentSessionId;
    await emit(fake, "session_start", ctx);
    expect(env[PARENT_SESSION_ENV]).toBe(changedParentSessionId);

    await emit(fake, "agent_settled", ctx);
    await emit(fake, "agent_settled", ctx);
    const nextLeafId = randomUUID();
    await emit(
      fake,
      "agent_settled",
      createContext({ sessionId: childSessionId, leafId: nextLeafId }),
    );

    expect(received).toHaveLength(3);
    expect(received.map((message) => message.childSessionId)).toEqual([
      childSessionId,
      childSessionId,
      childSessionId,
    ]);
    expect(received.map((message) => message.taskSlug)).toEqual([
      "child-task",
      "child-task",
      "child-task",
    ]);
    expect(received.map((message) => message.leafId)).toEqual([leafId, leafId, nextLeafId]);
    expect(eventKey(received[0]!)).toBe(eventKey(received[1]!));
    expect(eventKey(received[2]!)).not.toBe(eventKey(received[0]!));
    await emit(fake, "session_shutdown", ctx);
    expect(env[PARENT_SESSION_ENV]).toBe(changedParentSessionId);
    await parent.close();
  });

  it("preserves the launcher environment across an extension reload", async () => {
    const runtimeDir = await createTempDir();
    const parentSessionId = randomUUID();
    const parentSocket = socketPathForSession(parentSessionId, runtimeDir);
    const received: DelegateSettledEnvelope[] = [];
    const parent = await startReceiver(parentSocket, (message) => received.push(message));
    const env: NodeJS.ProcessEnv = {
      [CHILD_ENV]: "1",
      [PARENT_SESSION_ENV]: parentSessionId,
      [TASK_SLUG_ENV]: "reload-child",
    };
    const first = createPi();
    const firstCtx = createContext();

    ipc(first.api, { env, runtimeDir });
    await emit(first, "session_start", firstCtx);
    await emit(first, "session_shutdown", firstCtx);
    expect(env[PARENT_SESSION_ENV]).toBe(parentSessionId);

    const reloaded = createPi();
    const reloadedCtx = createContext();
    ipc(reloaded.api, {
      env,
      runtimeDir,
      ackTimeoutMs: 30,
      retryDelaysMs: [0],
    });
    await emit(reloaded, "session_start", reloadedCtx);
    await emit(reloaded, "agent_settled", reloadedCtx);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      childSessionId: reloadedCtx.sessionManager.getSessionId(),
      taskSlug: "reload-child",
    });
    await emit(reloaded, "session_shutdown", reloadedCtx);
    await parent.close();
  });

  testCases.each([
    ["a parent ID without the child marker", (id: string) => ({ [PARENT_SESSION_ENV]: id })],
    ["the child marker without a parent ID", () => ({ [CHILD_ENV]: "1" })],
  ])("does not send a callback with %s", async (_name, launcherEnv) => {
    const parent = await startParentHarness();
    const fake = createPi();
    const env = { [TASK_SLUG_ENV]: "child-task", ...launcherEnv(parent.sessionId) };

    ipc(fake.api, { env, runtimeDir: parent.runtimeDir, retryDelaysMs: [0] });
    await emit(fake, "agent_settled", createContext());

    expect(parent.fake.receipts).toEqual([]);
    await parent.shutdown();
  });
});
