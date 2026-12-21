import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { loadConfigOrDefault } from "@richardgill/pi-config";
import { z } from "zod";

export const BASE_PROVIDER = "openai";
const SLOT_API = "openai-responses";
// Pi strips these only when the provider id is exactly `openai`; ChatGPT sign-in rejects them.
const CHATGPT_UNSUPPORTED_FIELDS = [
  "max_output_tokens",
  "temperature",
  "prompt_cache_retention",
  "prompt_cache_options",
];
const USAGE_LIMIT_ERROR = /usage.?limit|quota/i;
const RATE_LIMIT_ERROR = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests/i;

const slotId = z.union([z.literal(BASE_PROVIDER), z.string().regex(/^openai-account-\d+$/)]);
export const configSchema = z.strictObject({
  slots: z
    .array(slotId)
    .min(1)
    .refine((slots) => new Set(slots).size === slots.length, "Duplicate slots"),
});

type LoadedConfig = z.infer<typeof configSchema> | { error: string };

export const loadConfig = (): LoadedConfig => {
  try {
    return loadConfigOrDefault({ filename: "account-failover.jsonc", schema: configSchema });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

// Short reason when an error means the account is out of quota; undefined for any other failure.
export const quotaReason = (errorMessage = ""): string | undefined => {
  if (USAGE_LIMIT_ERROR.test(errorMessage)) return "usage limit";
  if (RATE_LIMIT_ERROR.test(errorMessage)) return "rate limit";
  return undefined;
};

// Slots after `from` in config order, wrapping around, that this failover chain has not tried.
export const nextSlots = (slots: string[], from: string, tried: ReadonlySet<string>): string[] => {
  const start = slots.indexOf(from) + 1;
  return [...slots.slice(start), ...slots.slice(0, start)].filter(
    (slot) => slot !== from && !tried.has(slot),
  );
};

export const withoutUnsupportedFields = (payload: unknown): unknown => {
  if (typeof payload !== "object" || payload === null) return payload;
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => !CHATGPT_UNSUPPORTED_FIELDS.includes(key)),
  );
};

export const slotModels = (baseModels: readonly Model<Api>[], slot: string): Model<Api>[] =>
  baseModels
    .filter((model) => model.api === SLOT_API)
    .map((model) => ({
      ...model,
      provider: slot,
      // Sign in with ChatGPT rejects configuration_update items; send reasoning.effort instead.
      compat: { ...model.compat, supportsMidConvoEffort: false },
    }));

type PayloadOptions = { onPayload?: (payload: unknown, model: Model<Api>) => unknown };

const withPayloadCleanup = <Options extends PayloadOptions>(options?: Options): Options =>
  ({
    ...options,
    onPayload: async (payload: unknown, model: Model<Api>) =>
      withoutUnsupportedFields((await options?.onPayload?.(payload, model)) ?? payload),
  }) as Options;

// Clone of the native ChatGPT provider: its own /login entry and credentials, OAuth only.
export const slotProvider = (
  base: Provider,
  slot: string,
  baseModels: () => readonly Model<Api>[],
): Provider => {
  const oauth = base.auth.oauth;
  if (!oauth) throw new Error(`${BASE_PROVIDER} provider has no ChatGPT sign-in`);

  const name = `${oauth.name} · ${slot}`;
  return {
    id: slot,
    name,
    baseUrl: base.baseUrl,
    auth: { oauth: { ...oauth, name } },
    getModels: () => slotModels(baseModels(), slot),
    stream: (model, context, options) => base.stream(model, context, withPayloadCleanup(options)),
    streamSimple: (model, context, options) =>
      base.streamSimple(model, context, withPayloadCleanup(options)),
  };
};
