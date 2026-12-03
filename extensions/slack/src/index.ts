import { loadConfigOrDefault } from "@richardgill/pi-config";
import { z } from "zod";
import { createApi } from "./api";
import { slack } from "./extension";

const schema = z
  .object({
    channelId: z.string().regex(/^[CG][A-Z0-9]+$/, "must be a Slack channel ID"),
    userId: z.string().regex(/^[UW][A-Z0-9]+$/, "must be a Slack user ID"),
    mcpcSession: z.string().regex(/^@[\w.-]+$/, "must be an mcpc @session name"),
    mcpcProfile: z.string().min(1),
    pollSeconds: z.number().positive().default(5),
  })
  .strict();

export default (pi: Parameters<typeof slack>[0]): void => {
  const config = loadConfigOrDefault({ filename: "slack.jsonc", schema });
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) throw new Error("Slack bridge requires SLACK_WEBHOOK_URL");
  const api = createApi({
    channelId: config.channelId,
    session: config.mcpcSession,
    profile: config.mcpcProfile,
    webhookUrl,
  });
  slack(pi, { api, ...config });
};
