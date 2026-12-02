import { test, expect, describe } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSchema, strictProblems } from "./schema";
import { ConfigError } from "./errors";

const fixtures = join(import.meta.dir, "..", "test", "fixtures");
const temp = async (name: string, text: string) => {
  const path = join(await mkdtemp(join(tmpdir(), "csv-prompt-schema-")), name);
  await Bun.write(path, text);
  return path;
};

describe("a JSON map of columns", () => {
  test("descriptions become required string properties", async () => {
    const schema = await loadSchema(await temp("s.json", '{"title": "The page title", "tagline": "The hero text"}'));
    expect(schema.columns).toEqual(["title", "tagline"]);
    expect(schema.jsonSchema).toEqual({
      type: "object",
      properties: { title: { type: "string", description: "The page title" }, tagline: { type: "string", description: "The hero text" } },
      required: ["title", "tagline"],
      additionalProperties: false,
    });
    expect(schema.validate({ title: "A", tagline: "B" })).toEqual({ value: { title: "A", tagline: "B" } });
    expect(schema.validate({ title: "A" })).toMatchObject({ issues: expect.stringContaining("tagline") });
  });

  test("a property schema sets its own type", async () => {
    const schema = await loadSchema(await temp("s.json", '{"employees": {"type": ["integer", "null"], "description": "Headcount"}}'));
    expect(schema.validate({ employees: 12 })).toEqual({ value: { employees: 12 } });
    expect(schema.validate({ employees: null })).toEqual({ value: { employees: null } });
    expect(schema.validate({ employees: "12" })).toHaveProperty("issues");
  });

  test.each([
    ["an empty map", "{}"],
    ["an array", '["title"]'],
    ["not JSON", "{title}"],
  ])("rejects %s", async (_, text) => {
    expect(loadSchema(await temp("s.json", text))).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("a schema module", () => {
  test("a zod schema works through Standard Schema and Standard JSON Schema", async () => {
    const schema = await loadSchema(join(fixtures, "schema.ts"));
    expect(schema.columns).toEqual(["name", "employees", "hq", "tags"]);
    expect(schema.jsonSchema).not.toHaveProperty("$schema");
    expect(strictProblems(schema.jsonSchema)).toEqual([]);
    const answer = { name: "Acme", employees: null, hq: { city: "Paris", country: "France" }, tags: ["b2b"] };
    expect(schema.validate(answer)).toEqual({ value: answer });
    expect(schema.validate({ ...answer, employees: 1.5 })).toMatchObject({ issues: expect.stringContaining("employees") });
    expect(schema.validate({ ...answer, hq: { city: "Paris" } })).toMatchObject({ issues: expect.stringContaining("hq.country") });
  });

  test("a module without a schema is a usage error", async () => {
    expect(loadSchema(await temp("s.ts", "export const x = 1;"))).rejects.toThrow("must export a schema");
  });

  test("the schema must be an object: its properties are the columns", async () => {
    expect(loadSchema(join(fixtures, "string-schema.ts"))).rejects.toThrow("must be an object with at least one property");
  });
});

test("strict structured output: every property required, nothing else allowed, at every depth", async () => {
  const optional = await loadSchema(join(fixtures, "optional-schema.ts"));
  expect(strictProblems(optional.jsonSchema)).toEqual([
    `"nickname" is optional: make it required and nullable (in zod, .nullable() instead of .optional())`,
  ]);
  expect(
    strictProblems({
      type: "object",
      properties: { hq: { type: "object", properties: { city: { type: "string" } }, required: [] }, list: { type: "array", items: { type: "object", properties: { a: {} }, required: ["a"] } } },
      required: ["hq", "list"],
      additionalProperties: false,
    })
  ).toEqual([
    `"hq.city" is optional: make it required and nullable (in zod, .nullable() instead of .optional())`,
    `"hq" must not allow other properties ("additionalProperties": false)`,
    `"list[]" must not allow other properties ("additionalProperties": false)`,
  ]);
});
