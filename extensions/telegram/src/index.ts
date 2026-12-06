import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { loadConfigOrDefault } from "@richardgill/pi-config";
import { z } from "zod";
import { createApi } from "./api";
import { telegram } from "./extension";
import { createOutboundAudit } from "./state";

const schema = z
  .object({
    botTokenFile: z.string().refine(isAbsolute, "must be an absolute path"),
    allowedUserId: z.number().int().positive(),
  })
  .strict();

export default async (pi: Parameters<typeof telegram>[0]): Promise<void> => {
  const config = loadConfigOrDefault({ filename: "telegram.jsonc", schema });
  const token = (
    await readFile(config.botTokenFile, "utf8").catch(() => {
      throw new Error("Could not read Telegram botTokenFile");
    })
  ).trim();
  const botId = /^(\d+):[\w-]+$/.exec(token)?.[1];
  if (!botId) throw new Error("Telegram botTokenFile does not contain a bot token");
  const api = createApi(token, fetch, createOutboundAudit());
  telegram(pi, { api, allowedUserId: config.allowedUserId, botId });
};
