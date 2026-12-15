import { isUtf8 } from "node:buffer";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

export const CHILD_ENV = "PI_CHILD";
export const PARENT_SESSION_ENV = "PI_PARENT_SESSION_ID";
export const TASK_SLUG_ENV = "PI_TASK_SLUG";

export const MAX_MESSAGE_BYTES = 16384;
const MAX_USER_MESSAGE_BYTES = 8192;
const MAX_NOTE_DISPLAY_BYTES = 4096;
const ACK = "ACK";
const MAX_RESPONSE_BYTES = 512;
const SOCKET_PATH_LIMIT = 100;
const ACK_TIMEOUT_MS = 400;
const INBOUND_TIMEOUT_MS = 1000;
const MAX_CONNECTIONS = 32;
const RETRY_DELAYS_MS = [0, 80, 160] as const;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TOPIC_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const TASK_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,11}[a-z0-9])?$/;
export const DEFAULT_RUNTIME_DIR = `/tmp/pi-ipc-${process.getuid?.() ?? "u"}`;

export type DelegateSettledEnvelope = {
  childSessionId: string;
  taskSlug: string;
  leafId: string;
  cwd: string;
  timestamp: number;
};

type IpcEvent = { topic: string; payload: unknown };

const DELIVERY_MODES = ["steer", "followUp", "note"] as const;
type DeliveryMode = (typeof DELIVERY_MODES)[number];

const isDeliveryMode = (value: unknown): value is DeliveryMode =>
  DELIVERY_MODES.some((mode) => mode === value);

export type UserMessageRequest = {
  version: 1;
  requestId: string;
  type: "user_message";
  message: string;
  deliverAs: DeliveryMode;
  expandPromptTemplates: boolean;
  displayText?: string;
};

export type UserMessageResponse =
  | {
      version: 1;
      requestId: string;
      ok: true;
      delivery: "immediate" | DeliveryMode;
    }
  | {
      version: 1;
      requestId: string;
      ok: false;
      error: "shutting_down" | "unavailable";
    };

export type UserMessageInput = Omit<
  UserMessageRequest,
  "version" | "type" | "expandPromptTemplates"
> & {
  expandPromptTemplates?: boolean;
};

