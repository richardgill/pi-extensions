import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfigOrDefault, templatedString } from "../src/index";

const testCases = it;

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalExtensionConfigDir = process.env.PI_EXTENSION_CONFIG_DIR;

const createTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-config-"));

const writeConfig = (folder: string, filename: string, content: string) => {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, filename), content, "utf8");
};

const restoreEnv = (name: string, value: string | undefined) => {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
};

afterEach(() => {
  restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
  restoreEnv("PI_EXTENSION_CONFIG_DIR", originalExtensionConfigDir);
});

describe("templatedString", () => {
  it("renders declared variables", () => {
    const folder = createTempDir();
    const schema = z.object({
      defaultTimeoutSeconds: z.number(),
      maxTimeoutSeconds: z.number(),
      prompt: templatedString({ variables: ["defaultTimeoutSeconds", "maxTimeoutSeconds"] }),
    });
    writeConfig(
      folder,
      "template.json",
      '{ "defaultTimeoutSeconds": 10, "maxTimeoutSeconds": 20, "prompt": "default {{ defaultTimeoutSeconds }}s, max {{maxTimeoutSeconds}}s" }',
    );

    expect(loadConfigOrDefault({ folder, filename: "template.json", schema })).toEqual({
      defaultTimeoutSeconds: 10,
      maxTimeoutSeconds: 20,
      prompt: "default 10s, max 20s",
    });
  });

  it("rejects undeclared variables", () => {
    const folder = createTempDir();
    const schema = z.object({ prompt: templatedString({ variables: ["maxTimeoutSeconds"] }) });
    writeConfig(folder, "unknown-template.json", '{ "prompt": "max {{timeoutMax}}s" }');

    expect(() =>
      loadConfigOrDefault({ folder, filename: "unknown-template.json", schema }),
    ).toThrow('config.prompt uses unknown template variable "timeoutMax"');
  });

  it("rejects missing variables by default", () => {
    const folder = createTempDir();
    const schema = z.object({ prompt: templatedString({ variables: ["maxTimeoutSeconds"] }) });
    writeConfig(folder, "missing-template.json", '{ "prompt": "max {{maxTimeoutSeconds}}s" }');

    expect(() =>
      loadConfigOrDefault({ folder, filename: "missing-template.json", schema }),
    ).toThrow('config.prompt uses missing template variable "maxTimeoutSeconds"');
  });

  it("keeps missing variables when configured", () => {
    const folder = createTempDir();
    const schema = z.object({
      prompt: templatedString({ missing: "keep", variables: ["maxTimeoutSeconds"] }),
    });
    writeConfig(folder, "keep-template.json", '{ "prompt": "max {{maxTimeoutSeconds}}s" }');

    expect(loadConfigOrDefault({ folder, filename: "keep-template.json", schema })).toEqual({
      prompt: "max {{maxTimeoutSeconds}}s",
    });
  });

  it("rejects malformed templates", () => {
    const folder = createTempDir();
    const schema = z.object({ prompt: templatedString({ variables: ["maxTimeoutSeconds"] }) });
    writeConfig(folder, "malformed-template.json", '{ "prompt": "max {{maxTimeoutSeconds}s" }');

    expect(() =>
      loadConfigOrDefault({ folder, filename: "malformed-template.json", schema }),
    ).toThrow('config.prompt has unclosed template open "{{"');
  });

  it("rejects triple-brace templates", () => {
    const folder = createTempDir();
    const schema = z.object({ prompt: templatedString({ variables: ["maxTimeoutSeconds"] }) });
    writeConfig(folder, "triple-template.json", '{ "prompt": "max {{{maxTimeoutSeconds}}}" }');

    expect(() => loadConfigOrDefault({ folder, filename: "triple-template.json", schema })).toThrow(
      "config.prompt has a malformed template variable",
    );
  });

  it("rejects unsupported variable value types", () => {
    const folder = createTempDir();
    const schema = z.object({
      limits: z.object({ max: z.number() }),
      prompt: templatedString({ variables: ["limits"] }),
    });
    writeConfig(
      folder,
      "object-template.json",
      '{ "limits": { "max": 20 }, "prompt": "limits {{limits}}" }',
    );

    expect(() => loadConfigOrDefault({ folder, filename: "object-template.json", schema })).toThrow(
      'config.prompt uses unsupported template value "limits"',
    );
  });

  it("renders templated strings inside arrays", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.string(),
      prompts: z.array(templatedString({ variables: ["value"] })),
    });
    writeConfig(folder, "array-template.json", '{ "value": "ok", "prompts": ["{{value}}"] }');

    expect(loadConfigOrDefault({ folder, filename: "array-template.json", schema })).toEqual({
      value: "ok",
      prompts: ["ok"],
    });
  });

  it("renders templated strings inside records and unions", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.string(),
      snippets: z.record(
        z.string(),
        z.union([templatedString({ variables: ["value"] }), z.literal(false)]),
      ),
    });
    writeConfig(
      folder,
      "record-union-template.json",
      '{ "value": "ok", "snippets": { "tool": "{{value}}", "hidden": false } }',
    );

    expect(
      loadConfigOrDefault({
        folder,
        filename: "record-union-template.json",
        schema,
      }),
    ).toEqual({ value: "ok", snippets: { tool: "ok", hidden: false } });
  });

  it("renders templated strings inside arrays wrapped in unions", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.string(),
      prompts: z.union([z.array(templatedString({ variables: ["value"] })), z.literal(false)]),
    });
    writeConfig(folder, "array-union-template.json", '{ "value": "ok", "prompts": ["{{value}}"] }');

    expect(loadConfigOrDefault({ folder, filename: "array-union-template.json", schema })).toEqual({
      value: "ok",
      prompts: ["ok"],
    });
  });
});

