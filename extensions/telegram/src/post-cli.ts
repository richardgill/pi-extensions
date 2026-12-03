#!/usr/bin/env -S node --import tsx
import { readFile } from "node:fs/promises";
import { postTelegramText } from "./post";

const main = async (): Promise<void> => {
  const [sessionId, ...args] = process.argv.slice(2);
  if (!sessionId) throw new Error("Usage: post-cli.ts <sessionId> <text>");
  const text =
    args.length || process.stdin.isTTY
      ? args.join(" ")
      : (await readFile("/dev/stdin", "utf8")).trimEnd();
  if (!(await postTelegramText({ sessionId, text }))) {
    throw new Error(
      "Telegram post not confirmed (offline, session changed, invalid text, or send failed)",
    );
  }
  process.stdout.write("ACK\n");
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
