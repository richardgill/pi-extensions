// Slack MCP OAuth: tokens live in an owner-only file so the login survives reboots.
// The MCP SDK refreshes the 12-hour access token with the saved refresh token.

import { rmSync } from "node:fs";
import { join } from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { readIfPresent, stateDirectory, writeAtomically } from "./state";

export const SLACK_MCP_URL = "https://mcp.slack.com/mcp";
const LOGIN_COMMAND = "pi-slack-login";
export const CALLBACK_PORT = 3118;
// Slack's MCP server has no dynamic client registration. This public client (also used by
// Pi's own Slack MCP config) is registered with the localhost:3118 callback.
const CLIENT_ID = "1601185624273.8899143856786";
const REDIRECT_URL = `http://localhost:${CALLBACK_PORT}/callback`;
// Read-only: the bridge only reads the channel; it posts through the webhook.
export const SCOPES = "channels:history groups:history channels:read groups:read users:read";

type AuthOptions = {
  env?: NodeJS.ProcessEnv;
  // Only the login command can complete a browser login; the bridge reports it instead.
  onRedirect?: (authorizationUrl: URL) => void;
  state?: string;
};

export const tokenFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(stateDirectory(env), "oauth.json");

const readTokens = (path: string) => {
  const saved = readIfPresent(path);
  return saved ? OAuthTokensSchema.parse(JSON.parse(saved)) : undefined;
};

const loginRequired = (): never => {
  throw new Error(`Slack login required: run ${LOGIN_COMMAND}`);
};

export const createAuthProvider = ({
  env,
  onRedirect,
  state,
}: AuthOptions = {}): OAuthClientProvider => {
  const path = tokenFile(env);
  // In memory, so a failed bridge refresh cannot clobber an in-progress login.
  let verifier: string | undefined;
  return {
    redirectUrl: REDIRECT_URL,
    clientMetadata: { redirect_uris: [REDIRECT_URL], scope: SCOPES },
    clientInformation: () => ({ client_id: CLIENT_ID }),
    state: state ? () => state : undefined,
    tokens: () => readTokens(path),
    saveTokens: (tokens) => writeAtomically(path, JSON.stringify(tokens)),
    saveCodeVerifier: (codeVerifier) => {
      verifier = codeVerifier;
    },
    codeVerifier: () => verifier ?? loginRequired(),
    redirectToAuthorization: onRedirect ?? loginRequired,
    invalidateCredentials: (scope) => {
      if (scope === "all" || scope === "tokens") rmSync(path, { force: true });
    },
  };
};
