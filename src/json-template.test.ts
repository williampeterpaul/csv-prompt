import { test, expect } from "bun:test";
import fc from "fast-check";
import { parseJsonTemplate } from "./json-template";

const render = (template: string, values: Record<string, string>) =>
  JSON.parse(parseJsonTemplate(template).render(values));

test("expands placeholders inside string values only", () => {
  const t = parseJsonTemplate('{"q": "{company} pricing", "domain": "{website}", "n": 3, "{company}": true}');
  expect(t.names).toEqual(["company", "website"]);
  expect(JSON.parse(t.render({ company: "Acme", website: "acme.com" }))).toEqual({
    q: "Acme pricing",
    domain: "acme.com",
    n: 3,
    "{company}": true,
  });
});

test("walks nested arrays and objects", () => {
  expect(render('{"a": [{"b": "{x}"}, "{x}-{y}"]}', { x: "1", y: "2" })).toEqual({ a: [{ b: "1" }, "1-2"] });
});

test("doubled braces are literal, so GraphQL queries pass values through variables", () => {
  const template = JSON.stringify({
    query: "query($org: String!) {{ organization(login: $org) {{ name }} }}",
    variables: { org: "{org}" },
  });
  expect(render(template, { org: "stripe" })).toEqual({
    query: "query($org: String!) { organization(login: $org) { name } }",
    variables: { org: "stripe" },
  });
});

test.each([
  ["not JSON", "{name}"],
  ["unclosed placeholder", '{"a": "{name"}'],
  ["unmatched brace", '{"a": "x}"}'],
  ["empty placeholder", '{"a": "{}"}'],
  ["nested brace", '{"a": "{a{b}"}'],
])("rejects %s", (_, template) => {
  expect(() => parseJsonTemplate(template)).toThrow(SyntaxError);
});

test("any value lands in the body intact, with no escaping by hand", () => {
  const whole = parseJsonTemplate('{"v": "{v}"}');
  const inside = parseJsonTemplate('{"v": "[{v}]"}');
  fc.assert(
    fc.property(fc.string(), (v) => {
      expect(JSON.parse(whole.render({ v })).v).toBe(v);
      expect(JSON.parse(inside.render({ v })).v).toBe(`[${v}]`);
    })
  );
});
