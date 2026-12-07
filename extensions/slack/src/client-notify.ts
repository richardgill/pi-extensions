import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Installed from nix-private; machines without it simply skip desktop notifications
const scriptPath = join(homedir(), "Scripts/client-notify");

const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// Best-effort notification on connected Rex Mac apps; never delays or fails the post
export const clientNotify = (title: string, text: string, clickUrl?: string): void => {
  if (!isExecutable(scriptPath)) return;
  const firstLine = text.trim().split("\n")[0]?.slice(0, 200) ?? "";
  const child = spawn(scriptPath, [title, firstLine, ...(clickUrl ? [clickUrl] : [])], {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => undefined);
  child.unref();
};
