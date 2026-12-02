import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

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

export const runtimeDirectory = (env: NodeJS.ProcessEnv): string => {
  const runtime = env.XDG_RUNTIME_DIR;
  if (!runtime || !isAbsolute(runtime))
    throw new Error("Telegram requires an absolute XDG_RUNTIME_DIR");
  return join(runtime, "pi-telegram");
};

export const openState = (botId: string, env: NodeJS.ProcessEnv = process.env) => {
  const runtimeDir = privateDirectory(runtimeDirectory(env));
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const cursor = join(privateDirectory(join(stateHome, "pi-telegram")), `${botId}.offset`);
  const sessionFile = join(runtimeDir, "session-id");
  const saved = readIfPresent(cursor);
  if (saved !== undefined && (!/^\d+$/.test(saved) || !Number.isSafeInteger(Number(saved)))) {
    throw new Error(`Invalid Telegram polling cursor: ${cursor}`);
  }
  return {
    runtimeDir,
    offset: saved === undefined ? undefined : Number(saved),
    saveOffset: (offset: number) => writeAtomically(cursor, String(offset)),
    publishSessionId: (id: string) => {
      writeAtomically(sessionFile, id);
      return () => {
        if (readIfPresent(sessionFile) === id) rmSync(sessionFile, { force: true });
      };
    },
  };
};
