// Render Pi's Markdown as readable plain text: the Slack webhook posts text verbatim,
// auto-linking only raw URLs.

const FENCE = /^\s*(```|~~~)/;
const ONE_LINE_FENCE = /^\s*```(.*?)```\s*$/;
const TABLE_DIVIDER = /^\s*\|?(\s*:?-+:?\s*\|)+(\s*:?-+:?\s*)?$/;
const URL = /(https?:\/\/[^\s<>()]+)/;
// Escaped punctuation is parked in the Private Use Area so emphasis rules skip it.
const ESCAPE_OFFSET = 0xe000;

const protectEscapes = (text: string): string =>
  text.replace(/\\([!-/:-@[-`{-~])/g, (_, char: string) =>
    String.fromCharCode(ESCAPE_OFFSET + char.charCodeAt(0)),
  );

const restoreEscapes = (text: string): string =>
  text.replace(/[\ue000-\ue07f]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - ESCAPE_OFFSET),
  );

const formatLink = (label: string, url: string): string => {
  const text = label.trim();
  if (!text || text === url || text === url.replace(/^\w+:(\/\/)?/, "")) return url;
  return `${text} (${url})`;
};

const stripEmphasis = (text: string): string =>
  text
    .replace(/(^|\W)(\*\*|__)(?=\S)(.*?\S)\2(?!\w)/g, "$1$3")
    .replace(/~~(?=\S)(.*?\S)~~/g, "$1")
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w_])_(?=[^\s_])([^_]*?[^\s_])_(?![\w_])/g, "$1$2");

// Raw URLs are left untouched so underscores or asterisks in them survive.
const convertProse = (text: string): string => {
  const converted = protectEscapes(text)
    .replace(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_, label: string, url: string) =>
      formatLink(label, url),
    )
    // Slack mrkdwn links, which Pi may echo from prompts.
    .replace(/<((?:https?|mailto):[^|>\s]+)\|([^>]+)>/g, (_, url: string, label: string) =>
      formatLink(label, url),
    )
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .split(URL)
    .map((part, index) => (index % 2 ? part : stripEmphasis(part)))
    .join("");
  return restoreEscapes(converted);
};

// Code spans are parked while converting so their content stays literal.
const convertLine = (line: string): string | undefined => {
  if (TABLE_DIVIDER.test(line)) return undefined;
  const spans: string[] = [];
  const parked = line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^(\s*)[*+-]\s+/, "$1• ")
    .replace(/`([^`\n]+)`/g, (_, code: string) => `\ue100${spans.push(code) - 1}\ue101`);
  return convertProse(parked).replace(
    /\ue100(\d+)\ue101/g,
    (_, index: string) => spans[Number(index)],
  );
};

export const markdownToPlainText = (markdown: string): string => {
  let inFence = false;
  const lines = markdown.split("\n").flatMap((line) => {
    const oneLine = inFence ? undefined : ONE_LINE_FENCE.exec(line);
    if (oneLine) return [oneLine[1]];
    if (FENCE.test(line)) {
      inFence = !inFence;
      return [];
    }
    if (inFence) return [line];
    return convertLine(line) ?? [];
  });
  return lines.join("\n").trim();
};