describe("templatedString with runtimeVariables", () => {
  const schema = z.object({
    maxChars: z.number().default(40),
    messages: z.string().optional(),
    prompt: templatedString({ runtimeVariables: ["maxChars", "messages"] }).prefault(
      "At most {{maxChars}}: {{ messages }}",
    ),
  });

  const load = (content: string) => {
    const folder = createTempDir();
    writeConfig(folder, "runtime-template.json", content);
    return loadConfigOrDefault({ folder, filename: "runtime-template.json", schema });
  };

  it("parses into a function rendered with runtime values only", () => {
    const config = load('{ "maxChars": 30, "messages": "from config" }');

    expect(config.prompt.template).toBe("At most {{maxChars}}: {{ messages }}");
    expect(config.prompt({ maxChars: config.maxChars, messages: "hi" })).toBe("At most 30: hi");
  });

  it("inserts runtime values verbatim", () => {
    expect(load("{}").prompt({ maxChars: 1, messages: '{"a":{"b":"{{maxChars}}"}}' })).toBe(
      'At most 1: {"a":{"b":"{{maxChars}}"}}',
    );
  });

  it("throws when a runtime value is missing", () => {
    const prompt = templatedString({ runtimeVariables: ["name"] }).parse("hi {{name}}");

    expect(() => prompt({ name: undefined })).toThrow(
      'template uses missing template variable "name"',
    );
  });

  it("keeps missing runtime values when configured", () => {
    const prompt = templatedString({ runtimeVariables: ["name"], missing: "keep" }).parse(
      "hi {{ name }}",
    );

    expect(prompt({ name: undefined })).toBe("hi {{ name }}");
  });

  testCases.each([
    {
      label: "unknown variables",
      content: '{ "prompt": "{{other}}" }',
      error: 'config.prompt uses unknown template variable "other"',
    },
    {
      label: "malformed templates",
      content: '{ "prompt": "{{messages}" }',
      error: 'config.prompt has unclosed template open "{{"',
    },
  ])("rejects $label on load with the field path", ({ content, error }) => {
    expect(() => load(content)).toThrow(error);
  });

  testCases.each([
    {
      label: "wrapped in prefault",
      schema: z.object({
        prompt: z
          .union([templatedString({ runtimeVariables: ["a"] }), z.literal(false)])
          .prefault("{{a}}"),
      }),
      content: '{ "prompt": "{{b}}" }',
    },
    {
      label: "in a prefaulted array",
      schema: z.object({
        prompts: z.array(templatedString({ runtimeVariables: ["a"] })).prefault([]),
      }),
      content: '{ "prompts": ["{{b}}"] }',
    },
  ])("checks runtime templates on load when $label", ({ schema: wrappedSchema, content }) => {
    const folder = createTempDir();
    writeConfig(folder, "wrapped-template.json", content);

    expect(() =>
      loadConfigOrDefault({ folder, filename: "wrapped-template.json", schema: wrappedSchema }),
    ).toThrow(/config\.prompts?(\.0)? uses unknown template variable "b"/);
  });

  testCases.each([
    {
      label: "an unknown variable",
      value: "{{other}}",
      error: 'unknown template variable "other"',
    },
    { label: "a base schema failure", value: "  ", error: "Too small" },
  ])("aborts on $label so enclosing checks never see the text", ({ value, error }) => {
    const listSchema = z
      .array(templatedString({ runtimeVariables: ["a"], schema: z.string().trim().min(1) }))
      .refine((templates) => templates.every((template) => template.template.length > 0));
    const result = listSchema.safeParse([value]);

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message).join()).toContain(error);
  });

  it("applies the base schema to the template text", () => {
    const prompt = templatedString({ runtimeVariables: ["name"], schema: z.string().trim() });

    expect(prompt.parse("  hi {{name}}  ")({ name: "Ann" })).toBe("hi Ann");
  });
});