type Receiver = { close: () => Promise<void> };
type ReceiverOptions = {
  onUserMessage?: (request: UserMessageRequest) => UserMessageResponse;
  onEvent?: (event: IpcEvent) => void;
};
type AckOptions = { ackTimeoutMs?: number; retryDelaysMs?: readonly number[] };
type SenderOptions = {
  runtimeDir?: string;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  throwOnSizeLimit?: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string =>
  typeof value === "string" && ID_PATTERN.test(value);

export const socketPathForSession = (
  sessionId: string,
  runtimeDir = DEFAULT_RUNTIME_DIR,
): string => {
  if (!isId(sessionId)) throw new Error("Invalid Pi session ID for IPC socket");
  const socketPath = join(runtimeDir, `${sessionId}.sock`);
  if (Buffer.byteLength(socketPath) > SOCKET_PATH_LIMIT) {
    throw new Error(`Pi IPC socket path exceeds ${SOCKET_PATH_LIMIT} bytes`);
  }
  return socketPath;
};

export const parseEnvelope = (input: string): DelegateSettledEnvelope | undefined => {
  if (Buffer.byteLength(input) > MAX_MESSAGE_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(input);
    if (!isRecord(value)) return undefined;
    if (Object.keys(value).length !== 5 || !isId(value.childSessionId) || !isId(value.leafId)) {
      return undefined;
    }
    if (typeof value.taskSlug !== "string" || !TASK_SLUG_PATTERN.test(value.taskSlug))
      return undefined;
    if (typeof value.cwd !== "string" || value.cwd.length < 1 || value.cwd.length > 2048)
      return undefined;
    if (!Number.isSafeInteger(value.timestamp) || (value.timestamp as number) < 0) return undefined;
    return value as DelegateSettledEnvelope;
  } catch {
    return undefined;
  }
};

const parseEvent = (input: string): IpcEvent | undefined => {
  if (Buffer.byteLength(input) > MAX_MESSAGE_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(input);
    if (!isRecord(value) || Object.keys(value).length !== 4 || !Object.hasOwn(value, "payload")) {
      return undefined;
    }
    const { version, type, topic, payload } = value;
    if (
      version !== 1 ||
      type !== "event" ||
      typeof topic !== "string" ||
      !TOPIC_PATTERN.test(topic)
    ) {
      return undefined;
    }
    return { topic, payload };
  } catch {
    return undefined;
  }
};

const sizeError = (value: string, limit: number, label: string): string | undefined => {
  const bytes = Buffer.byteLength(value);
  if (bytes > limit) return `${label} is ${bytes} bytes (limit: ${limit} bytes)`;
};

const validateUserMessageRequest = (value: unknown): UserMessageRequest | string | undefined => {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  const allowedKeys = new Set([
    "version",
    "requestId",
    "type",
    "message",
    "deliverAs",
    "expandPromptTemplates",
    "displayText",
  ]);
  if (keys.length < 5 || keys.some((key) => !allowedKeys.has(key))) return undefined;
  if (value.version !== 1 || value.type !== "user_message" || !isId(value.requestId))
    return undefined;
  const { message, deliverAs, displayText, expandPromptTemplates } = value;
  if (typeof message !== "string" || !message.trim() || !isDeliveryMode(deliverAs))
    return undefined;
  const messageLabel = deliverAs === "note" ? "Note message" : "Message";
  const messageSizeError = sizeError(message, MAX_USER_MESSAGE_BYTES, messageLabel);
  if (messageSizeError) return messageSizeError;
  if (displayText !== undefined) {
    if (deliverAs !== "note" || typeof displayText !== "string" || !displayText.trim())
      return undefined;
    const displaySizeError = sizeError(displayText, MAX_NOTE_DISPLAY_BYTES, "Display text");
    if (displaySizeError) return displaySizeError;
    if (/\p{Cc}/u.test(displayText.replaceAll(/[\t\n]/g, ""))) return undefined;
  }
  if (expandPromptTemplates !== undefined && typeof expandPromptTemplates !== "boolean")
    return undefined;
  return { ...value, expandPromptTemplates: expandPromptTemplates ?? true } as UserMessageRequest;
};

export const parseUserMessageRequest = (input: string): UserMessageRequest | undefined => {
  if (Buffer.byteLength(input) > MAX_MESSAGE_BYTES) return undefined;
  try {
    const request = validateUserMessageRequest(JSON.parse(input));
    return typeof request === "string" ? undefined : request;
  } catch {
    return undefined;
  }
};

const parseResponse = (input: string, requestId: string): UserMessageResponse | undefined => {
  try {
    const value: unknown = JSON.parse(input);
    if (!isRecord(value) || value.version !== 1 || value.requestId !== requestId) return undefined;
    const keys = Object.keys(value);
    const successKeys = ["version", "requestId", "ok", "delivery"];
    if (
      value.ok === true &&
      keys.length === successKeys.length &&
      keys.every((key) => successKeys.includes(key)) &&
      (value.delivery === "immediate" || isDeliveryMode(value.delivery))
    ) {
      return value as UserMessageResponse;
    }
    const errorKeys = ["version", "requestId", "ok", "error"];
    if (
      value.ok === false &&
      keys.length === errorKeys.length &&
      keys.every((key) => errorKeys.includes(key)) &&
      (value.error === "shutting_down" || value.error === "unavailable")
    ) {
      return value as UserMessageResponse;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const eventKey = ({
  childSessionId,
  leafId,
}: Pick<DelegateSettledEnvelope, "childSessionId" | "leafId">): string =>
  `${childSessionId}\0${leafId}`;

const responsePayload = (response: UserMessageResponse): string => JSON.stringify(response);

export const startReceiver = async (
  socketPath: string,
  onEnvelope: (envelope: DelegateSettledEnvelope) => void,
  options: ReceiverOptions | number = {},
  timeoutMs = INBOUND_TIMEOUT_MS,
): Promise<Receiver> => {
  const { onEvent, onUserMessage } = typeof options === "number" ? {} : options;
  const resolvedTimeoutMs = typeof options === "number" ? options : timeoutMs;
  await removeStaleSocket(socketPath);
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.setTimeout(resolvedTimeoutMs, () => socket.destroy());
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES) {
        socket.destroy();
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (socket.destroyed) return;
      const bytes = Buffer.concat(chunks);
      const input = bytes.toString("utf8");
      try {
        const envelope = parseEnvelope(input);
        if (envelope) {
          onEnvelope(envelope);
          socket.end(ACK);
          return;
        }
        const event = onEvent && isUtf8(bytes) ? parseEvent(input) : undefined;
        if (event && onEvent) {
          onEvent(event);
          socket.end(ACK);
          return;
        }
        const request = parseUserMessageRequest(input);
        if (request && onUserMessage) {
          socket.end(responsePayload(onUserMessage(request)));
          return;
        }
      } catch {
        // An unsuccessful handler must not acknowledge the request.
      }
      socket.destroy();
    });
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
  server.maxConnections = MAX_CONNECTIONS;
  await listen(server, socketPath);
  let closed = false;
  return {
    close: async () => {
      if (closed) return;
      closed = true;
      sockets.forEach((socket) => socket.destroy());
      await closeServer(server);
      await unlink(socketPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
};

const probeSocket = (socketPath: string): Promise<"active" | "stale"> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const finish = (result: "active" | "stale") => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(100, () => finish("active"));
    socket.on("connect", () => finish("active"));
    socket.on("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stale" : "active"),
    );
  });

const removeStaleSocket = async (socketPath: string): Promise<void> => {
  const stats = await lstat(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stats) return;
  if (!stats.isSocket()) throw new Error(`Pi IPC path is not a socket: ${socketPath}`);
  if ((await probeSocket(socketPath)) === "active") {
    throw new Error(`Pi IPC socket is already active: ${socketPath}`);
  }
  await unlink(socketPath);
};

const listen = (server: Server, socketPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });

const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const sendAttempt = (
  socketPath: string,
  payload: string,
  timeoutMs: number,
): Promise<string | undefined> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    let response = "";
    let finished = false;
    const finish = (result: string | undefined) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish(undefined));
    socket.on("connect", () => socket.end(payload));
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (Buffer.byteLength(response) > MAX_RESPONSE_BYTES) finish(undefined);
    });
    socket.on("end", () => finish(response));
    socket.on("error", () => finish(undefined));
  });

