import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Provider } from "@earendil-works/pi-ai";
import type { CompactionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  configSchema,
  loadConfig,
  nextSlots,
  quotaReason,
  restoreFileOps,
  slotLoginProvider,
  withoutAuthorization,
} from "../src/slots";

const testCases = it;

type OAuthAuth = NonNullable<Provider["auth"]["oauth"]>;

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
  {
    label: "429 as a request id suffix",
    message: "500 error, request id req_429",
    reason: undefined,
  },
  { label: "quota service outage", message: "500 quota service unavailable", reason: undefined },
  { label: "quota parameter", message: "400 invalid parameter quota", reason: undefined },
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
  {
    label: "primary other than openai",
    config: { slots: ["openai-account-2", "openai"] },
    valid: false,
  },
  { label: "unknown fields", config: { slots: ["openai"], discover: true }, valid: false },
];

// undefined content means no config file at all.
const loadCases = [
  { label: "missing file", content: undefined, loaded: false },
  { label: "empty slot list", content: '{ "slots": [] }', loaded: false },
  { label: "malformed JSONC", content: '{ "slots": [', loaded: false },
  { label: "unknown fields", content: '{ "slots": ["openai"], "discover": true }', loaded: false },
  { label: "valid file", content: '{ "slots": ["openai"] } // primary only', loaded: true },
];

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

describe("slotLoginProvider", () => {
  it("offers only ChatGPT sign-in under the slot id, with no models", () => {
    const oauth = { name: "OpenAI (ChatGPT subscription)" } as OAuthAuth;
    const base = { id: "openai", auth: { apiKey: {}, oauth } } as Provider;

    const provider = slotLoginProvider(base, "openai-account-2");

    expect(provider).toMatchObject({
      id: "openai-account-2",
      auth: { oauth: { name: "OpenAI (ChatGPT subscription) · openai-account-2" } },
    });
    expect(provider.auth.apiKey).toBeUndefined();
    expect(provider.getModels()).toEqual([]);
  });
});

describe("withoutAuthorization", () => {
  it("drops Authorization in any case and keeps other headers", () => {
    const headers = { authorization: "Bearer a", AUTHORIZATION: "Bearer b", "x-trace": "1" };

    expect(withoutAuthorization(headers)).toEqual({ "x-trace": "1" });
  });
});

describe("restoreFileOps", () => {
  const details = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] };
  const restoreCases = [
    { label: "extension-made compaction", previous: { fromHook: true, details }, restored: true },
    { label: "Pi-made compaction", previous: { fromHook: false, details }, restored: false },
    { label: "no compaction", previous: undefined, restored: false },
  ];

  testCases.each(restoreCases)("$label", ({ previous, restored }) => {
    const fileOps = {
      read: new Set<string>(),
      written: new Set<string>(),
      edited: new Set<string>(),
    };

    restoreFileOps(fileOps, previous as CompactionEntry | undefined);

    expect({ read: [...fileOps.read], edited: [...fileOps.edited] }).toEqual(
      restored ? { read: ["a.ts"], edited: ["b.ts"] } : { read: [], edited: [] },
    );
  });
});
