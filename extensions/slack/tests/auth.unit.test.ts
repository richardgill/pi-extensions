import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createAuthProvider, tokenFile } from "../src/auth";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const tempEnv = async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-slack-auth-"));
  roots.push(root);
  return { XDG_STATE_HOME: root };
};

const tokens = { access_token: "xoxe-access", token_type: "Bearer", refresh_token: "xoxe-refresh" };

it("keeps tokens in an owner-only file across providers until invalidated", async () => {
  const env = await tempEnv();
  expect(createAuthProvider({ env }).tokens()).toBeUndefined();

  await createAuthProvider({ env }).saveTokens(tokens);
  expect((await stat(tokenFile(env))).mode & 0o777).toBe(0o600);
  expect(createAuthProvider({ env }).tokens()).toEqual(tokens);

  await createAuthProvider({ env }).invalidateCredentials?.("tokens");
  expect(createAuthProvider({ env }).tokens()).toBeUndefined();
});

it("asks for pi-slack-login instead of starting a browser login from the bridge", async () => {
  const provider = createAuthProvider({ env: await tempEnv() });
  expect(() => provider.redirectToAuthorization(new URL("https://slack.com/authorize"))).toThrow(
    "Slack login required: run pi-slack-login",
  );
});
