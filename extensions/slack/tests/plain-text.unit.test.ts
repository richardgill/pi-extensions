import { expect, test as testCases } from "vitest";
import { markdownToPlainText } from "../src/plain-text";

testCases.each([
  [
    "bold, italic and strikethrough",
    "**Done**, __really__ *now* _ok_ ~~old~~",
    "Done, really now ok old",
  ],
  ["bold around a code span", "Edit **`src/api.ts`** first", "Edit src/api.ts first"],
  ["inline code stays literal", "Use `**kwargs` and `a_b_c`", "Use **kwargs and a_b_c"],
  [
    "snake_case, maths and globs",
    "my_var_name = 2 * 3 * 4 in *.ts",
    "my_var_name = 2 * 3 * 4 in *.ts",
  ],
  [
    "labelled link",
    "See [the PR](https://github.com/o/r/pull/1).",
    "See the PR (https://github.com/o/r/pull/1).",
  ],
  [
    "link labelled with its URL",
    "[github.com/o/r](https://github.com/o/r)",
    "https://github.com/o/r",
  ],
  ["autolink", "<https://example.com/a_b>", "https://example.com/a_b"],
  ["Slack mrkdwn link", "see <https://x.dev/pr/1|the PR>", "see the PR (https://x.dev/pr/1)"],
  ["raw URL with emphasis-like characters", "https://x.dev/_a_/*b*", "https://x.dev/_a_/*b*"],
  ["escaped punctuation", String.raw`2 \* 3 and \_not italic\_`, "2 * 3 and _not italic_"],
  ["headings", "## Summary\nAll good", "Summary\nAll good"],
  [
    "lists keep structure",
    "- one\n* two\n  + nested\n1. first\n2. second",
    "• one\n• two\n  • nested\n1. first\n2. second",
  ],
  [
    "fenced code keeps content and drops fences",
    "Run:\n```bash\necho **hi** \\\n  [x](y)\n```\nDone",
    "Run:\necho **hi** \\\n  [x](y)\nDone",
  ],
  ["one-line fenced code", "Run:\n```ls -la```\nDone", "Run:\nls -la\nDone"],
  ["table divider rows", "| a | b |\n| --- | :-: |\n| 1 | 2 |", "| a | b |\n| 1 | 2 |"],
  ["line breaks and blank lines", "first\n\nsecond\nthird", "first\n\nsecond\nthird"],
])("converts %s", (_name, markdown, expected) => {
  expect(markdownToPlainText(markdown)).toBe(expected);
});
