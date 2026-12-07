#!/usr/bin/env node
// One-time Slack login for the bridge. Slack redirects the browser to localhost:3118, so open
// the printed URL in a browser whose localhost reaches this machine (`rex open` forwards it),
// or paste the callback URL from the browser's address bar when it cannot.

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { CALLBACK_PORT, createAuthProvider, SCOPES, SLACK_MCP_URL, tokenFile } from "./auth";

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const startUrl = `http://localhost:${CALLBACK_PORT}/`;

const codeFrom = (callback: URL, state: string): string => {
  const code = callback.searchParams.get("code");
  if (!code || callback.searchParams.get("state") !== state) {
    throw new Error(`Slack login failed: ${callback.searchParams.get("error") ?? "bad state"}`);
  }
  return code;
};

// Serves `/` as a redirect to Slack so the whole flow runs through one forwarded port.
const waitForCode = (authorizationUrl: URL, state: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const lines = createInterface({ input: process.stdin });
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", startUrl);
      if (url.pathname === "/") {
        response.writeHead(302, { location: authorizationUrl.href }).end();
        return;
      }
      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, { "content-type": "text/plain" })
        .end("Slack login received. Check the terminal.");
      settle(url);
    });
    const settle = (callback: URL) => {
      server.close();
      lines.close();
      try {
        resolve(codeFrom(callback, state));
      } catch (error) {
        reject(error);
      }
    };

    lines.on("line", (line) => {
      if (URL.canParse(line.trim())) settle(new URL(line.trim()));
    });
    server.on("error", reject);
    server.listen(CALLBACK_PORT, "127.0.0.1", () =>
      console.log(
        `Open ${startUrl} in a browser that reaches this machine's port ${CALLBACK_PORT}.\n` +
          `If the browser cannot load the localhost:${CALLBACK_PORT}/callback page, paste its URL here.`,
      ),
    );
    setTimeout(() => {
      server.close();
      lines.close();
      reject(new Error("Slack login timed out"));
    }, LOGIN_TIMEOUT_MS).unref();
  });

const main = async (): Promise<void> => {
  const state = randomUUID();
  let authorizationUrl: URL | undefined;
  const saved = createAuthProvider({ state, onRedirect: (url) => (authorizationUrl = url) });
  // Ignore saved tokens so the login always asks Slack for fresh ones.
  const provider = { ...saved, tokens: () => undefined };

  await auth(provider, { serverUrl: SLACK_MCP_URL, scope: SCOPES });
  if (!authorizationUrl) throw new Error("Slack did not return an authorization URL");
  const code = await waitForCode(authorizationUrl, state);

  await auth(provider, { serverUrl: SLACK_MCP_URL, authorizationCode: code });
  console.log(`Saved the Slack login to ${tokenFile()}.`);
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
