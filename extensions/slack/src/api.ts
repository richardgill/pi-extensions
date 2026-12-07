// All Slack I/O: read the channel through Slack's MCP server, and post
// through a Workflow Builder webhook, whose bot messages notify the user.

import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createAuthProvider, SLACK_MCP_URL } from "./auth";
import { compareTs, parseMessages, type SlackMessage } from "./messages";

export type McpClient = Pick<Client, "callTool" | "close">;

type ApiOptions = {
  channelId: string;
  webhookUrl: string;
  connect?: () => Promise<McpClient>;
  request?: typeof fetch;
};

// The webhook accepted 12000 chars in testing but silently dropped 15000 (with HTTP 200).
const MAX_MESSAGE_LENGTH = 10_000;

const toolResultSchema = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  isError: z.boolean().optional(),
});
const readSchema = z.object({ messages: z.string(), pagination_info: z.string().optional() });

const connectSlackMcp = async (): Promise<McpClient> => {
  const client = new Client({ name: "pi-slack", version: "0.0.1" });
  const authProvider = createAuthProvider();
  await client.connect(new StreamableHTTPClientTransport(new URL(SLACK_MCP_URL), { authProvider }));
  return client;
};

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
  webhookUrl,
  connect = connectSlackMcp,
  request = fetch,
}: ApiOptions) => {
  let client: Promise<McpClient> | undefined;
  const session = (): Promise<McpClient> => {
    if (!client) client = connect();
    return client;
  };
  // Drops the connection so the next call reconnects and re-authorizes if needed.
  const reset = (): void => {
    const stale = client;
    client = undefined;
    void stale?.then((connected) => connected.close()).catch(() => undefined);
  };

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const call = async () =>
      (await session()).callTool({ name, arguments: args }, undefined, { signal });
    // A dropped or expired MCP session gets one retry on a fresh connection.
    const raw = await call()
      .catch(() => {
        reset();
        signal?.throwIfAborted();
        return call();
      })
      .catch((error: unknown) => {
        reset();
        throw error;
      });
    const result = toolResultSchema.parse(raw);
    const text = result.content.find((block) => block.type === "text")?.text ?? "";
    if (result.isError) throw new Error(`Slack ${name} failed: ${text.slice(0, 200)}`);
    return parseJson(text);
  };

  const readPage = async (args: Record<string, unknown>, signal?: AbortSignal) => {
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