const sendWithAck = async (
  socketPath: string,
  payload: string,
  options: AckOptions,
): Promise<boolean> => {
  for (const delay of options.retryDelaysMs ?? RETRY_DELAYS_MS) {
    if (delay > 0) await wait(delay);
    if ((await sendAttempt(socketPath, payload, options.ackTimeoutMs ?? ACK_TIMEOUT_MS)) === ACK)
      return true;
  }
  return false;
};

export const sendEnvelope = async (
  socketPath: string,
  envelope: DelegateSettledEnvelope,
  options: AckOptions = {},
): Promise<boolean> => {
  const payload = JSON.stringify(envelope);
  if (!parseEnvelope(payload)) return false;
  return sendWithAck(socketPath, payload, options);
};

export const sendEvent = async (
  socketPath: string,
  { topic, payload }: IpcEvent,
  options: AckOptions = {},
): Promise<boolean> => {
  const frame = JSON.stringify({ version: 1, type: "event", topic, payload });
  if (!parseEvent(frame)) return false;
  return sendWithAck(socketPath, frame, options);
};

const encodeUserMessage = (input: UserMessageInput) => {
  const value = { version: 1, type: "user_message", ...input };
  const request = validateUserMessageRequest(value);
  if (typeof request === "string" || !request) return request;

  const payload = JSON.stringify(value);
  return (
    sizeError(payload, MAX_MESSAGE_BYTES, "Encoded JSON request") ?? {
      payload,
      requestId: request.requestId,
    }
  );
};

export const sendUserMessage = async (
  sessionId: string,
  request: UserMessageInput,
  options: SenderOptions = {},
): Promise<UserMessageResponse | undefined> => {
  const encoded = encodeUserMessage(request);
  if (typeof encoded === "string") {
    if (options.throwOnSizeLimit) throw new Error(encoded);
    return undefined;
  }
  if (!encoded) return undefined;

  const { payload, requestId } = encoded;
  const socketPath = socketPathForSession(sessionId, options.runtimeDir);
  for (const delay of options.retryDelaysMs ?? RETRY_DELAYS_MS) {
    if (delay > 0) await wait(delay);
    const response = await sendAttempt(socketPath, payload, options.timeoutMs ?? ACK_TIMEOUT_MS);
    const parsedResponse = response ? parseResponse(response, requestId) : undefined;
    if (parsedResponse) return parsedResponse;
  }
  return undefined;
};

export const ensureRuntimeDir = async (runtimeDir: string): Promise<void> => {
  await mkdir(runtimeDir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stats = await lstat(runtimeDir);
  const expectedUid = process.getuid?.();
  if (!stats.isDirectory() || (expectedUid !== undefined && stats.uid !== expectedUid)) {
    throw new Error(`Pi IPC runtime directory is not private: ${runtimeDir}`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error(`Pi IPC runtime directory must have mode 0700: ${runtimeDir}`);
  }
};
