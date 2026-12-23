import { loadConfigOrDefault, templatedString } from "@richardgill/pi-config";
import { z } from "zod";

export const BACKGROUND_BASH_STATUS_KEY = "backgroundBashProcesses";

const DEFAULT_BASH_DESCRIPTION =
  'Execute a bash command. Output is truncated to Pi\'s standard limits. Defaults to a {{defaultTimeoutSeconds}}s timeout, max {{maxTimeoutSeconds}}s; timeoutAction defaults to "{{defaultTimeoutAction}}". Background processes report automatically when they finish.';
const DEFAULT_PROCESS_DESCRIPTION =
  "List, inspect, or kill background processes created by {{bashToolName}}.";
const DEFAULT_GUIDELINES = [
  "Use {{bashToolName}} with background: true for commands known to be long-running.",
  '{{bashToolName}} commands that exceed their timeout remain running when timeoutAction is "background".',
  "You will be notified when background processes finish. No need to sleep to wait.",
  "Use {{processToolName}} list/peek/kill with the PGID returned by {{bashToolName}}.",
];

const templateVariables = [
  "bashToolName",
  "processToolName",
  "defaultTimeoutSeconds",
  "defaultTimeoutAction",
  "maxTimeoutSeconds",
] as const;

const nonEmptyStringSchema = z.string().trim().min(1);
const positiveIntegerSchema = z.number().int().positive();
const promptTemplateSchema = templatedString({
  runtimeVariables: templateVariables,
  schema: nonEmptyStringSchema,
});
const promptSnippetSchema = z.union([promptTemplateSchema, z.literal(false)]);

const timeoutOrderIsValid = (config: {
  defaultTimeoutSeconds?: number;
  maxTimeoutSeconds?: number;
}): boolean =>
  config.defaultTimeoutSeconds === undefined ||
  config.maxTimeoutSeconds === undefined ||
  config.defaultTimeoutSeconds <= config.maxTimeoutSeconds;

const buildOptionsSchema = () =>
  z
    .object({
      defaultTimeoutSeconds: positiveIntegerSchema.default(30),
      defaultTimeoutAction: z.enum(["background", "kill"]).default("background"),
      maxTimeoutSeconds: positiveIntegerSchema.default(60),
      outputDir: nonEmptyStringSchema.default("/tmp/pi-background-bash"),
      preserveOutputFiles: z.boolean().default(true),
      bashToolName: nonEmptyStringSchema.default("bash"),
      processToolName: nonEmptyStringSchema.default("bash_process"),
      bashToolDescription: promptTemplateSchema.prefault(DEFAULT_BASH_DESCRIPTION),
      processToolDescription: promptTemplateSchema.prefault(DEFAULT_PROCESS_DESCRIPTION),
      systemPrompt: z.boolean().default(true),
      bashSystemPromptSnippet: promptSnippetSchema.prefault(
        "Execute bash commands with automatic background handoff",
      ),
      processSystemPromptSnippet: promptSnippetSchema.prefault(
        "Inspect and control background bash processes",
      ),
      systemPromptGuidelines: z.array(promptTemplateSchema).prefault(() => [...DEFAULT_GUIDELINES]),
    })
    .refine(timeoutOrderIsValid, {
      message: "defaultTimeoutSeconds must be less than or equal to maxTimeoutSeconds",
    });

export const BackgroundBashOptionsSchema = buildOptionsSchema();
export const BackgroundBashConfigSchema = buildOptionsSchema();

export type BackgroundBashOptions = z.input<typeof BackgroundBashOptionsSchema>;
type ParsedOptions = z.infer<typeof BackgroundBashOptionsSchema>;
export type ResolvedOptions = ReturnType<typeof resolveParsedOptions>;

type PromptTemplate = ParsedOptions["bashToolDescription"];
type PromptValues = Parameters<PromptTemplate>[0];

const renderSnippet = (snippet: PromptTemplate | false, values: PromptValues): string | false =>
  snippet === false ? false : snippet(values);

const resolveParsedOptions = (options: ParsedOptions) => {
  const values = {
    bashToolName: options.bashToolName,
    processToolName: options.processToolName,
    defaultTimeoutSeconds: options.defaultTimeoutSeconds,
    defaultTimeoutAction: options.defaultTimeoutAction,
    maxTimeoutSeconds: options.maxTimeoutSeconds,
  };

  return {
    ...options,
    bashToolDescription: options.bashToolDescription(values),
    processToolDescription: options.processToolDescription(values),
    bashSystemPromptSnippet: renderSnippet(options.bashSystemPromptSnippet, values),
    processSystemPromptSnippet: renderSnippet(options.processSystemPromptSnippet, values),
    systemPromptGuidelines: options.systemPromptGuidelines.map((guideline) => guideline(values)),
  };
};

export const resolveOptions = (input: BackgroundBashOptions = {}): ResolvedOptions =>
  resolveParsedOptions(BackgroundBashOptionsSchema.parse(input));

export const DEFAULT_OPTIONS = resolveOptions();

export const loadBackgroundBashConfig = (): ResolvedOptions =>
  resolveParsedOptions(
    loadConfigOrDefault({
      filename: "background-bash.jsonc",
      schema: BackgroundBashConfigSchema,
    }),
  );
