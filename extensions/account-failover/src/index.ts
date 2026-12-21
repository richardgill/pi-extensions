import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  compact,
  type AgentBeforeSettleEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

import { BASE_PROVIDER, quotaReason, loadConfig, nextSlots, slotProvider } from "./slots";

export default (pi: ExtensionAPI) => {
  const config = loadConfig();
  const base = builtinProviders().find((provider) => provider.id === BASE_PROVIDER);
  if ("error" in config || !base) {
    const reason = "error" in config ? config.error : `no built-in ${BASE_PROVIDER} provider`;
    let warned = false;
    pi.on("session_start", (_event, ctx) => {
      if (warned) return;
      warned = true;
      ctx.ui.notify(`Account failover disabled: ${reason}`, "warning");
    });
    return;
  }

  const { slots } = config;
  // Until a session exposes the registry, slots mirror the built-in catalog.
  let baseModels = (): readonly Model<Api>[] => base.getModels();
  slots
    .filter((slot) => slot !== BASE_PROVIDER)
    .forEach((slot) => pi.registerProvider(slotProvider(base, slot, () => baseModels())));

  pi.on("session_start", (_event, ctx) => {
    const registry = ctx.modelRegistry;
    baseModels = () => registry.getModelsOfType("chat", BASE_PROVIDER);
  });

  const tried = new Set<string>();
  pi.on("agent_settled", () => tried.clear());
  pi.on("agent_before_settle", (event, ctx) => failOver({ pi, slots, tried, event, ctx }));
  pi.on("session_before_compact", (event, ctx) => compactWithFailover({ pi, slots, event, ctx }));
};

type FailOverInput = {
  pi: ExtensionAPI;
  slots: string[];
  tried: Set<string>;
  event: AgentBeforeSettleEvent;
  ctx: ExtensionContext;
};

const failOver = async ({ pi, slots, tried, event, ctx }: FailOverInput) => {
  const failed = event.context.contextEntries.at(-1);
  const message = failed?.messages.at(-1);
  if (event.outcome !== "error" || !failed || !isSlotQuotaError(message, slots)) return;

  const from = message.provider;
  tried.add(from);
  const to = await switchToNextSlot({ pi, slots, tried, ctx, from, modelId: message.model });
  if (!to) {
    ctx.ui.notify(`Account failover: every account hit its limit (${from})`, "error");
    return;
  }

  ctx.ui.notify(
    `Account failover: ${from} -> ${to} (${quotaReason(message.errorMessage)})`,
    "warning",
  );
  return {
    entries: [
      ...event.entries,
      { type: "context_edit" as const, targetId: failed.sourceEntry.id, replacement: null },
    ],
    continue: true,
  };
};

type ContextMessage = AgentBeforeSettleEvent["context"]["contextMessages"][number];

const isSlotQuotaError = (
  message: ContextMessage | undefined,
  slots: string[],
): message is AssistantMessage =>
  message?.role === "assistant" &&
  message.stopReason === "error" &&
  slots.includes(message.provider) &&
  quotaReason(message.errorMessage) !== undefined;

type SwitchInput = Omit<FailOverInput, "event"> & { from: string; modelId: string };

const switchToNextSlot = async ({ pi, slots, tried, ctx, from, modelId }: SwitchInput) => {
  // setModel resets thinking to the configured default, even for the same model ID.
  const thinkingLevel = pi.getThinkingLevel();
  for (const slot of nextSlots(slots, from, tried)) {
    tried.add(slot);
    const model = signedInModel(ctx, slot, modelId);
    if (model && (await pi.setModel(model))) {
      pi.setThinkingLevel(thinkingLevel);
      return slot;
    }
  }
  return undefined;
};

// Only move onto ChatGPT sign-in; `openai` may otherwise fall back to a paid API key.
const signedInModel = (ctx: ExtensionContext, slot: string, modelId: string) => {
  const model = ctx.modelRegistry.find(slot, modelId);
  return model && ctx.modelRegistry.isUsingOAuth(model) ? model : undefined;
};

type CompactInput = {
  pi: ExtensionAPI;
  slots: string[];
  event: SessionBeforeCompactEvent;
  ctx: ExtensionContext;
};

// Pi has no hook after a failed summary, so summarize here and move on to the next slot on quota errors.
const compactWithFailover = async ({ pi, slots, event, ctx }: CompactInput) => {
  const current = ctx.model;
  if (!current || !slots.includes(current.provider)) return;

  const fallbacks = nextSlots(slots, current.provider, new Set())
    .map((slot) => signedInModel(ctx, slot, current.id))
    .filter((model) => model !== undefined);
  for (const model of [current, ...fallbacks]) {
    try {
      const compaction = await compact(
        event.preparation,
        model,
        undefined,
        undefined,
        event.customInstructions,
        event.signal,
        pi.getThinkingLevel(),
        (request, context, options) => ctx.modelRegistry.streamSimple(request, context, options),
      );
      if (model !== current)
        ctx.ui.notify(`Account failover: compacted on ${model.provider}`, "warning");
      return { compaction };
    } catch (error) {
      if (event.signal.aborted) return { cancel: true };
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!quotaReason(errorMessage)) {
        ctx.ui.notify(errorMessage, "error");
        return { cancel: true };
      }
    }
  }

  ctx.ui.notify("Account failover: compaction failed, every account hit its limit", "error");
  return { cancel: true };
};
