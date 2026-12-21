import { lazyStream, type AssistantMessage, type ProviderHeaders } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
  compact,
  SettingsManager,
  type AgentBeforeSettleEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRegistry,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

import { BASE_PROVIDER, loadConfig, nextSlots, quotaReason, slotLoginProvider } from "./slots";

type State = {
  slots: string[];
  // The slot whose ChatGPT login `openai` requests use. In memory, per process.
  active: string;
  tried: Set<string>;
  registry?: ModelRegistry;
};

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

  const state: State = { slots: config.slots, active: config.slots[0]!, tried: new Set() };
  state.slots
    .filter((slot) => slot !== BASE_PROVIDER)
    .forEach((slot) => pi.registerProvider(slotLoginProvider(base, slot)));
  // Pi keeps its built-in provider (models, catalog, models.json) and routes every request through here.
  pi.registerProvider(BASE_PROVIDER, {
    api: "openai-responses",
    streamSimple: (model, context, options) =>
      lazyStream(
        model,
        async () =>
          base.streamSimple(model, context, {
            ...options,
            ...(await activeAuth(state, options?.headers)),
          }),
        undefined,
        options?.signal,
      ),
  });

  pi.on("session_start", (_event, ctx) => {
    state.registry = ctx.modelRegistry;
    showActive(ctx, state);
  });
  pi.on("agent_settled", () => state.tried.clear());
  pi.on("agent_before_settle", (event, ctx) => failOver(state, event, ctx));
  pi.on("session_before_compact", (event, ctx) => compactWithFailover({ pi, state, event, ctx }));
  pi.registerCommand("account", {
    description: "Show or switch the ChatGPT account used for OpenAI requests",
    getArgumentCompletions: (prefix) =>
      state.slots
        .filter((slot) => slot.startsWith(prefix))
        .map((slot) => ({ value: slot, label: slot })),
    handler: async (args, ctx) => switchAccountCommand(state, args.trim(), ctx),
  });
};

// Never an API key: even base `openai` must have a stored ChatGPT login.
const activeAuth = async (state: State, headers: ProviderHeaders | undefined) => {
  const result = await state.registry?.getProviderAuth(state.active);
  if (result?.source !== "OAuth")
    throw new Error(`Account failover: ${state.active} has no ChatGPT login`);
  return { apiKey: result.auth.apiKey, headers: { ...headers, ...result.auth.headers } };
};

const isSignedIn = async (registry: ModelRegistry, slot: string) => {
  const result = await registry.getProviderAuth(slot).catch(() => undefined);
  return result?.source === "OAuth";
};

const showActive = (ctx: ExtensionContext, state: State) =>
  ctx.ui.setStatus(
    "account-failover",
    state.active === state.slots[0] ? undefined : `account: ${state.active}`,
  );

const failOver = async (state: State, event: AgentBeforeSettleEvent, ctx: ExtensionContext) => {
  const failed = event.context.contextEntries.at(-1);
  const message = failed?.messages.at(-1);
  if (event.outcome !== "error" || !failed || !isQuotaError(message)) return;

  const from = state.active;
  state.tried.add(from);
  const to = await nextSignedInSlot(state, ctx.modelRegistry, from);
  if (!to) {
    ctx.ui.notify(`Account failover: no account left to try (${from} hit its limit)`, "error");
    return;
  }

  state.active = to;
  showActive(ctx, state);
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

const isQuotaError = (message: ContextMessage | undefined): message is AssistantMessage =>
  message?.role === "assistant" &&
  message.stopReason === "error" &&
  message.provider === BASE_PROVIDER &&
  quotaReason(message.errorMessage) !== undefined;

const nextSignedInSlot = async (state: State, registry: ModelRegistry, from: string) => {
  for (const slot of nextSlots(state.slots, from, state.tried)) {
    state.tried.add(slot);
    if (await isSignedIn(registry, slot)) return slot;
  }
  return undefined;
};

type CompactInput = {
  pi: ExtensionAPI;
  state: State;
  event: SessionBeforeCompactEvent;
  ctx: ExtensionContext;
};

// Pi has no hook to replace a failed summary, so summarize here and switch slots on quota errors.
const compactWithFailover = async ({ pi, state, event, ctx }: CompactInput) => {
  const model = ctx.model;
  if (model?.provider !== BASE_PROVIDER) return;

  const first = state.active;
  const retry = SettingsManager.inMemory(pi.getSettings()).getRetrySettings();
  for (const slot of [first, ...nextSlots(state.slots, first, new Set())]) {
    if (slot === first || (await isSignedIn(ctx.modelRegistry, slot))) {
      state.active = slot;
      try {
        const compaction = await compact(
          event.preparation,
          model,
          undefined,
          undefined,
          event.customInstructions,
          event.signal,
          pi.getThinkingLevel(),
          (...request) => ctx.modelRegistry.streamSimple(...request),
          undefined,
          retry,
        );
        showActive(ctx, state);
        if (slot !== first)
          ctx.ui.notify(`Account failover: ${first} -> ${slot} (compaction)`, "warning");
        return { compaction };
      } catch (error) {
        state.active = first;
        if (event.signal.aborted) return { cancel: true };
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (!quotaReason(errorMessage)) {
          ctx.ui.notify(errorMessage, "error");
          return { cancel: true };
        }
      }
    }
  }

  ctx.ui.notify("Account failover: compaction failed, no account left to try", "error");
  return { cancel: true };
};

const switchAccountCommand = async (state: State, slot: string, ctx: ExtensionContext) => {
  if (!slot) return ctx.ui.notify(`Account: ${state.active}`, "info");
  if (!state.slots.includes(slot)) {
    return ctx.ui.notify(`Unknown account ${slot}; slots: ${state.slots.join(", ")}`, "error");
  }
  if (!(await isSignedIn(ctx.modelRegistry, slot))) {
    return ctx.ui.notify(`${slot} has no ChatGPT login; use /login`, "error");
  }

  state.active = slot;
  showActive(ctx, state);
  ctx.ui.notify(`Account: ${slot}`, "info");
};
