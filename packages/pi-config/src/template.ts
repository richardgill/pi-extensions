// Pure template rendering: no fs, node or Pi imports, so it can be bundled anywhere.

export type TemplateOptions = {
  variables: readonly string[];
  missing?: "keep" | "throw";
  fieldPath?: string;
};

export type TemplateValue = string | number | boolean;

const TEMPLATE_VARIABLE_PATTERN = /{{\s*([^{}]*?)\s*}}/g;

export const checkTemplate = (template: string, options: TemplateOptions): void => {
  assertTemplateIsWellFormed(template, getFieldPath(options));

  for (const variable of templateVariables(template)) {
    assertTemplateVariableIsAllowed(variable, options);
  }
};

// Every {{variable}} use in order, repeats included; assumes a well-formed template.
export const templateVariables = (template: string): string[] =>
  [...template.matchAll(TEMPLATE_VARIABLE_PATTERN)].map(([, variable]) => variable!.trim());

export const renderTemplate = (
  template: string,
  values: Readonly<Record<string, TemplateValue | undefined>>,
  options: TemplateOptions,
): string => {
  checkTemplate(template, options);
  return template.replace(TEMPLATE_VARIABLE_PATTERN, (match, variable: string) =>
    renderTemplateVariable(match, variable.trim(), values, options),
  );
};

const renderTemplateVariable = (
  match: string,
  variable: string,
  values: Readonly<Record<string, TemplateValue | undefined>>,
  options: TemplateOptions,
): string => {
  if (!Object.hasOwn(values, variable) || values[variable] === undefined) {
    return handleMissingTemplateVariable(match, variable, options);
  }

  return stringifyTemplateValue(variable, values[variable], getFieldPath(options));
};

const assertTemplateIsWellFormed = (template: string, fieldPath: string): void => {
  let index = 0;

  for (;;) {
    const openIndex = template.indexOf("{{", index);
    const closeIndex = template.indexOf("}}", index);

    if (closeIndex !== -1 && (openIndex === -1 || closeIndex < openIndex)) {
      throw new Error(`${fieldPath} has unopened template close "}}"`);
    }

    if (openIndex === -1) return;

    const endIndex = template.indexOf("}}", openIndex + 2);
    if (endIndex === -1) throw new Error(`${fieldPath} has unclosed template open "{{"`);

    assertTemplateBody(template.slice(openIndex + 2, endIndex), fieldPath);
    index = endIndex + 2;
  }
};

const assertTemplateBody = (body: string, fieldPath: string): void => {
  if (!body.trim()) throw new Error(`${fieldPath} has an empty template variable`);
  if (/[{}]/.test(body)) throw new Error(`${fieldPath} has a malformed template variable`);
};

const assertTemplateVariableIsAllowed = (variable: string, options: TemplateOptions): void => {
  if (options.variables.includes(variable)) return;

  throw new Error(
    `${getFieldPath(options)} uses unknown template variable "${variable}". Allowed: ${options.variables.join(", ")}`,
  );
};

const handleMissingTemplateVariable = (
  match: string,
  variable: string,
  options: TemplateOptions,
): string => {
  if ((options.missing ?? "throw") === "keep") return match;

  throw new Error(`${getFieldPath(options)} uses missing template variable "${variable}"`);
};

// Values are typed, but callers may still pass config values of any type at runtime.
const stringifyTemplateValue = (variable: string, value: unknown, fieldPath: string): string => {
  if (["string", "number", "boolean"].includes(typeof value)) return String(value);

  throw new Error(`${fieldPath} uses unsupported template value "${variable}"`);
};

const getFieldPath = (options: TemplateOptions): string => options.fieldPath ?? "template";
