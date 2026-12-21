import { afterEach, describe, expect, it } from "vitest";

import {
  startFakeOpenAI,
  type FakeOpenAI,
  type FakeReply,
  type Reply,
} from "./testing/fake-openai";
import { createWorkspace, MODEL_ID, tokenFor, type SessionEntry } from "./testing/workspace";

const PRIMARY = "openai";
const SECOND = "openai-account-2";
const THIRD = "openai-account-3";
const FOURTH = "openai-account-4";
const PAID_KEY = "sk-paid-key";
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
  openaiConfig?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}) => {
  const server = await startFakeOpenAI(options.reply);
  const workspace = createWorkspace({
    baseUrl: options.baseUrl ?? server.baseUrl,
    slots: options.slots ?? [PRIMARY, SECOND],
    loggedIn: options.loggedIn ?? [PRIMARY, SECOND],
    openaiConfig: options.openaiConfig,
    settings: options.settings,
  });
  cleanups.push(server.close, workspace.cleanup);
  return { server, workspace };
};

const replyBySlot =
  (replies: Record<string, FakeReply>) =>
  ({ token }: { token: string }): FakeReply =>
    Object.entries(replies).find(([slot]) => tokenFor(slot) === token)?.[1] ?? "ok";

// Replies in order per account; an account answers "ok" once its list runs out.
const replySequence = (replies: Record<string, FakeReply[]>) => {
  const counts = new Map<string, number>();
  return ({ token }: { token: string }): FakeReply => {
    const count = counts.get(token) ?? 0;
    counts.set(token, count + 1);
    const slot = Object.keys(replies).find((name) => tokenFor(name) === token);
    return (slot ? replies[slot]![count] : undefined) ?? "ok";
  };
};

const tokensSent = (server: FakeOpenAI) => server.requests.map(({ token }) => token);

const isSummary = (body: Record<string, unknown>) =>
  JSON.stringify(body.input).includes("context summarization assistant");

const failedAssistantId = (entries: SessionEntry[]) =>
  entries.find(
    (entry) =>
      entry.type === "message" &&
      (entry.message as { stopReason?: string } | undefined)?.stopReason === "error",
  )?.id;

const expectOnlyLocalRequests = (requests: { hostname: string; blocked: boolean }[]) => {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter(({ blocked }) => blocked)).toEqual([]);
};

