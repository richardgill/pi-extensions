// Telegram Bot API HTTP client.

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type ApiResponse<T> = {
  ok: boolean;
  result?: T;
  error_code?: number;
  parameters?: { retry_after?: number };
};

type Body = Record<string, unknown> | FormData;
type UnknownReason = "aborted" | "timeout" | "network" | "unconfirmed_response";
type AuditOutcome =
  | { outcome: "accepted"; messageId?: number }
  | { outcome: "rejected"; code: number }
  | { outcome: "unknown"; reason: UnknownReason; code?: number };
type AuditAttempt = {
  outcome: "attempted";
  text?: string;
  filename?: string;
  action?: string;
  targetMessageId?: number;
};
type AuditEntry = (AuditAttempt | AuditOutcome) & {
  method: string;
  correlationId: string;
  timestamp: string;
  attempt: number;
};
type AuditWriter = (entry: AuditEntry) => Promise<void>;

const MAX_MESSAGE_LENGTH = 32768;
const MAX_PLAIN_TEXT_LENGTH = 4096;

const splitMarkdown = (markdown: string): string[] => {
  if (markdown.length <= MAX_MESSAGE_LENGTH) return [markdown];
  const limit = MAX_MESSAGE_LENGTH;
  const boundary = [
    markdown.lastIndexOf("\n\n", limit - 2) + 2,
    markdown.lastIndexOf("\n", limit - 1) + 1,
    markdown.lastIndexOf(" ", limit - 1) + 1,
  ].find((offset) => offset >= limit / 2);
  const cut = boundary ?? (/[\uD800-\uDBFF]/u.test(markdown[limit - 1]) ? limit - 1 : limit);
  return [markdown.slice(0, cut), ...splitMarkdown(markdown.slice(cut))];
};

const maskToken = (token: string): string => "*".repeat(token.length);

const redactCredentials = (value: string, token: string): string => {
  const redacted = value.replace(
    /(https?:\/\/api\.telegram\.org\/(?:file\/)?bot)(\d+(?::|%3A)[\w-]+)/giu,
    (_, prefix: string, secret: string) => prefix + maskToken(secret),
  );
  if (!token) return redacted;
  const encoded = encodeURIComponent(token);
  return redacted.replaceAll(token, maskToken(token)).replaceAll(encoded, maskToken(encoded));
};

const limitPlainText = (text: string): string =>
  text.length > MAX_PLAIN_TEXT_LENGTH ? `${text.slice(0, MAX_PLAIN_TEXT_LENGTH - 1)}…` : text;

const messageId = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

const outboundMetadata = (method: string, body: Body, token: string, auditText?: string) => {
  if (body instanceof FormData) {
    const document = body.get("document");
    return document && typeof document !== "string"
      ? { filename: redactCredentials(document.name, token) }
      : {};
  }
  if (method === "sendChatAction") {
    return {
      action: typeof body.action === "string" ? redactCredentials(body.action, token) : undefined,
    };
  }

  const targetMessageId = messageId(body.message_id);
  if (method.startsWith("deleteMessage")) return { targetMessageId };
  const text = body.text ?? (body.rich_message as { markdown?: unknown } | undefined)?.markdown;
  return {
    targetMessageId,
    text: auditText ?? (typeof text === "string" ? redactCredentials(text, token) : undefined),
  };
};

const safeHttpCode = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;

const auditOutcome = (
  result: unknown,
  code: number | undefined,
  reason: UnknownReason,
): AuditOutcome => {
  if (result !== undefined) {
    const id = (result as { message_id?: unknown } | null)?.message_id;
    return { outcome: "accepted", messageId: messageId(id) };
  }
  if (code !== undefined && code >= 400 && code < 500) return { outcome: "rejected", code };
  return { outcome: "unknown", reason, code: code !== undefined && code >= 500 ? code : undefined };
};

const appendAudit = async (audit: AuditWriter, entry: AuditEntry): Promise<void> => {
  try {
    await audit(entry);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const suffix = typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? ` (${code})` : "";
    console.warn(
      `Telegram outbound audit write failed for outbound.jsonl: ${entry.method} ${entry.correlationId} attempt ${entry.attempt}${suffix}`,
    );
  }
};

const post = async <T>(request: typeof fetch, url: string, options: RequestInit) => {
  // Never surface fetch errors or raw responses: URLs can contain the token.
  try {
    const response = await request(url, options);
    const data = (await response.json().catch(() => undefined)) as ApiResponse<T> | undefined;
    return { status: response.status, data };
  } catch {
    return undefined;
  }
};

