/**
 * Output schemas for the llm step: the JSON Schema sent to the model, and a
 * validator for its answers. Two sources:
 * - .json: a map of column names to descriptions (or property schemas), as before.
 * - .ts/.js: a schema exported as `default` (or `schema`) that implements Standard Schema
 *   and Standard JSON Schema, as zod 4 does.
 */
import { extname, resolve } from "node:path";
import { z } from "zod";
import { ConfigError } from "./errors";

export interface OutputSchema {
  /** Top-level properties, in order: the output columns. */
  readonly columns: readonly string[];
  /** JSON Schema of the answer: an object with `columns` as its properties. */
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  /** Check an answer. */
  validate(value: unknown): { readonly value: Record<string, unknown> } | { readonly issues: string };
}

type JsonSchema = Record<string, unknown>;

/** Standard Schema v1, with Standard JSON Schema: https://standardschema.dev */
interface StandardSchema {
  readonly "~standard": {
    validate(value: unknown): StandardResult | Promise<StandardResult>;
    readonly jsonSchema?: { output(options: { target: string }): JsonSchema };
  };
}
type StandardResult =
  | { readonly value: unknown; readonly issues?: undefined }
  | { readonly issues: readonly { readonly message: string; readonly path?: readonly unknown[] }[] };

export async function loadSchema(path: string): Promise<OutputSchema> {
  const file = resolve(path);
  if (!(await Bun.file(file).exists())) throw new ConfigError(`${path} doesn't exist`);
  return extname(file) === ".json" ? fromFieldMap(await readJson(file), path) : fromModule(await import(file), path);
}

async function readJson(file: string): Promise<unknown> {
  try {
    return await Bun.file(file).json();
  } catch (error) {
    throw new ConfigError(`${file} isn't valid JSON: ${(error as Error).message}`);
  }
}

/** `{"column": "description"}` or `{"column": {property schema}}`; properties are strings unless they say otherwise. */
function fromFieldMap(map: unknown, path: string): OutputSchema {
  if (!map || typeof map !== "object" || Array.isArray(map) || Object.keys(map).length === 0) {
    throw new ConfigError(`${path} must map each column to a description or a property schema, like {"tagline": "One line about the company"}`);
  }
  const properties = Object.fromEntries(
    Object.entries(map).map(([column, spec]) => [
      column,
      spec && typeof spec === "object" && !Array.isArray(spec) ? { type: "string", ...spec } : { type: "string", description: String(spec) },
    ])
  );
  const jsonSchema = { type: "object" as const, properties, required: Object.keys(properties), additionalProperties: false };
  let validator: StandardSchema;
  try {
    validator = z.fromJSONSchema(jsonSchema) as unknown as StandardSchema;
  } catch (error) {
    throw new ConfigError(`${path}: ${(error as Error).message}`);
  }
  return make(jsonSchema, validator);
}

function fromModule(module: Record<string, unknown>, path: string): OutputSchema {
  const schema = (module.default ?? module.schema) as Partial<StandardSchema> | undefined;
  const standard = schema?.["~standard"];
  if (!standard || typeof standard.validate !== "function") {
    throw new ConfigError(`${path} must export a schema (zod, or any Standard Schema) as default or as "schema"`);
  }
  if (!standard.jsonSchema) throw new ConfigError(`${path}: the schema library doesn't provide JSON Schema (Standard JSON Schema); zod 4.2+ does`);
  const { $schema: _, ...jsonSchema } = standard.jsonSchema.output({ target: "draft-2020-12" });
  return make(jsonSchema, schema as StandardSchema);
}

function make(jsonSchema: JsonSchema, schema: StandardSchema): OutputSchema {
  const properties = jsonSchema.properties as JsonSchema | undefined;
  if (jsonSchema.type !== "object" || !properties || Object.keys(properties).length === 0) {
    throw new ConfigError("The schema must be an object with at least one property: each property is an output column");
  }
  return {
    columns: Object.keys(properties),
    jsonSchema,
    validate(value) {
      const result = schema["~standard"].validate(value);
      if (result instanceof Promise) return { issues: "the schema validates asynchronously, which isn't supported" };
      if (!result.issues) return { value: result.value as Record<string, unknown> };
      return {
        issues: result.issues
          .map((issue) => (issue.path?.length ? `${issue.path.map((p) => (typeof p === "object" && p && "key" in p ? p.key : p)).join(".")}: ` : "") + issue.message)
          .join("; "),
      };
    },
  };
}

/**
 * The Responses API's strict structured output requires every property of every
 * object to be required (optional values are expressed as nullable) and no other
 * properties. Returns what doesn't comply.
 */
export function strictProblems(schema: unknown, at = ""): string[] {
  if (!isObject(schema)) return [];
  const problems: string[] = [];
  const where = at ? `"${at}"` : "The schema";
  if (isObject(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const [name, child] of Object.entries(schema.properties)) {
      const path = at ? `${at}.${name}` : name;
      if (!required.has(name)) problems.push(`"${path}" is optional: make it required and nullable (in zod, .nullable() instead of .optional())`);
      problems.push(...strictProblems(child, path));
    }
    if (schema.additionalProperties !== false) problems.push(`${where} must not allow other properties ("additionalProperties": false)`);
  }
  if (isObject(schema.items)) problems.push(...strictProblems(schema.items, `${at}[]`));
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    if (Array.isArray(schema[key])) for (const option of schema[key]) problems.push(...strictProblems(option, at));
  }
  for (const key of ["$defs", "definitions"]) {
    if (isObject(schema[key])) for (const [name, def] of Object.entries(schema[key])) problems.push(...strictProblems(def, `#${name}`));
  }
  return problems;
}

const isObject = (value: unknown): value is JsonSchema => typeof value === "object" && value !== null && !Array.isArray(value);
