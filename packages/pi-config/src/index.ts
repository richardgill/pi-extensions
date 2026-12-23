import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";
import {
  checkTemplate,
  renderTemplate,
  type TemplateOptions,
  type TemplateValue,
} from "./template";

type LoadConfigOptions<Schema extends z.ZodType> = {
  folder?: string;
  filename: string;
  schema: Schema;
  renderTemplates?: boolean;
};

type TemplateMissingBehavior = "keep" | "throw";

type LoadTimeTemplateOptions = {
  variables: readonly string[];
  missing?: TemplateMissingBehavior;
  runtimeVariables?: never;
  schema?: never;
};

type RuntimeTemplateOptions = {
  runtimeVariables: readonly string[];
  missing?: TemplateMissingBehavior;
  schema?: z.ZodType<string, string>;
  variables?: never;
};

type TemplateFieldOptions = {
  variables: string[];
  missing?: TemplateMissingBehavior;
  runtime: boolean;
};

type TemplateMetadata = {
  piConfigTemplate?: TemplateFieldOptions;
};

type TemplateValues = Readonly<Record<string, TemplateValue | undefined>>;

export type RuntimeTemplate<Variable extends string> = ((
  values: Readonly<Record<Variable, TemplateValue | undefined>>,
) => string) & { template: string };

type RuntimeTemplateSchema<Variable extends string> = z.ZodPipe<
  z.ZodString,
  z.ZodTransform<RuntimeTemplate<Variable>, string>
>;

type TemplatedStringSchema<Options> = Options extends {
  runtimeVariables: readonly (infer Variable extends string)[];
}
  ? RuntimeTemplateSchema<Variable>
  : z.ZodString;

export const loadConfigOrDefault = <Schema extends z.ZodType>({
  folder = getDefaultConfigFolder(),
  filename,
  schema,
  renderTemplates = true,
}: LoadConfigOptions<Schema>): z.infer<Schema> => {
  const filePath = path.resolve(folder, filename);
  const value = fs.existsSync(filePath) ? readConfigValue(filePath) : {};
  return parseConfig(filePath, schema, value, renderTemplates);
};

const getDefaultConfigFolder = (): string => process.env.PI_EXTENSION_CONFIG_DIR ?? getAgentDir();

// `variables` are filled from other config fields on load; `runtimeVariables` make the field a function.
export const templatedString = <
  const Options extends LoadTimeTemplateOptions | RuntimeTemplateOptions,
>(
  options: Options,
): TemplatedStringSchema<Options> => {
  const runtime = Boolean(options.runtimeVariables);
  const variables = [...(options.runtimeVariables ?? options.variables ?? [])];
  const schema = options.runtimeVariables ? runtimeTemplateSchema(options) : z.string();
  const piConfigTemplate: TemplateFieldOptions = { variables, missing: options.missing, runtime };
  return schema.meta({ piConfigTemplate }) as TemplatedStringSchema<Options>;
};

const runtimeTemplateSchema = (options: RuntimeTemplateOptions) => {
  const baseSchema = options.schema ?? z.string();
  const templateOptions: TemplateOptions = {
    variables: options.runtimeVariables,
    missing: options.missing,
  };

  return z.string().transform((text, ctx) => {
    const { template, errors } = parseTemplateText(text, baseSchema, templateOptions);
    // Aborting issues keep checks on enclosing arrays or objects from seeing an unparsed template.
    errors.forEach((message) => ctx.addIssue({ code: "custom", message, continue: false }));
    if (errors.length > 0) return z.NEVER;

    return Object.assign(
      (values: TemplateValues) => renderTemplate(template, values, templateOptions),
      { template },
    );
  });
};

