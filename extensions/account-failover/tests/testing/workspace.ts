import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const testingDir = import.meta.dirname;
const piBin = path.resolve(testingDir, "../../../../node_modules/.bin/pi");
const extensions = [
  // The guard must load first so it wraps fetch before anything else can use it.
  path.join(testingDir, "network-guard.ts"),
  path.join(testingDir, "compact-command.ts"),
  path.join(testingDir, "status-entry.ts"),
  path.resolve(testingDir, "../../src/index.ts"),
];
const FAR_FUTURE = Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;

export const MODEL_ID = "gpt-6.3-astra";
export const tokenFor = (slot: string) => `token-${slot}`;

type WorkspaceOptions = {
  baseUrl: string;
  slots: string[];
  loggedIn: string[];
  // Extra models.json settings for the `openai` provider.
  openaiConfig?: Record<string, unknown>;
  settings?: Record<string, unknown>;
};

type RunOptions = { prompts: string[]; env?: Record<string, string> };

export type SessionEntry = { type: string } & Record<string, unknown>;

const writeJson = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2), "utf8");

// Native ChatGPT grant shape, expiring far in the future so Pi never refreshes it.
const fakeCredential = (slot: string) => ({
  type: "oauth",
  access: tokenFor(slot),
  refresh: `refresh-${slot}`,
  expires: FAR_FUTURE,
  clientId: "test-client",
  scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"],
});

// Strip real credentials from the child environment; tests add fake ones explicitly.
const isolatedEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/API_KEY|TOKEN|SECRET/i.test(name)),
  );

export const createWorkspace = ({
  baseUrl,
  slots,
  loggedIn,
  openaiConfig,
  settings,
}: WorkspaceOptions) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-account-failover-e2e-"));
  const agentDir = path.join(root, "agent");
  const projectDir = path.join(root, "project");
  const networkLog = path.join(root, "network.jsonl");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  writeJson(path.join(agentDir, "account-failover.jsonc"), { slots });
  writeJson(path.join(agentDir, "models.json"), {
    providers: { openai: { baseUrl, ...openaiConfig } },
  });
  writeJson(
    path.join(agentDir, "auth.json"),
    Object.fromEntries(loggedIn.map((slot) => [slot, fakeCredential(slot)])),
  );
  writeJson(path.join(agentDir, "settings.json"), {
    // A model switch would reset thinking to this default; failover must keep the CLI's "high".
    defaultThinkingLevel: "medium",
    retry: { maxRetries: 1, baseDelayMs: 1 },
    ...settings,
  });

  const run = ({ prompts, env }: RunOptions) =>
    runPi({
      cwd: projectDir,
      args: ["--model", `openai/${MODEL_ID}`, "--thinking", "high", "-p", ...prompts],
      env: {
        ...isolatedEnv(),
        PI_CODING_AGENT_DIR: agentDir,
        PI_EXTENSION_CONFIG_DIR: agentDir,
        PI_TEST_NETWORK_LOG: networkLog,
        ...env,
      },
    });

  return {
    run,
    sessionEntries: () => readSessionEntries(path.join(agentDir, "sessions")),
    networkRequests: () => readJsonLines<{ hostname: string; blocked: boolean }>(networkLog),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

const readJsonLines = <T>(file: string): T[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
};

const readSessionEntries = (sessionsDir: string): SessionEntry[] =>
  existsSync(sessionsDir)
    ? readdirSync(sessionsDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .flatMap((entry) => readJsonLines<SessionEntry>(path.join(entry.parentPath, entry.name)))
    : [];

type RunPiOptions = { cwd: string; args: string[]; env: NodeJS.ProcessEnv };
type RunResult = { stdout: string; stderr: string; code: number | null };

const runPi = ({ cwd, args, env }: RunPiOptions): Promise<RunResult> => {
  const fullArgs = [
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--offline",
    ...extensions.flatMap((extension) => ["-e", extension]),
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(piBin, fullArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("pi timed out"));
    }, 45_000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, code });
    });
  });
};
