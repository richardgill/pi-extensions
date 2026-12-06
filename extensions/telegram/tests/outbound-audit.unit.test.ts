import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, test as testCases, vi } from "vitest";
import { createApi } from "../src/api";
import { createOutboundAudit } from "../src/state";

const token = "123:private-bot-token";
const botUrl = `https://api.telegram.org/bot${token}/sendMessage`;
const methodOf = (url: Parameters<typeof fetch>[0]) =>
  new URL(url instanceof Request ? url.url : url).pathname.split("/").at(-1);
const ok = (result: unknown) => Response.json({ ok: true, result });
const rejected = (code: number) =>
  Response.json({ ok: false, error_code: code, description: botUrl }, { status: code });

let root: string;
let log: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-telegram-audit-"));
  log = join(root, "pi-telegram", "outbound.jsonl");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const client = (request: typeof fetch) =>
  createApi(token, request, createOutboundAudit({ XDG_STATE_HOME: root }));

const readAudit = async () => {
  const raw = await readFile(log, "utf8");
  const entries = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { outcome: string; correlationId: string });
  return {
    raw,
    entries,
    attempts: entries.filter(({ outcome }) => outcome === "attempted"),
    results: entries.filter(({ outcome }) => outcome !== "attempted"),
  };
};

it("appends private audit records across client restarts, without polling, downloads or secrets", async () => {
  const request: typeof fetch = async (url) => {
    const method = methodOf(url);
    if (method === "getUpdates") return ok([]);
    if (method === "getFile") return ok({ file_path: "file-from-telegram" });
    if (method === "file-from-telegram") return new Response("downloaded bytes");
    if (method === "sendChatAction" || method === "deleteMessage") return ok(true);
    return ok({ message_id: method === "sendDocument" ? 92 : 91, rawResponse: botUrl });
  };
  const api = client(request);
  await api.call("getUpdates", {});
  const downloaded = await api.download("file-id", "received.txt", new AbortController().signal);
  await rm(join(downloaded, ".."), { recursive: true });
  await expect(stat(log)).rejects.toMatchObject({ code: "ENOENT" });

  await api.sendPlainText(42, `Digest\n${botUrl}\n${encodeURIComponent(token)}`);
  await api.sendText(42, "**Rich reply**\n\nSecond paragraph");
  const attachment = join(root, "report.pdf");
  await writeFile(attachment, "attachment bytes");
  await api.sendAttachment(42, attachment);

  const restarted = client(request);
  await restarted.call("sendChatAction", { chat_id: 42, action: "typing", text: "omit this" });
  await restarted.call("editMessageText", { message_id: 91, text: "Updated" });
  await restarted.call("deleteMessage", { message_id: 91 });

  const { raw, entries, attempts, results } = await readAudit();
  expect(attempts).toEqual([
    expect.objectContaining({
      method: "sendMessage",
      text: `Digest\nhttps://api.telegram.org/bot${"*".repeat(token.length)}/sendMessage\n${"*".repeat(encodeURIComponent(token).length)}`,
    }),
    expect.objectContaining({
      method: "sendRichMessage",
      text: "**Rich reply**\n\nSecond paragraph",
    }),
    expect.objectContaining({ method: "sendDocument", filename: "report.pdf" }),
    expect.objectContaining({ method: "sendChatAction", action: "typing" }),
    expect.objectContaining({ method: "editMessageText", targetMessageId: 91, text: "Updated" }),
    expect.objectContaining({ method: "deleteMessage", targetMessageId: 91 }),
  ]);
  const correlations = attempts.map(({ correlationId }) => correlationId);
  expect(new Set(correlations).size).toBe(attempts.length);
  const messageIds = [91, 91, 92, undefined, 91, undefined];
  expect(results).toEqual(
    messageIds.map((id, index) =>
      expect.objectContaining({
        outcome: "accepted",
        attempt: 1,
        correlationId: correlations[index],
        ...(id === undefined ? {} : { messageId: id }),
      }),
    ),
  );
  for (const entry of entries) {
    expect(entry).toMatchObject({
      correlationId: expect.any(String),
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
  }
  expect(raw).not.toMatch(
    /private-bot-token|rawResponse|attachment bytes|downloaded bytes|file-id|omit this|chat_id/,
  );
  expect((await stat(log)).mode & 0o777).toBe(0o600);
  expect((await stat(join(log, ".."))).mode & 0o777).toBe(0o700);
});

it("masks credentials that cross rich chunk or plain truncation boundaries", async () => {
  const request = vi.fn<typeof fetch>(async () => ok({ message_id: 95 }));
  const api = client(request);
  const rich = "x".repeat(32766) + token;
  const plain = "y".repeat(4094) + token;
  await api.sendText(42, rich);
  await api.sendPlainText(42, plain);

  const { attempts } = await readAudit();
  expect(attempts).toEqual([
    expect.objectContaining({ text: "x".repeat(32766) + "**" }),
    expect.objectContaining({ text: "*".repeat(token.length - 2) }),
    expect.objectContaining({ text: "y".repeat(4094) + "*…" }),
  ]);
  const bodies = request.mock.calls.map(([, options]) => {
    if (typeof options?.body !== "string") throw new Error("Expected a JSON request body");
    return JSON.parse(options.body);
  });
  expect(bodies).toEqual([
    expect.objectContaining({ rich_message: { markdown: rich.slice(0, 32768) } }),
    expect.objectContaining({ rich_message: { markdown: rich.slice(32768) } }),
    expect.objectContaining({ text: plain.slice(0, 4095) + "…" }),
  ]);
});

it("records Telegram rejection with its code, without its response description", async () => {
  let outcomesAtDispatch: string[] = [];
  const request = vi.fn(async () => {
    outcomesAtDispatch = (await readAudit()).entries.map(({ outcome }) => outcome);
    return rejected(403);
  });
  await expect(client(request).sendPlainText(42, "Denied note")).rejects.toThrow("HTTP 403");
  expect(request).toHaveBeenCalledTimes(1);
  expect(outcomesAtDispatch).toEqual(["attempted"]);
  const { raw, entries } = await readAudit();
  expect(entries).toEqual([
    expect.objectContaining({ outcome: "attempted", text: "Denied note" }),
    expect.objectContaining({ outcome: "rejected", code: 403 }),
  ]);
  expect(raw).not.toContain(botUrl);
});

testCases.each(["network", "timeout", "unconfirmed_response"] as const)(
  "links a retry to its unknown %s outcome without logging transport details",
  async (reason) => {
    const timeout = new AbortController();
    if (reason === "timeout") vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
    const request = vi
      .fn(async () => ok({ message_id: 93 }))
      .mockImplementationOnce(async () => {
        if (reason === "unconfirmed_response") return new Response(botUrl, { status: 502 });
        if (reason === "timeout") timeout.abort(new Error(botUrl));
        throw new Error(botUrl);
      });
    await client(request).sendPlainText(42, "Retried note");

    expect(request).toHaveBeenCalledTimes(2);
    const { raw, attempts, results } = await readAudit();
    const { correlationId } = attempts[0];
    expect(attempts).toEqual(
      [1, 2].map((attempt) =>
        expect.objectContaining({
          attempt,
          correlationId,
          text: "Retried note",
        }),
      ),
    );
    expect(results).toEqual([
      expect.objectContaining({
        outcome: "unknown",
        reason,
        attempt: 1,
        correlationId,
        ...(reason === "unconfirmed_response" ? { code: 502 } : {}),
      }),
      expect.objectContaining({
        outcome: "accepted",
        attempt: 2,
        messageId: 93,
        correlationId,
      }),
    ]);
    expect(raw).not.toContain(botUrl);
  },
);

it("logs abort after dispatch as unknown, but not a call cancelled before dispatch", async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => {
    controller.abort(new Error(botUrl));
    throw new Error(botUrl);
  });
  const api = client(request);
  await expect(api.sendPlainText(42, "Dispatched", controller.signal)).rejects.toThrow();
  await expect(api.sendPlainText(42, "Never dispatched", controller.signal)).rejects.toThrow();

  expect(request).toHaveBeenCalledTimes(1);
  const { raw, entries } = await readAudit();
  expect(entries).toEqual([
    expect.objectContaining({ outcome: "attempted", text: "Dispatched" }),
    expect.objectContaining({ outcome: "unknown", reason: "aborted" }),
  ]);
  expect(raw).not.toContain(botUrl);
});

it("keeps a confirmed delivery successful if cancellation arrives during the append", async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => ok({ message_id: 94 }));
  const audit = vi.fn(async ({ outcome }: { outcome: string }) => {
    if (outcome === "accepted") controller.abort();
  });
  const api = createApi(token, request, audit);

  await expect(api.sendPlainText(42, "Confirmed", controller.signal)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledTimes(2);
  expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "accepted" }));
});

testCases.each(["symlink", "public file"])(
  "warns about an unsafe %s without changing the file or resending the message",
  async (kind) => {
    await mkdir(join(log, ".."), { mode: 0o700 });
    const target = kind === "symlink" ? join(root, "target") : log;
    await writeFile(target, "untouched");
    await chmod(target, kind === "symlink" ? 0o600 : 0o644);
    if (kind === "symlink") await symlink(target, log);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const request = vi.fn(async () => ok({ message_id: 94 }));

    await expect(client(request).sendPlainText(42, "Still delivered")).resolves.toBeUndefined();

    expect(request).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      expect.stringContaining(
        "Telegram outbound audit write failed for outbound.jsonl: sendMessage",
      ),
    );
    expect(await readFile(target, "utf8")).toBe("untouched");
  },
);
