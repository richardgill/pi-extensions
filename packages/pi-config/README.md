# pi-config

JSONC config loading helpers for Pi extensions.

## Usage

```ts
import { loadConfigOrDefault, templatedString } from "@richardgill/pi-config";
import { z } from "zod";

const schema = z.object({
  maxTimeoutSeconds: z.number().int().positive().default(60),
  prompt: templatedString({ variables: ["maxTimeoutSeconds"] }).default(
    "Max timeout is {{maxTimeoutSeconds}}s.",
  ),
});

export const config = loadConfigOrDefault({
  filename: "my-extension.jsonc",
  schema,
});
```

## User config files

By default, config files are loaded from `PI_EXTENSION_CONFIG_DIR` when set, otherwise Pi's agent directory, usually `~/.pi/agent`.

For the example above, the end user can create:

```jsonc
// ~/.pi/agent/my-extension.jsonc
{
  // JSONC comments and trailing commas are allowed.
  "maxTimeoutSeconds": 30,
  "prompt": "Use at most {{maxTimeoutSeconds}} seconds."
}
```

The loader applies Zod schema defaults, renders tagged string templates, then validates the final result with Zod.

If the file is missing, `loadConfigOrDefault` parses `{}` so Zod defaults apply.

Config directory precedence is: explicit `folder`, `PI_EXTENSION_CONFIG_DIR`, then Pi's agent directory.

## Templates

Only fields declared with `templatedString(...)` are rendered.

```ts
prompt: templatedString({
  variables: ["defaultTimeoutSeconds", "maxTimeoutSeconds"],
  missing: "throw",
})
```

`renderTemplates` defaults to `true`; set `renderTemplates: false` to opt out.

Template variables must be declared on the field, exist in the loaded config, and resolve to a string, number, or boolean.

## Rendering templates directly

`@richardgill/pi-config/template` renders the same `{{name}}` templates without loading a config file. It has no Node or Pi imports, so it can be bundled anywhere.

```ts
import { checkTemplate, renderTemplate, type TemplateOptions } from "@richardgill/pi-config/template";

const titlePrompt: TemplateOptions = {
  variables: ["maxChars", "messages"],
  fieldPath: "prompt",
};

// At config load: throws on malformed braces or unknown variables.
checkTemplate(config.prompt, titlePrompt);

// Later, with runtime values.
const prompt = renderTemplate(config.prompt, { maxChars: 40, messages: "fix the login page" }, titlePrompt);
```

Values may be strings, numbers, or booleans. A variable that is absent or `undefined` throws, unless `missing: "keep"` leaves its `{{...}}` in place. `fieldPath` prefixes error messages (default `template`). Values are inserted verbatim, so braces inside them are never parsed.

## API

- `loadConfigOrDefault(...)`
- `templatedString(...)`
- `checkTemplate(...)`, `renderTemplate(...)` from `@richardgill/pi-config/template`
