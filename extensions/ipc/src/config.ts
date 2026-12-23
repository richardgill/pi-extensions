import { templatedString } from "@richardgill/pi-config";
import { templateVariables } from "@richardgill/pi-config/template";
import { z } from "zod";

export const DEFAULT_IPC_CONFIG = {
  inspectionCommand: ["pi-jq", "{{childSessionId}}", "--messages", "3", "--role", "assistant"],
  inspectionTimeoutMs: 5000,
  supervisionPrompt: "Continue supervision.",
};

const InspectionArgumentSchema = templatedString({
  runtimeVariables: ["childSessionId"],
  schema: z.string().min(1),
});

export const IpcConfigSchema = z
  .object({
    inspectionCommand: z
      .array(InspectionArgumentSchema)
      .min(1)
      .refine(
        (command) =>
          command
            .flatMap((argument) => templateVariables(argument.template))
            .filter((variable) => variable === "childSessionId").length === 1,
        "must contain exactly one {{childSessionId}} placeholder",
      )
      .prefault(() => [...DEFAULT_IPC_CONFIG.inspectionCommand]),
    inspectionTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(60_000)
      .default(DEFAULT_IPC_CONFIG.inspectionTimeoutMs),
    supervisionPrompt: z.string().default(DEFAULT_IPC_CONFIG.supervisionPrompt),
  })
  .strict();

export type IpcConfig = z.output<typeof IpcConfigSchema>;
export type IpcConfigInput = z.input<typeof IpcConfigSchema>;
