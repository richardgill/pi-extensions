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

## Runtime templates

Some values only exist at runtime, such as a session's messages. Declare them as `runtimeVariables`: the field is checked on load and parsed into a function you call with those values.

```ts
const schema = z.object({
  maxChars: z.number().default(40),
  prompt: templatedString({
    runtimeVariables: ["maxChars", "messages"],
    schema: z.string().trim().min(1), // optional checks on the template text
  }).prefault("Title in at most {{maxChars}} chars:\n{{messages}}"),
});

const config = loadConfigOrDefault({ filename: "session-titles.jsonc", schema }); // reads the file once

config.prompt({ maxChars: config.maxChars, messages: "fix the login page" }); // keys are typed
config.prompt.template; // "Title in at most {{maxChars}} chars:\n{{messages}}"
```

A field takes either `variables` (filled from config fields on load) or `runtimeVariables`, not both: pass config values when calling. Use `.prefault(...)` for a default: it is template text, while `.default(...)` would expect the parsed function.

## Rendering templates directly

`@richardgill/pi-config/template` checks and renders the same `{{name}}` templates without Zod or a config file. It has no Node or Pi imports, so it can be bundled anywhere.

```ts
import {
  checkTemplate,
  renderTemplate,
  templateVariables,
  type TemplateOptions,
} from "@richardgill/pi-config/template";

const template = "Title in at most {{maxChars}} chars:\n{{ messages }}";
const options: TemplateOptions = { variables: ["maxChars", "messages"], fieldPath: "prompt" };

checkTemplate(template, options); // throws on malformed braces or unknown variables
renderTemplate(template, { maxChars: 40, messages: "fix the login page" }, options);
templateVariables(template); // ["maxChars", "messages"]
```

Values may be strings, numbers, or booleans. A variable that is absent or `undefined` throws, unless `missing: "keep"` leaves its `{{...}}` in place. `fieldPath` prefixes error messages (default `template`). Values are inserted verbatim, so braces inside them are never parsed.

## API

- `loadConfigOrDefault(...)`
- `templatedString(...)`, `RuntimeTemplate<Variable>`
- `checkTemplate(...)`, `renderTemplate(...)`, `templateVariables(...)` from `@richardgill/pi-config/template`
