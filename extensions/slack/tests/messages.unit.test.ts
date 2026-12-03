import { expect, test as testCases } from "vitest";
import { compareTs, parseMessages } from "../src/messages";

// Captured from Slack MCP's slack_read_channel (detailed format), newest first.
const sample = [
  "Channel: #rg-notifications (C0CP34GHKUN)",
  "",
  "=== Message from Richard Gill <richard.gill@clickhouse.com> (U0CH632ED9D) at 2026-12-03 12:40:20 GMT === ",
  "Message TS: 1796301620.721079",
  "> para one",
  ">",
  "> > quoted",
  "> ```line1",
  "> line2```",
  "> *Sent using* <@U09JDL7M88N|Claude>",
  "> Thread: 1 replies (latest: 2026-12-03 12:39:28 GMT)",
  "> Reactions: eyes (1)",
  "",
  "=== Message from rg-notifications-workflow (B0CP8QXV9L4) at 2026-12-03 12:29:19 GMT === ",
  "Message TS: 1796300959.676079",
  "> Test from rg-devbox: link inside the text",
  "> <https://github.com/ClickHouse/control-plane/pulls>",
  "",
  "=== Message from Richard Gill <richard.gill@clickhouse.com> (U0CH632ED9D) at 2026-12-03 12:17:47 GMT === ",
  "Message TS: 1796300267.445739",
  "> <@U0CH632ED9D|Richard Gill> has joined the channel",
].join("\n");

testCases.each([
  [
    "a captured channel page, oldest first, without Slack MCP metadata",
    sample,
    [
      {
        ts: "1796300267.445739",
        userId: "U0CH632ED9D",
        text: "<@U0CH632ED9D|Richard Gill> has joined the channel",
      },
      {
        ts: "1796300959.676079",
        userId: "B0CP8QXV9L4",
        text: "Test from rg-devbox: link inside the text\n<https://github.com/ClickHouse/control-plane/pulls>",
      },
      {
        ts: "1796301620.721079",
        userId: "U0CH632ED9D",
        text: "para one\n\n> quoted\n```line1\nline2```",
      },
    ],
  ],
  ["an empty channel page", "Channel: #rg-notifications (C0CP34GHKUN)\n\n", []],
  [
    "metadata-like text that is not trailing",
    "=== Message from A (U1) at x === \nMessage TS: 1.000002\n> Reactions: eyes (1)\n> body",
    [{ ts: "1.000002", userId: "U1", text: "Reactions: eyes (1)\nbody" }],
  ],
  ["a header without a timestamp", "=== Message from A (U1) at x === \n> orphan body", []],
])("parses %s", (_name, formatted, expected) => {
  expect(parseMessages(formatted)).toEqual(expected);
});

testCases.each([
  ["1796300267.445739", "1796300959.676079", -1],
  ["1796300267.5", "1796300267.445739", 1],
  ["999.000001", "1000.000000", -1],
  ["1.000001", "1.000001", 0],
])("compares %s with %s", (a, b, sign) => {
  expect(Math.sign(compareTs(a, b))).toBe(sign);
});
