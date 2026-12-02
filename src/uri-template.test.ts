import { test, expect, describe } from "bun:test";
import fc from "fast-check";
import { parseUriTemplate } from "./uri-template";

// The RFC 6570 conformance suite from github.com/uri-templates/uritemplate-test (Apache-2.0),
// vendored in test/fixtures/uritemplate-test. Expected `false` means the template must be rejected.
type Suite = Record<string, { variables: Record<string, unknown>; testcases: [string, string | string[] | false][] }>;
const fixtures = `${import.meta.dir}/../test/fixtures/uritemplate-test`;

for (const file of ["spec-examples", "extended-tests", "negative-tests"]) {
  const suite: Suite = await Bun.file(`${fixtures}/${file}.json`).json();
  describe(file, () => {
    for (const [group, { variables, testcases }] of Object.entries(suite)) {
      test.each(testcases)(`${group}: %s`, (template, expected) => {
        if (expected === false) {
          expect(() => parseUriTemplate(template).expand(variables)).toThrow();
        } else {
          const result = parseUriTemplate(template).expand(variables);
          expect(Array.isArray(expected) ? expected : [expected]).toContain(result);
        }
      });
    }
  });
}

test("lists variables in order of first use", () => {
  expect(parseUriTemplate("/{a}{+b}{?c,d*}{&e:3}{a}").variables).toEqual(["a", "b", "c", "d", "e"]);
});

test("percent-encoded names reach columns with other characters", () => {
  const t = parseUriTemplate("/search{?Company%20Name}");
  expect(t.variables).toEqual(["Company%20Name"]);
  expect(t.expand({ "Company%20Name": "Acme & Co" })).toBe("/search?Company%20Name=Acme%20%26%20Co");
});

test("simple expansion leaves only unreserved characters, and decodes back to the value", () => {
  const t = parseUriTemplate("{x}");
  fc.assert(
    fc.property(fc.string({ unit: "grapheme" }), (x) => {
      const out = t.expand({ x });
      expect(out).toMatch(/^(?:[A-Za-z0-9\-._~]|%[0-9A-F]{2})*$/);
      expect(decodeURIComponent(out)).toBe(x);
    })
  );
});