const parseTemplateText = (
  text: string,
  baseSchema: z.ZodType<string, string>,
  options: TemplateOptions,
): { template: string; errors: string[] } => {
  const base = baseSchema.safeParse(text);
  if (!base.success)
    return { template: text, errors: base.error.issues.map((issue) => issue.message) };

  try {
    checkTemplate(base.data, options);
    return { template: base.data, errors: [] };
  } catch (error) {
    return {
      template: base.data,
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
};

const renderSchemaTemplates = <Value>(schema: z.ZodType, value: Value): Value =>
  renderSchemaValue(schema, value, value, "config") as Value;

const applySchemaDefaults = (schema: z.ZodType, value: unknown): unknown => {
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) {
    const defaultValue = value === undefined ? schema.def.defaultValue : value;
    return applySchemaDefaults(schema.def.innerType as z.ZodType, defaultValue);
  }

  const innerSchema = getInnerSchema(schema);
  if (innerSchema) return value === undefined ? value : applySchemaDefaults(innerSchema, value);

  if (!isZodObject(schema) || !isRecord(value)) return value;

  return Object.fromEntries(
    Object.entries(schema.shape).map(([key, fieldSchema]) => [
      key,
      applySchemaDefaults(fieldSchema as z.ZodType, value[key]),
    ]),
  );
};

const readConfigValue = (filePath: string): unknown => {
  const content = readConfigFile(filePath);
  return parseJsoncConfig(filePath, content);
};

const readConfigFile = (filePath: string): string => {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }

  return fs.readFileSync(filePath, "utf8");
};

const parseJsoncConfig = (filePath: string, content: string): unknown => {
  const errors: ParseError[] = [];
  const value = parse(content, errors, { allowTrailingComma: true, disallowComments: false });

  if (errors.length > 0) {
    throw new Error(formatJsoncError(filePath, content, errors[0]!));
  }

  return value;
};

const parseConfig = <Schema extends z.ZodType>(
  filePath: string,
  schema: Schema,
  value: unknown,
  renderTemplates: boolean,
): z.infer<Schema> => {
  const preparedValue = renderTemplates
    ? renderSchemaTemplates(schema, applySchemaDefaults(schema, value))
    : value;
  return validateConfig(filePath, schema, preparedValue);
};

const validateConfig = <Schema extends z.ZodType>(
  filePath: string,
  schema: Schema,
  value: unknown,
): z.infer<Schema> => {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new Error(`Invalid config in ${filePath}:\n${result.error.message}`);
  }

  return result.data;
};

const formatJsoncError = (filePath: string, content: string, error: ParseError): string => {
  const location = getLineAndColumn(content, error.offset);
  const code = printParseErrorCode(error.error);
  return `Invalid JSONC in ${filePath}:${location.line}:${location.column}: ${code}`;
};

const renderSchemaValue = (
  schema: z.ZodType,
  value: unknown,
  rootValue: unknown,
  fieldPath: string,
): unknown => {
  const templateOptions = getTemplateOptions(schema);

  if (templateOptions) {
    if (typeof value !== "string") return value;
    return renderTemplateField(value, rootValue, { ...templateOptions, fieldPath });
  }

  const innerSchema = getInnerSchema(schema);
  if (innerSchema) return renderSchemaValue(innerSchema, value, rootValue, fieldPath);

  if (isZodObject(schema) && isRecord(value))
    return renderObjectSchema(schema, value, rootValue, fieldPath);
  if (isZodRecord(schema) && isRecord(value))
    return renderRecordSchema(schema, value, rootValue, fieldPath);
  if (isZodArray(schema) && Array.isArray(value))
    return renderArraySchema(schema, value, rootValue, fieldPath);
  if (isZodUnion(schema)) return renderUnionSchema(schema, value, rootValue, fieldPath);

  return value;
};

// Runtime templates are only checked here, so the error names the config field.
const renderTemplateField = (
  template: string,
  rootValue: unknown,
  options: TemplateFieldOptions & { fieldPath: string },
): string => {
  if (options.runtime) {
    checkTemplate(template, options);
    return template;
  }

  // Config values are unchecked here; renderTemplate rejects unsupported value types.
  return renderTemplate(template, valuesRecord(rootValue) as TemplateValues, options);
};

