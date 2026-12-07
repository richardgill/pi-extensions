import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const privateDirectory = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stats = lstatSync(path);
  if (!stats.isDirectory() || (stats.mode & 0o777) !== 0o700 || stats.uid !== process.getuid?.()) {
    throw new Error(`Slack requires an owner-only directory: ${path}`);
  }
  return path;
};

export const writeAtomically = (path: string, value: string): void => {
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, value + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
};

export const readIfPresent = (path: string): string | undefined => {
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
    throw new Error("Slack requires an absolute XDG_RUNTIME_DIR");
  return join(runtime, "pi-slack");
};

export const stateDirectory = (env: NodeJS.ProcessEnv): string => {
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return privateDirectory(join(stateHome, "pi-slack"));
};

export const openState = (channelId: string, env: NodeJS.ProcessEnv = process.env) => {
  const runtimeDir = privateDirectory(runtimeDirectory(env));
  const cursorFile = join(stateDirectory(env), `${channelId}.cursor`);
  const sessionFile = join(runtimeDir, "session-id");
  const saved = readIfPresent(cursorFile);
  if (saved !== undefined && !/^\d+\.\d+$/.test(saved)) {
    throw new Error(`Invalid Slack polling cursor: ${cursorFile}`);
  }
  return {
    cursor: saved,
    saveCursor: (ts: string) => writeAtomically(cursorFile, ts),
    publishSessionId: (id: string) => {
      writeAtomically(sessionFile, id);
      return () => {
        if (readIfPresent(sessionFile) === id) rmSync(sessionFile, { force: true });
      };
    },
  };
};

export type SlackState = ReturnType<typeof openState>;
