import { afterEach, describe, expect, it } from "vitest";

import {
  startFakeOpenAI,
  type FakeOpenAI,
  type FakeReply,
  type Reply,
} from "./testing/fake-openai";
import { createWorkspace, MODEL_ID, tokenFor } from "./testing/workspace";

const PRIMARY = "openai";
const SECOND = "openai-account-2";
const THIRD = "openai-account-3";
const STRIPPED_FIELDS = [
  "max_output_tokens",
  "temperature",
  "prompt_cache_retention",
  "prompt_cache_options",
];
// TEST-NET-1 (RFC 5737): never routable, so only the guard can make this fail fast.
const UNROUTABLE_BASE_URL = "http://192.0.2.1/v1";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()));
  cleanups = [];
});

const setup = async (options: {
  reply: Reply;
  slots?: string[];
  loggedIn?: string[];
  baseUrl?: string;
  startupSlot?: string;
  settings?: Record<string, unknown>;
}) => {
  const server = await startFakeOpenAI(options.reply);
  const workspace = createWorkspace({
    baseUrl: options.baseUrl ?? server.baseUrl,
    slots: options.slots ?? [PRIMARY, SECOND],
    loggedIn: options.loggedIn ?? [PRIMARY, SECOND],
    startupSlot: options.startupSlot,
    settings: options.settings,
  });
  cleanups.push(server.close, workspace.cleanup);
  return { server, workspace };
};

const replyBySlot =
  (replies: Record<string, FakeReply>) =>
  ({ token }: { token: string }): FakeReply =>
    Object.entries(replies).find(([slot]) => tokenFor(slot) === token)?.[1] ?? "ok";

const tokensSent = (server: FakeOpenAI) => server.requests.map(({ token }) => token);
const slotPayloads = (server: FakeOpenAI) =>
  server.requests.filter(({ token }) => token !== tokenFor(PRIMARY)).map(({ body }) => body);

const isSummary = (body: Record<string, unknown>) =>
  JSON.stringify(body.input).includes("context summarization assistant");

const expectOnlyLocalRequests = (requests: { hostname: string; blocked: boolean }[]) => {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter(({ blocked }) => blocked)).toEqual([]);
};

const expectChatGPTCompatible = (payload: Record<string, unknown>) => {
  STRIPPED_FIELDS.forEach((field) => expect(payload).not.toHaveProperty(field));
  expect(JSON.stringify(payload.input)).not.toContain("configuration_update");
};

describe("account-failover e2e", () => {
  it("network guard intercepts Pi's provider requests", async () => {
    const { server, workspace } = await setup({ reply: () => "ok", baseUrl: UNROUTABLE_BASE_URL });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.stderr).toContain("Network guard blocked 192.0.2.1");
    expect(workspace.networkRequests()).toContainEqual({ hostname: "192.0.2.1", blocked: true });
    expect(server.requests).toEqual([]);
  }, 60_000);

  it("fails over to the next slot and continues the interrupted turn", async () => {
    const { server, workspace } = await setup({ reply: replyBySlot({ [PRIMARY]: "usage-limit" }) });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.stdout).toContain(`Answered by ${tokenFor(SECOND)}`);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY), tokenFor(SECOND)]);
    const payloads = slotPayloads(server);
    expect(payloads).toHaveLength(1);
    expectChatGPTCompatible(payloads[0]!);
    expect(payloads[0]).toMatchObject({
      model: MODEL_ID,
      reasoning: { effort: "high" },
    });
    expect(workspace.sessionEntries()).toContainEqual(
      expect.objectContaining({ type: "model_change", provider: SECOND, modelId: MODEL_ID }),
    );
    expect(workspace.sessionEntries()).toContainEqual(
      expect.objectContaining({ type: "context_edit", replacement: null }),
    );
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("stops after every slot is tried, skipping slots without ChatGPT sign-in", async () => {
    const { server, workspace } = await setup({
      reply: () => "rate-limit",
      slots: [PRIMARY, SECOND, THIRD],
      // The primary has only a paid API key and the third slot has no login: neither is used.
      loggedIn: [SECOND],
      startupSlot: SECOND,
    });

    const result = await workspace.run({
      prompts: ["hello"],
      env: { OPENAI_API_KEY: "sk-paid-key" },
    });

    expect(result.code).not.toBe(0);
    // The request plus one Pi retry, then no further slot is eligible.
    expect(tokensSent(server)).toEqual([tokenFor(SECOND), tokenFor(SECOND)]);
    slotPayloads(server).forEach(expectChatGPTCompatible);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("fails closed when the slot list is invalid", async () => {
    const { server, workspace } = await setup({ reply: () => "usage-limit", slots: [] });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.code).not.toBe(0);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("compacts on the next slot when the current slot hits its limit", async () => {
    const { server, workspace } = await setup({
      reply: ({ token, body }) =>
        token === tokenFor(PRIMARY) && isSummary(body) ? "usage-limit" : "ok",
      // Keep nothing verbatim so a single exchange is enough to compact.
      settings: { compaction: { keepRecentTokens: 0 } },
    });

    await workspace.run({ prompts: ["hello", "/test-compact"] });

    const summaries = server.requests.filter(({ body }) => isSummary(body));
    expect(summaries.map(({ token }) => token)).toEqual([tokenFor(PRIMARY), tokenFor(SECOND)]);
    expectChatGPTCompatible(summaries[1]!.body);
    expect(workspace.sessionEntries()).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        summary: expect.stringContaining(`Answered by ${tokenFor(SECOND)}`),
      }),
    );
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);
});
