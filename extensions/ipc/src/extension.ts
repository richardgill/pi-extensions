import type {
  ExtensionAPI,
  ExtensionContext,
  MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import { IpcConfigSchema, type IpcConfig, type IpcConfigInput } from "./config";
import {
  inspectDelegate,
  MESSAGE_TYPE,
  notificationMessage,
  notificationRenderer,
  type DelegateNotificationDetails,
} from "./notification";
import {
  CHILD_ENV,
  DEFAULT_RUNTIME_DIR,
  ensureRuntimeDir,
  eventKey,
  PARENT_SESSION_ENV,
  parseEnvelope,
  sendEnvelope,
  sendUserMessage,
  socketPathForSession,
  startReceiver,
  TASK_SLUG_ENV,
  TASK_SLUG_PATTERN,
  type DelegateSettledEnvelope,
  type UserMessageRequest,
  type UserMessageResponse,
} from "./protocol";

export { CHILD_ENV, eventKey, PARENT_SESSION_ENV, TASK_SLUG_ENV } from "./protocol";
export { MESSAGE_TYPE, truncatePiJqOutput } from "./notification";
export {
  parseEnvelope,
  sendEnvelope,
  sendUserMessage,
  socketPathForSession,
  startReceiver,
  parseUserMessageRequest,
  type DelegateSettledEnvelope,
  type UserMessageInput,
  type UserMessageRequest,
  type UserMessageResponse,
} from "./protocol";

export const RECEIPT_TYPE = "pi-ipc.delegate-settled-receipt";

type IpcRuntimeOptions = {
  env?: NodeJS.ProcessEnv;
  runtimeDir?: string;
  ackTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
};

export type IpcOptions = IpcConfigInput & IpcRuntimeOptions;

// Saved notifications include inspection output, so match by ID instead of using the socket parser.
const notificationKey = (details: unknown) => {
  if (typeof details !== "object" || details === null) return undefined;
  const { childSessionId, leafId } = details as Record<string, unknown>;
  if (typeof childSessionId !== "string" || typeof leafId !== "string") return undefined;
  return eventKey({ childSessionId, leafId });
};

const restoreReceipts = (ctx: ExtensionContext) => {
  const receipts = new Map<string, DelegateSettledEnvelope>();
  const delivered = new Set<string>();
  ctx.sessionManager.getEntries().forEach((entry) => {
    if (entry.type === "custom" && entry.customType === RECEIPT_TYPE) {
      const envelope = parseEnvelope(JSON.stringify(entry.data));
      if (envelope) receipts.set(eventKey(envelope), envelope);
    }
    if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE) {
      const key = notificationKey(entry.details);
      if (key) delivered.add(key);
    }
  });
  return {
    eventKeys: new Set(receipts.keys()),
    pending: [...receipts.values()].filter((envelope) => !delivered.has(eventKey(envelope))),
  };
};

const requiredTaskSlug = (taskSlug: string | undefined): string => {
  if (!taskSlug || !TASK_SLUG_PATTERN.test(taskSlug)) {
    throw new Error(`Child Pi requires a valid ${TASK_SLUG_ENV}`);
  }
  return taskSlug;
};

const rememberResponse = (
  responses: Map<string, UserMessageResponse>,
  response: UserMessageResponse,
): UserMessageResponse => {
  responses.set(response.requestId, response);
  if (responses.size > 128) responses.delete(responses.keys().next().value!);
  return response;
};

const NOTE_TYPE = "pi-ipc.external-note";
// Emitted on pi.events once per accepted note, on arrival, before it waits for an idle session.
export const NOTE_RECEIVED_EVENT = "pi-ipc:note";
export const IPC_EVENT = "pi-ipc:event";
type NoteDetails = { displayText: string };
type Note = Pick<UserMessageRequest, "message" | "displayText">;

const noteRenderer: MessageRenderer<NoteDetails> = (message, { outputPad }, theme) => {
  const label = message.details?.displayText;
  if (label) return new Text(theme.fg("accent", label), outputPad, 0);
};

const flushNotes = (pi: ExtensionAPI, notes: Note[]): void => {
  for (const { message, displayText } of notes.splice(0)) {
    pi.sendMessage(
      {
        customType: NOTE_TYPE,
        content: `External note:\n${message}`,
        display: true,
        ...(displayText === undefined ? {} : { details: { displayText } }),
      },
      { triggerTurn: false },
    );
  }
};

const deliverUserMessage = (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  request: UserMessageRequest,
  notes: Note[],
): "immediate" | UserMessageRequest["deliverAs"] => {
  const { deliverAs, expandPromptTemplates, message } = request;
  const idle = ctx.isIdle();
  if (deliverAs === "note") {
    const note: Note = { message, displayText: request.displayText };
    notes.push(note);
    pi.events.emit(NOTE_RECEIVED_EVENT, note);
    if (idle) flushNotes(pi, notes);
    return "note";
  }

  if (idle) flushNotes(pi, notes);
  const options = idle ? { expandPromptTemplates } : { deliverAs, expandPromptTemplates };
  pi.sendUserMessage(message, options);
  return idle ? "immediate" : deliverAs;
};

