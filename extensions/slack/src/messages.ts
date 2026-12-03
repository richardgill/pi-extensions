// Parse the human-readable text returned by Slack MCP's slack_read_channel.
// Each message is a header, a "Message TS" line, then its body as "> " quoted lines.

export type SlackMessage = { ts: string; userId: string; text: string };

const HEADER = /^=== Message from .* \(([A-Z0-9]+)\) at .+ ===\s*$/;
const TS_LINE = /^Message TS: (\d+\.\d+)\s*$/;
const QUOTED = /^> ?(.*)$/;
// Slack MCP appends these after the body, as quoted lines.
const METADATA = [
  /^\*Sent using\* <@[A-Z0-9]+\|[^>]*>$/,
  /^Thread: \d+ repl(?:y|ies) \(latest: [^)]*\)$/,
  /^Reactions: .+ \(\d+\)$/,
];

const isMetadata = (line: string): boolean => METADATA.some((pattern) => pattern.test(line));

const trimMetadata = (lines: string[]): string[] =>
  lines.length && isMetadata(lines[lines.length - 1]) ? trimMetadata(lines.slice(0, -1)) : lines;

const parseBlock = (lines: string[]): SlackMessage | undefined => {
  const userId = HEADER.exec(lines[0])?.[1];
  const ts = lines.map((line) => TS_LINE.exec(line)?.[1]).find(Boolean);
  if (!userId || !ts) return undefined;
  const body = lines.flatMap((line) => QUOTED.exec(line)?.[1] ?? []);
  return { ts, userId, text: trimMetadata(body).join("\n").trim() };
};

// Slack timestamps are "<seconds>.<microseconds>", which do not compare correctly as floats.
export const compareTs = (a: string, b: string): number => {
  const [aSeconds, aMicros = ""] = a.split(".");
  const [bSeconds, bMicros = ""] = b.split(".");
  const seconds = Number(aSeconds) - Number(bSeconds);
  return seconds || Number(aMicros.padEnd(6, "0")) - Number(bMicros.padEnd(6, "0"));
};

export const parseMessages = (formatted: string): SlackMessage[] => {
  const blocks = formatted.split("\n").reduce<string[][]>((acc, line) => {
    if (HEADER.test(line)) acc.push([line]);
    else acc.at(-1)?.push(line);
    return acc;
  }, []);
  return blocks.flatMap((block) => parseBlock(block) ?? []).sort((a, b) => compareTs(a.ts, b.ts));
};
