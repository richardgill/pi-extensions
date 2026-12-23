import { tmuxWindowAttachCommand } from "./tmux-utils";
import type { ResolvedOptions } from "./config";

type PromptTemplate = ResolvedOptions["bashToolDescription"];

export const renderPromptTemplate = (template: PromptTemplate, options: ResolvedOptions): string =>
  template({
    attachCommand: tmuxWindowAttachCommand("@123", process.env, options.tmuxBinary),
    bashContextLines: options.bashContextLines,
    bashToolName: options.bashToolName,
    defaultTimeoutAction: options.defaultTimeoutAction,
    defaultTimeoutSeconds: options.defaultTimeoutSeconds,
    maxOutputKb: options.maxOutputBytes / 1024,
    maxTimeoutSeconds: options.maxTimeoutSeconds,
    tmuxToolName: options.tmuxToolName,
  });

export const resolveSystemPromptToolSnippet = (
  snippet: PromptTemplate | false,
  options: ResolvedOptions,
): string | undefined => {
  if (!options.systemPrompt || snippet === false) return undefined;

  return renderPromptTemplate(snippet, options);
};

export const systemPromptGuidelines = (options: ResolvedOptions): string[] => {
  if (!options.systemPrompt) return [];

  return options.systemPromptGuidelines.map((guideline) =>
    renderPromptTemplate(guideline, options),
  );
};
