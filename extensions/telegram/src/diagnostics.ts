import { appendFileSync, lstatSync, renameSync } from "node:fs";
import { join } from "node:path";

const MAX_LOG_BYTES = 1024 * 1024;

export type TypingOutcome = "succeeded" | "failed";
export type ReplyOutcome = "sent" | "no_reply" | "failed";

type Diagnostic =
  | { event: "session_start" }
  | { event: "invalid_delegate_event" }
  | {
      event: "delegate_lifecycle";
      phase: "started" | "finished";
      childSessionId: string;
      decision: "accepted" | "ignored" | "matched" | "unmatched";
      reason?: "duplicate" | "no_active_run" | "session_aborted";
      runId?: number;
    }
  | { event: "delegate_expired"; childSessionId: string; runId: number }
  | {
      event: "reply_handoff";
      runId: number;
      reply: ReplyOutcome;
      delegateRegistered: boolean;
      delegateTyping: boolean;
    }
  | { event: "typing_api"; outcome: TypingOutcome };

export type LogDiagnostic = (entry: Diagnostic) => void;

// Pi session IDs do not allow colons, which also keeps token-shaped values out of the log.
const safeId = (id: string): string =>
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/.test(id) ? id : "[invalid ID]";

export const createDiagnostics = (stateDir: string, sessionId: string): LogDiagnostic => {
  const path = join(stateDir, "typing.jsonl");
  return (entry) => {
    try {
      const fields =
        entry.event === "delegate_lifecycle" || entry.event === "delegate_expired"
          ? { ...entry, childSessionId: safeId(entry.childSessionId) }
          : entry;
      const line =
        JSON.stringify({
          time: new Date().toISOString(),
          pid: process.pid,
          sessionId: safeId(sessionId),
          ...fields,
        }) + "\n";
      const bytes = Buffer.byteLength(line);
      const stats = lstatSync(path, { throwIfNoEntry: false });
      if (stats && (!stats.isFile() || (stats.mode & 0o777) !== 0o600)) return;
      if (stats && stats.size + bytes > MAX_LOG_BYTES) renameSync(path, `${path}.1`);
      appendFileSync(path, line, { mode: 0o600 });
    } catch {
      // Diagnostics must not interrupt Telegram, even when the state directory is unwritable.
    }
  };
};
