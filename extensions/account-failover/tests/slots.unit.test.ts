import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  configSchema,
  loadConfig,
  nextSlots,
  quotaReason,
  slotModels,
  withoutUnsupportedFields,
} from "../src/slots";

const testCases = it;

const quotaCases = [
  { label: "bare 429", message: "429 status code (no body)", reason: "rate limit" },
  {
    label: "ChatGPT usage limit",
    message: "429 subscription_sharing_usage_limit_exceeded",
    reason: "usage limit",
  },
  { label: "rate limit wording", message: "Rate limit reached for requests", reason: "rate limit" },
  { label: "too many requests", message: "Too Many Requests", reason: "rate limit" },
  {
    label: "insufficient quota",
    message: "insufficient_quota: check your plan",
    reason: "usage limit",
  },
  {
    label: "context overflow",
    message: "Your input exceeds the context window of this model",
    reason: undefined,
  },
  { label: "server error", message: "500 Internal server error", reason: undefined },
  {
    label: "temporary usage outage",
    message: "subscription_sharing_usage_unavailable",
    reason: undefined,
  },
  { label: "policy refusal", message: "400 Invalid prompt: flagged by policy", reason: undefined },
  { label: "aborted", message: "Request was aborted", reason: undefined },
  {
    label: "429 inside a request id",
    message: "500 error, request id req_4291",
    reason: undefined,
  },
  { label: "missing message", message: undefined, reason: undefined },
];

const slots = ["openai", "openai-account-2", "openai-account-3"];
const nextSlotCases = [
  {
    label: "primary goes to the next slot",
    from: "openai",
    tried: [],
    next: ["openai-account-2", "openai-account-3"],
  },
  {
    label: "wraps around after the last slot",
    from: "openai-account-3",
    tried: [],
    next: ["openai", "openai-account-2"],
  },
  {
    label: "skips tried slots",
    from: "openai-account-2",
    tried: ["openai-account-2", "openai"],
    next: ["openai-account-3"],
  },
  { label: "empty when every slot is tried", from: "openai", tried: slots, next: [] },
];

const configCases = [
  { label: "valid slots", config: { slots: ["openai", "openai-account-2"] }, valid: true },
  { label: "missing slots", config: {}, valid: false },
  { label: "empty list", config: { slots: [] }, valid: false },
  { label: "duplicate slots", config: { slots: ["openai", "openai"] }, valid: false },
  { label: "non-OpenAI provider", config: { slots: ["openai", "anthropic"] }, valid: false },
  { label: "unknown fields", config: { slots: ["openai"], discover: true }, valid: false },
];

// undefined content means no config file at all.
const loadCases = [
  { label: "missing file", content: undefined, loaded: false },
  { label: "empty slot list", content: '{ "slots": [] }', loaded: false },
  { label: "malformed JSONC", content: '{ "slots": [', loaded: false },
  { label: "valid file", content: '{ "slots": ["openai"] } // primary only', loaded: true },
];

const model = (overrides: Partial<Model<Api>>) =>
  ({ id: "gpt-6", provider: "openai", api: "openai-responses", ...overrides }) as Model<Api>;

describe("quotaReason", () => {
  testCases.each(quotaCases)("$label", ({ message, reason }) => {
    expect(quotaReason(message)).toBe(reason);
  });
});

describe("nextSlots", () => {
  testCases.each(nextSlotCases)("$label", ({ from, tried, next }) => {
    expect(nextSlots(slots, from, new Set(tried))).toEqual(next);
  });
});

describe("configSchema", () => {
  testCases.each(configCases)("$label", ({ config, valid }) => {
    expect(configSchema.safeParse(config).success).toBe(valid);
  });
});

describe("loadConfig", () => {
  afterEach(() => vi.unstubAllEnvs());

  testCases.each(loadCases)("$label", ({ content, loaded }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "account-failover-config-"));
    if (content !== undefined) writeFileSync(path.join(dir, "account-failover.jsonc"), content);
    vi.stubEnv("PI_EXTENSION_CONFIG_DIR", dir);

    const config = loadConfig();
    rmSync(dir, { recursive: true, force: true });

    expect("slots" in config).toBe(loaded);
  });
});

describe("withoutUnsupportedFields", () => {
  it("strips fields ChatGPT sign-in rejects and keeps the rest", () => {
    const payload = {
      model: "gpt-6",
      input: [],
      reasoning: { effort: "high" },
      max_output_tokens: 100,
      temperature: 0.5,
      prompt_cache_retention: "24h",
      prompt_cache_options: { ttl: "30m" },
    };

    expect(withoutUnsupportedFields(payload)).toEqual({
      model: "gpt-6",
      input: [],
      reasoning: { effort: "high" },
    });
  });
});

describe("slotModels", () => {
  it("re-homes Responses chat models and disables mid-conversation effort", () => {
    const models = [
      model({ compat: { supportsMidConvoEffort: true, supportsStrictMode: true } }),
      model({ id: "decisions", api: "openai-decisions" as Api }),
    ];

    expect(slotModels(models, "openai-account-2")).toEqual([
      model({
        provider: "openai-account-2",
        compat: { supportsMidConvoEffort: false, supportsStrictMode: true },
      }),
    ]);
  });
});
