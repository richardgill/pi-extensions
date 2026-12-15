#!/usr/bin/env -S node --import tsx
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  MAX_MESSAGE_BYTES,
  sendEvent,
  sendUserMessage,
  socketPathForSession,
  type UserMessageInput,
} from "./protocol";

type CliInput = { sessionId: string } & Omit<
  UserMessageInput,
  "requestId" | "expandPromptTemplates"
>;

const usage = (): string =>
  [
    "Usage: pi-ipc-send <sessionId> [--after-turn|--follow-up|--note [--display <label>]] <message>",
    "       pi-ipc-send <sessionId> --event <topic>  (reads one JSON value from stdin)",
    "Reads the message from stdin when it is omitted.",
    "",
    "  --after-turn       start a turn when idle, otherwise steer after the current turn (default)",
    "  --follow-up        queue until the current run finishes",
    "  --note             add context to the transcript; never starts or steers a turn",
    "  --display <label>  with --note: label shown in Pi and forwarded by the Slack/Telegram bridges",
    "",
  ].join("\n");

const modeByFlag = new Map<string, CliInput["deliverAs"]>([
  ["--note", "note"],
  ["--follow-up", "followUp"],
  ["--after-turn", "steer"],
]);

const isDisplayFlag = (arg: string): boolean => arg === "--display" || arg.startsWith("--display=");

const parseInput = (args: string[]): CliInput | undefined => {
  const [sessionId, ...rest] = args;
  if (!sessionId) return undefined;
  const mode = modeByFlag.get(rest[0]);
  const argsAfterMode = mode ? rest.slice(1) : rest;
  const hasLabel = mode === "note" && argsAfterMode[0] === "--display";
  const displayText = hasLabel ? argsAfterMode[1] : undefined;
  if (hasLabel && (!displayText?.trim() || displayText.startsWith("--"))) return undefined;

  const messageArgs = hasLabel ? argsAfterMode.slice(2) : argsAfterMode;
  if (messageArgs.some(isDisplayFlag)) return undefined;
  return {
    sessionId,
    deliverAs: mode ?? "steer",
    displayText,
    message: messageArgs.join(" ").trim(),
  };
};

const readMessage = async (message: string): Promise<string> =>
  message || (process.stdin.isTTY ? "" : (await readFile("/dev/stdin", "utf8")).trim());

const readEventPayload = async (): Promise<unknown> => {
  if (process.stdin.isTTY) throw new Error("--event requires a JSON value on stdin");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_MESSAGE_BYTES) throw new Error(`Event input exceeds ${MAX_MESSAGE_BYTES} bytes`);
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  if (!isUtf8(input)) throw new Error("Invalid UTF-8 on stdin for --event");
  try {
    return JSON.parse(input.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON on stdin for --event");
  }
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const [targetSessionId, mode, topic] = args;
  if (mode === "--event") {
    if (args.length !== 3 || !targetSessionId || !topic) throw new Error(usage());
    const socketPath = socketPathForSession(targetSessionId);
    const payload = await readEventPayload();
    if (!(await sendEvent(socketPath, { topic, payload }))) {
      throw new Error("Pi IPC event was invalid or not acknowledged");
    }
    return;
  }

  const input = parseInput(args);
  if (!input) throw new Error(usage());
  const message = await readMessage(input.message);
  if (!message) throw new Error(usage());
  const { sessionId, ...request } = input;
  const response = await sendUserMessage(
    sessionId,
    { ...request, requestId: randomUUID(), message },
    { throwOnSizeLimit: true },
  );
  if (!response?.ok) throw new Error(JSON.stringify(response ?? { error: "unavailable" }));
  process.stdout.write(`${JSON.stringify(response)}\n`);
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
