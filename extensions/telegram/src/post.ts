import { lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { runtimeDirectory } from "./state";

const ACK = "ACK";
const MAX_TEXT_CHARS = 4096;
const MAX_FRAME_BYTES = MAX_TEXT_CHARS * 4 + 129;
const POST_TIMEOUT_MS = 12_000;
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const postSocketPath = (runtimeDir: string): string => {
  const path = join(runtimeDir, "post.sock");
  if (Buffer.byteLength(path) > 100) throw new Error("Telegram post socket path is too long");
  return path;
};
const validText = (text: string): boolean => text.length <= MAX_TEXT_CHARS && Boolean(text.trim());

const removeStaleSocket = async (path: string): Promise<void> => {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stats) return;
  if (!stats.isSocket()) throw new Error(`Telegram post path is not a socket: ${path}`);
  // The launcher's per-user lock excludes another live listener.
  await unlink(path);
};

type ListenOptions = {
  runtimeDir: string;
  sessionId: string;
  signal: AbortSignal;
  post: (text: string, signal: AbortSignal) => Promise<unknown>;
};

export const listenForPosts = async ({ runtimeDir, sessionId, signal, post }: ListenOptions) => {
  const path = postSocketPath(runtimeDir);
  await removeStaleSocket(path);

  const clients = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket);
    const disconnected = new AbortController();
    socket.on("close", () => {
      clients.delete(socket);
      disconnected.abort();
    });
    socket.on("error", () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.setEncoding("utf8");

    let frame = "";
    socket.on("data", (chunk: string) => {
      frame += chunk;
      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) socket.destroy();
    });
    socket.on("end", () => {
      const split = frame.indexOf("\n");
      const text = frame.slice(split + 1);
      if (signal.aborted || split < 0 || frame.slice(0, split) !== sessionId || !validText(text)) {
        socket.end();
        return;
      }

      socket.setTimeout(0);
      const deadline = AbortSignal.any([
        signal,
        disconnected.signal,
        AbortSignal.timeout(POST_TIMEOUT_MS),
      ]);
      void post(text, deadline).then(
        () => socket.end(deadline.aborted ? "" : ACK),
        () => socket.end(),
      );
    });
  });
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return async () => {
    for (const socket of clients) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
};

// Re-read session-id before calling, and use that same ID for any accompanying IPC note.
export const postTelegramText = async ({
  sessionId,
  text,
  env = process.env,
}: {
  sessionId: string;
  text: string;
  env?: NodeJS.ProcessEnv;
}): Promise<boolean> => {
  if (!SESSION_ID.test(sessionId) || !validText(text)) return false;
  const path = postSocketPath(runtimeDirectory(env));
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(path);
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(POST_TIMEOUT_MS + 1000, () => finish(false));
    socket.setEncoding("utf8");

    let response = "";
    socket.on("data", (chunk: string) => {
      response += chunk;
      if (response.length > ACK.length) finish(false);
    });
    socket.on("connect", () => socket.end(`${sessionId}\n${text}`));
    socket.on("end", () => finish(response === ACK));
    socket.on("error", () => finish(false));
    socket.on("close", () => resolve(false));
  });
};
