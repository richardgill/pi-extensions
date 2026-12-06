import { afterEach, expect, it, vi } from "vitest";
import { createApi } from "../src/api";
import { createTyping } from "../src/typing";

const rejectOnAbort = async (
  _method: string,
  _body: unknown,
  signal?: AbortSignal,
): Promise<never> =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("logs typing API outcome changes, counts timeouts, and skips intentional aborts", async () => {
  vi.useFakeTimers();
  const timeout = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
  const api = createApi("mock-only", vi.fn());
  const call = vi
    .spyOn(api, "call")
    .mockImplementationOnce(rejectOnAbort)
    .mockRejectedValueOnce(new Error("private error payload"))
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(rejectOnAbort);
  const log = vi.fn();
  const typing = createTyping(
    api,
    42,
    () => true,
    () => log,
  );

  typing.refresh();
  timeout.abort(new DOMException("Typing timed out", "TimeoutError"));
  await vi.advanceTimersByTimeAsync(0);
  expect(log.mock.calls).toEqual([[{ event: "typing_api", outcome: "failed" }]]);

  await vi.advanceTimersByTimeAsync(16_000);
  typing.stop();
  await vi.advanceTimersByTimeAsync(0);

  expect(call).toHaveBeenCalledTimes(5);
  expect(log.mock.calls).toEqual([
    [{ event: "typing_api", outcome: "failed" }],
    [{ event: "typing_api", outcome: "succeeded" }],
  ]);
});