describe("loadConfigOrDefault", () => {
  it("loads JSONC and returns the schema output type", () => {
    const folder = createTempDir();
    const schema = z.object({ enabled: z.boolean(), names: z.array(z.string()) });
    writeConfig(
      folder,
      "example.json",
      '{\n  // comment\n  "enabled": true,\n  "names": ["a", "b"],\n}\n',
    );

    const config = loadConfigOrDefault({ folder, filename: "example.json", schema });

    expect(config).toEqual({ enabled: true, names: ["a", "b"] });
  });

  it("defaults to the pi agent folder", () => {
    const folder = createTempDir();
    delete process.env.PI_EXTENSION_CONFIG_DIR;
    process.env.PI_CODING_AGENT_DIR = folder;
    const schema = z.object({ value: z.string() });
    writeConfig(folder, "default.json", '{ "value": "from-agent-dir" }');

    expect(loadConfigOrDefault({ filename: "default.json", schema })).toEqual({
      value: "from-agent-dir",
    });
  });

  it("resolves explicit folder over extension config env over pi agent folder", () => {
    const explicitFolder = createTempDir();
    const extensionFolder = createTempDir();
    const agentFolder = createTempDir();
    const filename = "precedence.json";
    const schema = z.object({ value: z.string() });
    process.env.PI_EXTENSION_CONFIG_DIR = extensionFolder;
    process.env.PI_CODING_AGENT_DIR = agentFolder;
    writeConfig(agentFolder, filename, '{ "value": "agent" }');
    writeConfig(extensionFolder, filename, '{ "value": "extension" }');
    writeConfig(explicitFolder, filename, '{ "value": "explicit" }');

    expect(loadConfigOrDefault({ filename, schema })).toEqual({ value: "extension" });
    expect(loadConfigOrDefault({ folder: explicitFolder, filename, schema })).toEqual({
      value: "explicit",
    });
  });

  it("throws with the config path for invalid JSONC", () => {
    const folder = createTempDir();
    const schema = z.object({ value: z.string() });
    writeConfig(folder, "broken.json", '{ "value": }');

    expect(() => loadConfigOrDefault({ folder, filename: "broken.json", schema })).toThrow(
      /Invalid JSONC .*broken\.json:1:/,
    );
  });

  it("throws with the config path for schema errors", () => {
    const folder = createTempDir();
    const schema = z.object({ value: z.string() });
    writeConfig(folder, "invalid.json", '{ "value": 123 }');

    expect(() => loadConfigOrDefault({ folder, filename: "invalid.json", schema })).toThrow(
      /Invalid config .*invalid\.json/,
    );
  });

  it("uses schema defaults when optional config is missing", () => {
    const folder = createTempDir();
    const schema = z.object({ value: z.string().default("fallback") });

    expect(loadConfigOrDefault({ folder, filename: "missing.json", schema })).toEqual({
      value: "fallback",
    });
  });

  it("merges schema defaults with partial optional config", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.string().default("fallback"),
      nested: z.object({ count: z.number().default(1) }).default({ count: 1 }),
    });
    writeConfig(folder, "partial.json", '{ "nested": { "count": 2 } }');

    expect(loadConfigOrDefault({ folder, filename: "partial.json", schema })).toEqual({
      value: "fallback",
      nested: { count: 2 },
    });
  });

  it("renders templated string fields after applying schema defaults", () => {
    const folder = createTempDir();
    const schema = z.object({
      defaultTimeoutSeconds: z.number().default(10),
      maxTimeoutSeconds: z.number().default(60),
      prompt: templatedString({
        variables: ["defaultTimeoutSeconds", "maxTimeoutSeconds"],
      }).default("default {{defaultTimeoutSeconds}}s, max {{ maxTimeoutSeconds }}s"),
    });
    writeConfig(folder, "template.json", '{ "maxTimeoutSeconds": 20 }');

    expect(
      loadConfigOrDefault({ folder, filename: "template.json", schema, renderTemplates: true }),
    ).toEqual({
      defaultTimeoutSeconds: 10,
      maxTimeoutSeconds: 20,
      prompt: "default 10s, max 20s",
    });
  });

  it("renders templated string fields by default", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.number(),
      prompt: templatedString({ variables: ["value"] }),
    });
    writeConfig(folder, "template-default.json", '{ "value": 2, "prompt": "value {{value}}" }');

    expect(
      loadConfigOrDefault({
        folder,
        filename: "template-default.json",
        schema,
      }),
    ).toEqual({ value: 2, prompt: "value 2" });
  });

  it("does not render templated string fields when disabled", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.number(),
      prompt: templatedString({ variables: ["value"] }),
    });
    writeConfig(folder, "template-disabled.json", '{ "value": 2, "prompt": "value {{value}}" }');

    expect(
      loadConfigOrDefault({
        folder,
        filename: "template-disabled.json",
        schema,
        renderTemplates: false,
      }),
    ).toEqual({ value: 2, prompt: "value {{value}}" });
  });

  it("renders optional templated string fields", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.number(),
      prompt: templatedString({ variables: ["value"] }).optional(),
    });
    writeConfig(folder, "optional-template.json", '{ "value": 2, "prompt": "value {{value}}" }');

    expect(
      loadConfigOrDefault({
        folder,
        filename: "optional-template.json",
        schema,
        renderTemplates: true,
      }),
    ).toEqual({ value: 2, prompt: "value 2" });
  });

  it("validates rendered template output", () => {
    const folder = createTempDir();
    const schema = z.object({
      value: z.string(),
      prompt: templatedString({ variables: ["value"] }).min(6),
    });
    writeConfig(
      folder,
      "invalid-rendered-template.json",
      '{ "value": "x", "prompt": "{{value}}" }',
    );

    expect(() =>
      loadConfigOrDefault({
        folder,
        filename: "invalid-rendered-template.json",
        schema,
      }),
    ).toThrow(/Invalid config .*invalid-rendered-template\.json/);
  });

  it("does not run schema transforms twice when rendering templates", () => {
    const folder = createTempDir();
    let transformCount = 0;
    const schema = z.object({
      value: z.string().transform((value) => {
        transformCount += 1;
        return value;
      }),
      prompt: templatedString({ variables: ["value"] }),
    });
    writeConfig(folder, "transform-template.json", '{ "value": "x", "prompt": "{{value}}" }');

    expect(
      loadConfigOrDefault({
        folder,
        filename: "transform-template.json",
        schema,
      }),
    ).toEqual({ value: "x", prompt: "x" });
    expect(transformCount).toBe(1);
  });
});
