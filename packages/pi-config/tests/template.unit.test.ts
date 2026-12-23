import { describe, expect, it } from "vitest";
import {
  checkTemplate,
  renderTemplate,
  templateVariables,
  type TemplateOptions,
} from "../src/template";

const options: TemplateOptions = { variables: ["name", "count", "flag"], fieldPath: "prompt" };

const testCases = it;

describe("renderTemplate", () => {
  testCases.each([
    { label: "strings", template: "hi {{name}}", values: { name: "Ann" }, expected: "hi Ann" },
    { label: "numbers", template: "{{count}}", values: { count: 3 }, expected: "3" },
    { label: "booleans", template: "{{flag}}", values: { flag: false }, expected: "false" },
    { label: "spaced variables", template: "{{ name }}", values: { name: "Ann" }, expected: "Ann" },
    { label: "unused values", template: "plain", values: { name: "Ann" }, expected: "plain" },
    {
      label: "values containing braces verbatim",
      template: "{{name}}",
      values: { name: '{"a":{"b":"{{count}}"}}' },
      expected: '{"a":{"b":"{{count}}"}}',
    },
    {
      label: "missing variables when kept",
      template: "{{name}} {{ count }}",
      values: { name: "Ann", count: undefined },
      missing: "keep" as const,
      expected: "Ann {{ count }}",
    },
  ])("renders $label", ({ template, values, missing, expected }) => {
    expect(renderTemplate(template, values, { ...options, missing })).toBe(expected);
  });

  testCases.each([
    { label: "absent", values: {} },
    { label: "undefined", values: { name: undefined } },
  ])("throws for $label values by default", ({ values }) => {
    expect(() => renderTemplate("{{name}}", values, options)).toThrow(
      'prompt uses missing template variable "name"',
    );
  });

  it("rejects unsupported runtime values", () => {
    const values = { name: { nested: true } } as unknown as Record<string, string>;

    expect(() => renderTemplate("{{name}}", values, options)).toThrow(
      'prompt uses unsupported template value "name"',
    );
  });
});

describe("checkTemplate", () => {
  testCases.each([
    { label: "plain text", template: "no variables" },
    { label: "declared variables", template: "{{name}} has {{ count }}" },
    { label: "single braces", template: '{ "json": true }' },
  ])("accepts $label", ({ template }) => {
    expect(() => checkTemplate(template, options)).not.toThrow();
  });

  testCases.each([
    {
      label: "unknown variables",
      template: "{{other}}",
      error: 'prompt uses unknown template variable "other". Allowed: name, count, flag',
    },
    {
      label: "unclosed opens",
      template: "{{name}",
      error: 'prompt has unclosed template open "{{"',
    },
    {
      label: "unopened closes",
      template: "name}}",
      error: 'prompt has unopened template close "}}"',
    },
    { label: "empty variables", template: "{{ }}", error: "prompt has an empty template variable" },
    {
      label: "triple braces",
      template: "{{{name}}}",
      error: "prompt has a malformed template variable",
    },
  ])("rejects $label", ({ template, error }) => {
    expect(() => checkTemplate(template, options)).toThrow(error);
  });

  it("defaults the error field path to template", () => {
    expect(() => checkTemplate("{{other}}", { variables: [] })).toThrow(
      'template uses unknown template variable "other"',
    );
  });
});

describe("templateVariables", () => {
  testCases.each([
    { label: "no variables", template: "plain", expected: [] },
    { label: "trimmed names in order", template: "{{ b }} {{a}}", expected: ["b", "a"] },
    { label: "repeats", template: "{{a}}{{ a }}", expected: ["a", "a"] },
  ])("lists $label", ({ template, expected }) => {
    expect(templateVariables(template)).toEqual(expected);
  });
});
