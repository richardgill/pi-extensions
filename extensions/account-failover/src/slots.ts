import type { Provider } from "@earendil-works/pi-ai";
import type { CompactionEntry, FileOperations } from "@earendil-works/pi-coding-agent";
import { loadConfigOrDefault } from "@richardgill/pi-config";
import { z } from "zod";

export const BASE_PROVIDER = "openai";
const USAGE_LIMIT_ERROR = /usage.?limit|insufficient_quota|quota.?exceeded/i;
const RATE_LIMIT_ERROR = /(?<![a-z0-9_])429(?![a-z0-9_])|rate.?limit|too many requests/i;

const extraSlot = z.string().regex(/^openai-account-\d+$/);
// Pi checks the `openai` login before every openai request, so it is always the primary.
export const configSchema = z.strictObject({
  slots: z
    .tuple([z.literal(BASE_PROVIDER)], extraSlot)
    .refine((slots) => new Set(slots).size === slots.length, "Duplicate slots"),
});

type LoadedConfig = z.infer<typeof configSchema> | { error: string };

export const loadConfig = (): LoadedConfig => {
  try {
    // Template rendering rebuilds objects from known keys, which would hide unknown fields.
    return loadConfigOrDefault({
      filename: "account-failover.jsonc",
      schema: configSchema,
      renderTemplates: false,
    });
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

// Drop inherited Authorization headers (e.g. models.json `authHeader`) so the active login's key wins.
export const withoutAuthorization = <Value>(headers: Record<string, Value> | undefined) =>
  headers &&
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"),
  );

// Pi ignores file lists on extension-made compactions, and this extension makes every openai summary.
export const restoreFileOps = (fileOps: FileOperations, previous: CompactionEntry | undefined) => {
  if (!previous?.fromHook) return;
  const { readFiles, modifiedFiles } = (previous.details ?? {}) as {
    readFiles?: unknown;
    modifiedFiles?: unknown;
  };
  if (Array.isArray(readFiles)) readFiles.forEach((file: string) => fileOps.read.add(file));
  if (Array.isArray(modifiedFiles))
    modifiedFiles.forEach((file: string) => fileOps.edited.add(file));
};

// Login-only provider: its own /login entry and stored ChatGPT credential, OAuth only and no models.
export const slotLoginProvider = (base: Provider, slot: string): Provider => {
  const oauth = base.auth.oauth;
  if (!oauth) throw new Error(`${BASE_PROVIDER} provider has no ChatGPT sign-in`);

  const name = `${oauth.name} · ${slot}`;
  return {
    id: slot,
    name,
    auth: { oauth: { ...oauth, name } },
    getModels: () => [],
    // Unreachable without models; the Provider contract still requires them.
    stream: (model, context, options) => base.stream(model, context, options),
    streamSimple: (model, context, options) => base.streamSimple(model, context, options),
  };
};
