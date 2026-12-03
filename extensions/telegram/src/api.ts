// Telegram Bot API HTTP client.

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

export const createApi = (token: string, request = fetch) => {
  const root = "https://api.telegram.org";
  const baseUrl = `${root}/bot${token}/`;
  const fileBaseUrl = `${root}/file/bot${token}/`;

  const call = async <T>(
    method: string,
    body: Record<string, unknown> | FormData,
    signal?: AbortSignal,
  ): Promise<T> => {
    const payload = body instanceof FormData ? body : JSON.stringify(body);
    for (const backoff of [500, 1500, undefined]) {
      const timeout = AbortSignal.timeout(40_000);
      const options = {
        method: "POST",
        body: payload,
        headers: typeof payload === "string" ? { "content-type": "application/json" } : undefined,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      };
      // Never surface fetch errors or raw responses: URLs can contain the token.
      const result = await request(baseUrl + method, options)
        .then(async (response) => ({
          status: response.status,
          data: (await response.json().catch(() => undefined)) as ApiResponse<T> | undefined,
        }))
        .catch(() => undefined);
      signal?.throwIfAborted();
      if (result?.data?.ok && result.data.result !== undefined) return result.data.result;

      const code = result?.data?.error_code ?? result?.status;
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
    for (const chunk of splitMarkdown(markdown)) {
      await call("sendRichMessage", { chat_id: chatId, rich_message: { markdown: chunk } }, signal);
    }
  };

  // No parse_mode: text is shown literally, and Telegram still links URLs.
  const sendPlainText = async (chatId: number, text: string, signal?: AbortSignal) => {
    const limited =
      text.length > MAX_PLAIN_TEXT_LENGTH ? `${text.slice(0, MAX_PLAIN_TEXT_LENGTH - 1)}…` : text;
    await call(
      "sendMessage",
      { chat_id: chatId, text: limited, link_preview_options: { is_disabled: true } },
      signal,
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