const renderObjectSchema = (
  schema: z.ZodObject,
  value: Record<string, unknown>,
  rootValue: unknown,
  fieldPath: string,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).map(([key, fieldValue]) => [
      key,
      renderSchemaValue(
        getObjectFieldSchema(schema, key),
        fieldValue,
        rootValue,
        `${fieldPath}.${key}`,
      ),
    ]),
  );

const renderRecordSchema = (
  schema: z.ZodRecord,
  value: Record<string, unknown>,
  rootValue: unknown,
  fieldPath: string,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(value).map(([key, fieldValue]) => [
      key,
      renderSchemaValue(
        schema.def.valueType as z.ZodType,
        fieldValue,
        rootValue,
        `${fieldPath}.${key}`,
      ),
    ]),
  );

const renderArraySchema = (
  schema: z.ZodArray,
  value: unknown[],
  rootValue: unknown,
  fieldPath: string,
): unknown[] =>
  value.map((item, index) =>
    renderSchemaValue(schema.element as z.ZodType, item, rootValue, `${fieldPath}.${index}`),
  );

const renderUnionSchema = (
  schema: z.ZodUnion,
  value: unknown,
  rootValue: unknown,
  fieldPath: string,
): unknown => {
  const option = findUnionOptionForValue(schema, value);
  return option ? renderSchemaValue(option, value, rootValue, fieldPath) : value;
};

const findUnionOptionForValue = (schema: z.ZodUnion, value: unknown): z.ZodType | undefined => {
  const options = schema.def.options as z.ZodType[];
  return options.find((option) => schemaMatchesValue(option, value));
};

const schemaMatchesValue = (schema: z.ZodType, value: unknown): boolean => {
  const innerSchema = getInnerSchema(schema);
  if (innerSchema) return schemaMatchesValue(innerSchema, value);

  if (schema instanceof z.ZodPipe) return schemaMatchesValue(schema.def.in as z.ZodType, value);
  if (schema instanceof z.ZodString) return typeof value === "string";
  if (schema instanceof z.ZodNumber) return typeof value === "number";
  if (schema instanceof z.ZodBoolean) return typeof value === "boolean";
  if (schema instanceof z.ZodLiteral) return literalValues(schema).includes(value);
  if (isZodObject(schema) || isZodRecord(schema)) return isRecord(value);
  if (isZodArray(schema)) return Array.isArray(value);
  if (isZodUnion(schema)) return Boolean(findUnionOptionForValue(schema, value));

  return schema.safeParse(value).success;
};

const literalValues = (schema: z.ZodLiteral): unknown[] => {
  const def = schema.def as { values?: unknown[] };
  return def.values ?? [];
};

const getObjectFieldSchema = (schema: z.ZodObject, key: string): z.ZodType =>
  (schema.shape[key] as z.ZodType | undefined) ?? z.unknown();

const getTemplateOptions = (schema: z.ZodType): TemplateFieldOptions | undefined => {
  const metadata = schema.meta() as TemplateMetadata | undefined;
  if (metadata?.piConfigTemplate) return metadata.piConfigTemplate;

  const innerSchema = getInnerSchema(schema);
  return innerSchema ? getTemplateOptions(innerSchema) : undefined;
};

const getInnerSchema = (schema: z.ZodType): z.ZodType | undefined => {
  const def = schema.def as { innerType?: z.ZodType };
  return def.innerType;
};

const isZodObject = (schema: z.ZodType): schema is z.ZodObject => schema instanceof z.ZodObject;

const isZodRecord = (schema: z.ZodType): schema is z.ZodRecord => schema instanceof z.ZodRecord;

const isZodArray = (schema: z.ZodType): schema is z.ZodArray => schema instanceof z.ZodArray;

const isZodUnion = (schema: z.ZodType): schema is z.ZodUnion => schema instanceof z.ZodUnion;

const valuesRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

const getLineAndColumn = (content: string, offset: number) => {
  const beforeOffset = content.slice(0, offset);
  const lines = beforeOffset.split("\n");
  const line = lines.length;
  const column = (lines.at(-1)?.length ?? 0) + 1;
  return { line, column };
};