const injectNotification = async (
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  envelope: DelegateSettledEnvelope,
  signal: AbortSignal,
  config: IpcConfig,
): Promise<void> => {
  if (signal.aborted) return;
  const details = await inspectDelegate(pi, envelope, signal, config);
  if (signal.aborted) return;
  pi.sendMessage(
    notificationMessage(envelope, details, config),
    ctx.isIdle() ? { triggerTurn: true } : { deliverAs: "steer" },
  );
};

export const ipc = (pi: ExtensionAPI, options: IpcOptions = {}): void => {
  const { inspectionCommand, inspectionTimeoutMs, supervisionPrompt } = options;
  const config = IpcConfigSchema.parse({
    inspectionCommand,
    inspectionTimeoutMs,
    supervisionPrompt,
  });
  ipcWithConfig(pi, config, options);
};

// Parsed config holds template functions, so it cannot be parsed again as input.
export const ipcWithConfig = (
  pi: ExtensionAPI,
  config: IpcConfig,
  options: IpcRuntimeOptions = {},
): void => {
  pi.registerMessageRenderer<DelegateNotificationDetails>(MESSAGE_TYPE, notificationRenderer);
  pi.registerMessageRenderer(NOTE_TYPE, noteRenderer);

  const env = options.env ?? process.env;
  const isChild = env[CHILD_ENV] === "1";
  const parentSessionId = isChild ? env[PARENT_SESSION_ENV] : undefined;
  const childTaskSlug = isChild ? requiredTaskSlug(env[TASK_SLUG_ENV]) : undefined;
  const runtimeDir = options.runtimeDir ?? DEFAULT_RUNTIME_DIR;
  const parentSocket = parentSessionId
    ? socketPathForSession(parentSessionId, runtimeDir)
    : undefined;
  let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;
  let activeSessionId: string | undefined;
  let sessionController: AbortController | undefined;
  let eventKeys = new Set<string>();
  let notes: Note[] = [];

  pi.on("session_start", async (_event, ctx) => {
    const previousReceiver = receiver;
    receiver = undefined;
    sessionController?.abort();
    const controller = new AbortController();
    sessionController = controller;
    const userMessageResponses = new Map<string, UserMessageResponse>();
    notes = [];
    await previousReceiver?.close();
    const ownSessionId = ctx.sessionManager.getSessionId();
    activeSessionId = ownSessionId;
    const restored = restoreReceipts(ctx);
    eventKeys = restored.eventKeys;
    await ensureRuntimeDir(runtimeDir);
    const startedReceiver = await startReceiver(
      socketPathForSession(ownSessionId, runtimeDir),
      (envelope) => {
        if (controller.signal.aborted || sessionController !== controller) return;
        const key = eventKey(envelope);
        if (eventKeys.has(key)) return;
        pi.appendEntry(RECEIPT_TYPE, envelope);
        eventKeys.add(key);
        void injectNotification(pi, ctx, envelope, controller.signal, config).catch(
          () => undefined,
        );
      },
      {
        onEvent: (event) => {
          if (controller.signal.aborted || sessionController !== controller) {
            throw new Error("Pi IPC session is not active");
          }
          pi.events.emit(IPC_EVENT, event);
        },
        onUserMessage: (request: UserMessageRequest): UserMessageResponse => {
          const previous = userMessageResponses.get(request.requestId);
          if (previous) return previous;
          if (controller.signal.aborted || sessionController !== controller) {
            return rememberResponse(userMessageResponses, {
              version: 1,
              requestId: request.requestId,
              ok: false,
              error: "shutting_down",
            });
          }
          try {
            const delivery = deliverUserMessage(pi, ctx, request, notes);
            return rememberResponse(userMessageResponses, {
              version: 1,
              requestId: request.requestId,
              ok: true,
              delivery,
            });
          } catch {
            return rememberResponse(userMessageResponses, {
              version: 1,
              requestId: request.requestId,
              ok: false,
              error: "unavailable",
            });
          }
        },
      },
    );
    if (controller.signal.aborted || sessionController !== controller) {
      await startedReceiver.close();
      return;
    }
    receiver = startedReceiver;
    await Promise.all(
      restored.pending.map((envelope) =>
        injectNotification(pi, ctx, envelope, controller.signal, config),
      ),
    );
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const childSessionId = ctx.sessionManager.getSessionId();
    const leafId = ctx.sessionManager.getLeafId();
    // agent_end can precede a retry or continuation; only flush once Pi is idle.
    if (childSessionId === activeSessionId && ctx.isIdle()) flushNotes(pi, notes);
    if (!parentSocket || !leafId || !childTaskSlug) return;

    await sendEnvelope(
      parentSocket,
      {
        childSessionId,
        taskSlug: childTaskSlug,
        leafId,
        cwd: ctx.cwd,
        timestamp: Date.now(),
      },
      {
        ackTimeoutMs: options.ackTimeoutMs,
        retryDelaysMs: options.retryDelaysMs,
      },
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.sessionManager.getSessionId() !== activeSessionId) return;
    const ownedReceiver = receiver;
    receiver = undefined;
    activeSessionId = undefined;
    notes = [];
    sessionController?.abort();
    sessionController = undefined;
    await ownedReceiver?.close();
  });
};