export const createApi = (token: string, request = fetch, audit?: AuditWriter) => {
  const root = "https://api.telegram.org";
  const baseUrl = `${root}/bot${token}/`;
  const fileBaseUrl = `${root}/file/bot${token}/`;

  const call = async <T>(
    method: string,
    body: Body,
    signal?: AbortSignal,
    auditText?: string,
  ): Promise<T> => {
    const payload = body instanceof FormData ? body : JSON.stringify(body);
    const correlationId =
      audit && /^(send|editMessage|deleteMessage)/.test(method) ? randomUUID() : undefined;
    const metadata = correlationId ? outboundMetadata(method, body, token, auditText) : undefined;

    for (const [index, backoff] of [500, 1500, undefined].entries()) {
      signal?.throwIfAborted();
      const entry = correlationId && { method, correlationId, attempt: index + 1 };
      if (audit && entry) {
        // Persist intent before dispatch so a crash doesn't erase all evidence of the send.
        await appendAudit(audit, {
          ...entry,
          ...metadata,
          timestamp: new Date().toISOString(),
          outcome: "attempted",
        });
        signal?.throwIfAborted();
      }
      const timeout = AbortSignal.timeout(40_000);
      const options = {
        method: "POST",
        body: payload,
        headers: typeof payload === "string" ? { "content-type": "application/json" } : undefined,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      };
      const result = await post<T>(request, baseUrl + method, options);
      const aborted = signal?.aborted;
      const accepted = result?.data?.ok === true ? result.data.result : undefined;
      const code = safeHttpCode(result?.data?.error_code) ?? safeHttpCode(result?.status);
      if (audit && entry) {
        let reason: UnknownReason = result ? "unconfirmed_response" : "network";
        if (timeout.aborted) reason = "timeout";
        if (aborted) reason = "aborted";
        await appendAudit(audit, {
          ...entry,
          timestamp: new Date().toISOString(),
          ...auditOutcome(accepted, code, reason),
        });
      }
      if (aborted) signal.throwIfAborted();
      if (accepted !== undefined) return accepted;
      if (backoff === undefined || (code !== undefined && code < 500 && code !== 429)) {
        throw new Error(`Telegram ${method} failed${code ? ` (HTTP ${code})` : ""}`);
      }
      const retryAfter = result?.data?.parameters?.retry_after ?? 0;
      await delay(Math.max(backoff, Math.min(retryAfter * 1000, 60_000)), undefined, { signal });
    }
    throw new Error(`Telegram ${method} failed`);
  };

  const download = async (fileId: string, name: string, signal: AbortSignal): Promise<string> => {
    const { file_path: filePath } = await call<{ file_path?: string }>(
      "getFile",
      { file_id: fileId },
      signal,
    );
    if (!filePath) throw new Error("Telegram did not return a file path");
    const bytes = await request(fileBaseUrl + filePath, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    })
      .then(async (response) => (response.ok ? response.arrayBuffer() : undefined))
      .catch(() => undefined);
    signal.throwIfAborted();
    if (!bytes) throw new Error("Telegram file download failed");

    // A private directory per file keeps the name as sent, without collisions.
    const filename = name.replace(/[\p{Cc}<>:"/\\|?*]+/gu, "_");
    const target = join(
      await mkdtemp(join(tmpdir(), "pi-telegram-")),
      /^\.{0,2}$/.test(filename) ? "attachment" : filename,
    );
    await writeFile(target, Buffer.from(bytes), { mode: 0o600 });
    return target;
  };

  const sendText = async (
    chatId: number,
    markdown: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    // Mask before splitting, but use the original chunk boundaries and payload.
    const safeText = audit ? redactCredentials(markdown, token) : undefined;
    let start = 0;
    for (const chunk of splitMarkdown(markdown)) {
      const end = start + chunk.length;
      await call(
        "sendRichMessage",
        { chat_id: chatId, rich_message: { markdown: chunk } },
        signal,
        safeText?.slice(start, end),
      );
      start = end;
    }
  };

  // No parse_mode: text is shown literally, and Telegram still links URLs.
  const sendPlainText = async (chatId: number, text: string, signal?: AbortSignal) => {
    const safeText = audit ? limitPlainText(redactCredentials(text, token)) : undefined;
    await call(
      "sendMessage",
      { chat_id: chatId, text: limitPlainText(text), link_preview_options: { is_disabled: true } },
      signal,
      safeText,
    );
  };

  const sendAttachment = async (
    chatId: number,
    path: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("document", new Blob([await readFile(path, { signal })]), basename(path));
    await call("sendDocument", form, signal);
  };

  return { call, download, sendText, sendPlainText, sendAttachment };
};

export type TelegramApi = ReturnType<typeof createApi>;
