import { randomUUID } from "node:crypto";
import {
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createDiagnostics } from "./diagnostics";

const privateDirectory = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path);
  if (!stats.isDirectory() || (stats.mode & 0o777) !== 0o700 || stats.uid !== process.getuid?.()) {
    throw new Error(`Telegram requires an owner-only directory: ${path}`);
  }
  return path;
};

const writeAtomically = (path: string, value: string): void => {
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, value + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
};

const readIfPresent = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const runtimeDirectory = (env: NodeJS.ProcessEnv): string => {
  const runtime = env.XDG_RUNTIME_DIR;
  if (!runtime || !isAbsolute(runtime))
    throw new Error("Telegram requires an absolute XDG_RUNTIME_DIR");
  return join(runtime, "pi-telegram");
};

const stateDirectory = (env: NodeJS.ProcessEnv): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-telegram");

export const createOutboundAudit = (env: NodeJS.ProcessEnv = process.env) => {
  const directory = stateDirectory(env);
  const path = join(directory, "outbound.jsonl");
  const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  return async (entry: object): Promise<void> => {
    privateDirectory(directory);
    const file = await open(path, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.uid !== process.getuid?.() || (stats.mode & 0o777) !== 0o600) {
        throw new Error("Telegram outbound audit requires an owner-only regular file");
      }
      await file.writeFile(JSON.stringify(entry) + "\n");
      await file.datasync();
    } finally {
      await file.close();
    }
  };
};

export const openState = (botId: string, env: NodeJS.ProcessEnv = process.env) => {
  const runtimeDir = privateDirectory(runtimeDirectory(env));
  const stateDir = privateDirectory(stateDirectory(env));
  const cursor = join(stateDir, `${botId}.offset`);
  const sessionFile = join(runtimeDir, "session-id");
  const saved = readIfPresent(cursor);
  if (saved !== undefined && (!/^\d+$/.test(saved) || !Number.isSafeInteger(Number(saved)))) {
    throw new Error(`Invalid Telegram polling cursor: ${cursor}`);
  }
  return {
    offset: saved === undefined ? undefined : Number(saved),
    saveOffset: (offset: number) => writeAtomically(cursor, String(offset)),
    diagnostics: (sessionId: string) => createDiagnostics(stateDir, sessionId),
    publishSessionId: (id: string) => {
      writeAtomically(sessionFile, id);
      return () => {
        if (readIfPresent(sessionFile) === id) rmSync(sessionFile, { force: true });
      };
    },
  };
};