describe("account-failover e2e", () => {
  it("network guard intercepts Pi's provider requests", async () => {
    const { server, workspace } = await setup({ reply: () => "ok", baseUrl: UNROUTABLE_BASE_URL });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.stderr).toContain("Network guard blocked 192.0.2.1");
    expect(workspace.networkRequests()).toContainEqual({ hostname: "192.0.2.1", blocked: true });
    expect(server.requests).toEqual([]);
  }, 60_000);

  it("continues the interrupted turn with the next account on the same model", async () => {
    const { server, workspace } = await setup({ reply: replyBySlot({ [PRIMARY]: "usage-limit" }) });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Answered by ${tokenFor(SECOND)}`);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY), tokenFor(SECOND)]);
    const [failed, retried] = server.requests.map(({ body }) => body);
    expect(retried).toMatchObject({ model: MODEL_ID, input: failed!.input });
    expect(JSON.stringify(retried)).toContain('"effort":"high"');

    const entries = workspace.sessionEntries();
    expect(entries.filter(({ type }) => type === "model_change")).toEqual([
      expect.objectContaining({ provider: PRIMARY, modelId: MODEL_ID }),
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({ type: "context_edit", targetId: failedAssistantId(entries) }),
    );
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("tries each signed-in account once, in order, then stops", async () => {
    const { server, workspace } = await setup({
      reply: () => "usage-limit",
      slots: [PRIMARY, SECOND, THIRD, FOURTH],
      loggedIn: [PRIMARY, SECOND, FOURTH],
    });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.code).not.toBe(0);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY), tokenFor(SECOND), tokenFor(FOURTH)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("fails over on a rate limit only after Pi's own retry", async () => {
    const { server, workspace } = await setup({ reply: replyBySlot({ [PRIMARY]: "rate-limit" }) });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.stdout).toContain(`Answered by ${tokenFor(SECOND)}`);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY), tokenFor(PRIMARY), tokenFor(SECOND)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("starts a new failover chain on the next prompt", async () => {
    const { server, workspace } = await setup({
      reply: replySequence({ [PRIMARY]: ["usage-limit"], [SECOND]: ["ok", "usage-limit"] }),
    });

    const result = await workspace.run({ prompts: ["hello", "again"] });

    expect(result.code).toBe(0);
    expect(tokensSent(server)).toEqual([
      tokenFor(PRIMARY),
      tokenFor(SECOND),
      tokenFor(SECOND),
      tokenFor(PRIMARY),
    ]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("replaces an Authorization header built from the primary's credential", async () => {
    const { server, workspace } = await setup({
      reply: replyBySlot({ [PRIMARY]: "usage-limit" }),
      openaiConfig: { authHeader: true },
    });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.stdout).toContain(`Answered by ${tokenFor(SECOND)}`);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY), tokenFor(SECOND)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("never sends a paid API key when the primary has no ChatGPT login", async () => {
    const { server, workspace } = await setup({ reply: () => "ok", loggedIn: [SECOND] });
    const env = { OPENAI_API_KEY: PAID_KEY };

    const refused = await workspace.run({ prompts: ["hello"], env });
    expect(refused.stderr).toContain(`${PRIMARY} has no ChatGPT login`);
    expect(server.requests).toEqual([]);

    const switched = await workspace.run({ prompts: [`/account ${SECOND}`, "hello"], env });
    expect(switched.stdout).toContain(`Answered by ${tokenFor(SECOND)}`);
    expect(tokensSent(server)).toEqual([tokenFor(SECOND)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("needs the primary to be signed in, even when another account is active", async () => {
    const { server, workspace } = await setup({ reply: () => "ok", loggedIn: [SECOND] });

    const result = await workspace.run({ prompts: [`/account ${SECOND}`, "hello"] });

    expect(result.code).not.toBe(0);
    expect(server.requests).toEqual([]);
  }, 60_000);

  it("fails closed when the slot list is invalid", async () => {
    const { server, workspace } = await setup({ reply: () => "usage-limit", slots: [] });

    const result = await workspace.run({ prompts: ["hello"] });

    expect(result.code).not.toBe(0);
    expect(tokensSent(server)).toEqual([tokenFor(PRIMARY)]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("compacts on the next account and keeps using it", async () => {
    const { server, workspace } = await setup({
      reply: ({ token, body }) =>
        token === tokenFor(PRIMARY) && isSummary(body) ? "usage-limit" : "ok",
      // Keep nothing verbatim so a single exchange is enough to compact.
      settings: { compaction: { keepRecentTokens: 0 } },
    });

    const result = await workspace.run({ prompts: ["hello", "/test-compact", "again"] });

    expect(result.code).toBe(0);
    expect(server.requests.map(({ token, body }) => [token, isSummary(body)])).toEqual([
      [tokenFor(PRIMARY), false],
      [tokenFor(PRIMARY), true],
      [tokenFor(SECOND), true],
      [tokenFor(SECOND), false],
    ]);
    expect(workspace.sessionEntries()).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        summary: expect.stringContaining(`Answered by ${tokenFor(SECOND)}`),
      }),
    );
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);

  it("compacts on an account selected with /account", async () => {
    const { server, workspace } = await setup({
      reply: () => "ok",
      settings: { compaction: { keepRecentTokens: 0 } },
    });

    const result = await workspace.run({
      prompts: [`/account ${SECOND}`, "hello", "/test-compact"],
    });

    expect(result.code).toBe(0);
    expect(server.requests.map(({ token, body }) => [token, isSummary(body)])).toEqual([
      [tokenFor(SECOND), false],
      [tokenFor(SECOND), true],
    ]);
    expectOnlyLocalRequests(workspace.networkRequests());
  }, 60_000);
});
