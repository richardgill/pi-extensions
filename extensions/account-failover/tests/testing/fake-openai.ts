import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

export type FakeReply = "ok" | "usage-limit" | "rate-limit";
type RecordedRequest = { token: string; body: Record<string, unknown> };
export type Reply = (request: RecordedRequest) => FakeReply;

export type FakeOpenAI = {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

const ERRORS = {
  "usage-limit": {
    message: "You've hit your usage limit.",
    type: "usage_limit_reached",
    code: "subscription_sharing_usage_limit_exceeded",
  },
  "rate-limit": { message: "Rate limit reached", type: "rate_limit_exceeded", code: null },
};

const sse = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

const successEvents = (text: string): string => {
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed" };
  const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  return [
    sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
    sse("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }),
    sse("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }),
    sse("response.output_item.done", {
      output_index: 0,
      item: { ...item, content: [{ type: "output_text", text, annotations: [] }] },
    }),
    sse("response.completed", { response: { id: "resp_1", status: "completed", usage } }),
  ].join("");
};

const respond = (response: ServerResponse, reply: FakeReply, token: string) => {
  if (reply === "ok") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(successEvents(`Answered by ${token}`));
    return;
  }
  response.writeHead(429, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: ERRORS[reply] }));
};

// Fake OpenAI Responses API; the bearer token identifies which account sent each request.
export const startFakeOpenAI = async (reply: Reply): Promise<FakeOpenAI> => {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    const recorded = { token, body: (await json(request)) as Record<string, unknown> };
    requests.push(recorded);
    respond(response, reply(recorded), token);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};
