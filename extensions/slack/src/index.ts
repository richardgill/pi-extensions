import { loadConfigOrDefault } from "@richardgill/pi-config";
import { z } from "zod";
import { createApi } from "./api";
import { clientNotify } from "./client-notify";
import { slack } from "./extension";

const schema = z
  .object({
    teamId: z.string().regex(/^[TE][A-Z0-9]+$/, "must be a Slack team ID"),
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
  // Clicking the desktop notification opens the channel in the Slack app
  const slackChannelUrl = `slack://channel?team=${config.teamId}&id=${config.channelId}`;
  const post: typeof api.post = async (text, signal) => {
    await api.post(text, signal);
    clientNotify("Pi Slack", text, slackChannelUrl);
  };
  slack(pi, { api: { ...api, post }, ...config });
};
