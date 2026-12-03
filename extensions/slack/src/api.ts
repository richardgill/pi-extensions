// All Slack I/O: read the channel through Slack's MCP server (an mcpc session), and post
// through a Workflow Builder webhook, whose bot messages notify the user.

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { compareTs, parseMessages, type SlackMessage } from "./messages";

type McpcResult = { code: number; stdout: string };
export type Mcpc = (args: string[], input?: string, signal?: AbortSignal) => Promise<McpcResult>;

type ApiOptions = {
  channelId: string;
  session: string;
  profile: string;
  webhookUrl: string;
  mcpc?: Mcpc;
  request?: typeof fetch;
};

const SLACK_MCP_URL = "https://mcp.slack.com/mcp";
// The webhook accepted 12000 chars in testing but silently dropped 15000 (with HTTP 200).
const MAX_MESSAGE_LENGTH = 10_000;

const toolResultSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});
const sessionsSchema = z.object({
  sessions: z.array(z.object({ name: z.string(), status: z.string().optional() })),
});
const readSchema = z.object({ messages: z.string(), pagination_info: z.string().optional() });

const runMcpc: Mcpc = (args, input, signal) =>
  new Promise((resolve, reject) => {
    const child = spawn("mcpc", ["--timeout", "30", ...args], {
      signal,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.end(input ?? "");
  });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const splitText = (text: string): string[] => {
  if (text.length <= MAX_MESSAGE_LENGTH) return [text];
  const limit = MAX_MESSAGE_LENGTH;
  const boundary = [
    text.lastIndexOf("\n\n", limit - 2) + 2,
    text.lastIndexOf("\n", limit - 1) + 1,
    text.lastIndexOf(" ", limit - 1) + 1,
  ].find((offset) => offset >= limit / 2);
  const cut = boundary ?? (/[\uD800-\uDBFF]/u.test(text[limit - 1]) ? limit - 1 : limit);
  return [text.slice(0, cut), ...splitText(text.slice(cut))];
};

export const createApi = ({
  channelId,
  session,
  profile,
  webhookUrl,
  mcpc = runMcpc,
  request = fetch,
}: ApiOptions) => {
  const ensureSession = async (signal?: AbortSignal): Promise<void> => {
    const listed = sessionsSchema.safeParse(parseJson((await mcpc(["--json"], "", signal)).stdout));
    if (!listed.success) throw new Error("Could not list mcpc sessions");
    const status = listed.data.sessions.find(({ name }) => name === session)?.status;
    if (status === "unauthorized") {
      throw new Error(
        `Slack MCP login expired: run mcpc login ${SLACK_MCP_URL} --profile ${profile}`,
      );
    }
    const command =
      status === undefined
        ? ["connect", SLACK_MCP_URL, session, "--profile", profile]
        : ["restart", session];
    const { code } = await mcpc(command, "", signal);
    if (code !== 0) throw new Error(`Could not ${command[0]} mcpc session ${session}`);
  };

  // Arguments go through stdin as JSON: mcpc's key:=value parses Slack timestamps as numbers.
  const callTool = async (name: string, args: object, signal?: AbortSignal): Promise<unknown> => {
    for (const recover of [true, false]) {
      const input = JSON.stringify(args);
      const { code, stdout } = await mcpc(["--json", session, "tools-call", name], input, signal);
      signal?.throwIfAborted();
      const result = toolResultSchema.safeParse(parseJson(stdout));
      const text = result.data?.content.find((block) => block.type === "text")?.text ?? "";
      if (code === 0 && result.success && !result.data.isError) return parseJson(text);
      if (result.data?.isError) throw new Error(`Slack ${name} failed: ${text.slice(0, 200)}`);
      if (!recover) throw new Error(`Slack ${name} failed (mcpc exit ${code})`);
      await ensureSession(signal);
    }
  };

  const readPage = async (args: object, signal?: AbortSignal) => {
    const page = readSchema.parse(
      await callTool("slack_read_channel", { channel_id: channelId, ...args }, signal),
    );
    const next = /cursor: `([^`]+)`/.exec(page.pagination_info ?? "")?.[1];
    return { messages: parseMessages(page.messages), next };
  };

  // Top-level channel messages after `oldest` (exclusive), oldest first.
  const readSince = async (
    oldest: string,
    signal?: AbortSignal,
    cursor?: string,
  ): Promise<SlackMessage[]> => {
    const page = await readPage({ oldest, limit: 100, cursor }, signal);
    const older = page.next ? await readSince(oldest, signal, page.next) : [];
    return [...older, ...page.messages].sort((a, b) => compareTs(a.ts, b.ts));
  };

  const latestTs = async (signal?: AbortSignal): Promise<string | undefined> =>
    (await readPage({ limit: 1 }, signal)).messages.at(-1)?.ts;

  const postChunk = async (text: string, signal?: AbortSignal): Promise<void> => {
    for (const backoff of [1000, 5000, undefined]) {
      const timeout = AbortSignal.timeout(15_000);
      // Never surface fetch errors: they can include the secret webhook URL.
      const status = await request(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
        .then((response) => response.status)
        .catch(() => undefined);
      signal?.throwIfAborted();
      if (status !== undefined && status < 300) return;
      const retryable = status === undefined || status === 429 || status >= 500;
      if (backoff === undefined || !retryable) {
        throw new Error(`Slack webhook post failed${status ? ` (HTTP ${status})` : ""}`);
      }
      await delay(backoff, undefined, { signal });
    }
  };

  // Posts text verbatim as top-level bot messages, split at text boundaries.
  const post = async (text: string, signal?: AbortSignal): Promise<void> => {
    for (const chunk of splitText(text)) await postChunk(chunk, signal);
  };

  return { readSince, latestTs, post };
};

export type SlackApi = ReturnType<typeof createApi>;
