import { test, expect } from "bun:test";
import fc from "fast-check";
import { canonicalize, fingerprint } from "./fingerprint";

// The RFC samples are JSON text with \u escapes, written as ${U}XXXX so the source stays
// ASCII and every tool along the way leaves the escapes alone.
const U = "\\u";

// RFC 8785 §3.2.4
test("RFC 8785 sample: numbers, strings and literals", () => {
  const input = String.raw`{
    "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
    "string": "${U}20ac$${U}000F${U}000aA'${U}0042${U}0022${U}005c\\\"\/",
    "literals": [null, true, false]
  }`;
  const expected =
    String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"` +
    "\u{20ac}" +
    String.raw`$${U}000f\nA'B\"\\\\\"/"}`;
  expect(canonicalize(JSON.parse(input))).toBe(expected);
});

// RFC 8785 §3.2.3
test("RFC 8785 sample: keys sorted by UTF-16 code units", () => {
  const input = String.raw`{
    "${U}20ac": "Euro Sign",
    "\r": "Carriage Return",
    "${U}fb33": "Hebrew Letter Dalet With Dagesh",
    "1": "One",
    "${U}d83d${U}de00": "Emoji: Grinning Face",
    "${U}0080": "Control",
    "${U}00f6": "Latin Small Letter O With Diaeresis"
  }`;
  // Read the order off the text: a parsed object would list the integer-like key "1" first.
  const out = canonicalize(JSON.parse(input));
  const order = [
    "Carriage Return",
    "One",
    "Control",
    "Latin Small Letter O With Diaeresis",
    "Euro Sign",
    "Emoji: Grinning Face",
    "Hebrew Letter Dalet With Dagesh",
  ].map((name) => out.indexOf(name));
  expect(order.every((i) => i > 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

const reverseKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(reverseKeys)
    : v !== null && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverseKeys(x)]))
      : v;

test("canonical form ignores key order and is stable under re-parsing", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (v) => {
      const c = canonicalize(v);
      expect(canonicalize(reverseKeys(v))).toBe(c);
      expect(canonicalize(JSON.parse(c))).toBe(c);
    })
  );
});

test("rejects values JSON can't represent", () => {
  expect(() => canonicalize({ n: Number.NaN })).toThrow(TypeError);
  expect(() => canonicalize({ n: Infinity })).toThrow(TypeError);
});

const req = { method: "POST", url: "https://api.example.com/v1/x", headers: {}, body: '{"a":1,"b":[1,2]}' };

test("a request's identity ignores headers, method case, URL spelling and JSON key order", () => {
  const { key } = fingerprint(req);
  expect(fingerprint({ ...req, headers: { authorization: "Bearer secret" } }).key).toBe(key);
  expect(fingerprint({ ...req, method: "post" }).key).toBe(key);
  expect(fingerprint({ ...req, url: "HTTPS://API.Example.com:443/v1/x" }).key).toBe(key);
  expect(fingerprint({ ...req, body: '{ "b": [1, 2], "a": 1 }' }).key).toBe(key);
});

test("a request's identity changes with what it asks for", () => {
  const { key } = fingerprint(req);
  expect(fingerprint({ ...req, body: '{"a":2,"b":[1,2]}' }).key).not.toBe(key);
  expect(fingerprint({ ...req, url: "https://api.example.com/v1/y" }).key).not.toBe(key);
  expect(fingerprint({ ...req, method: "PUT" }).key).not.toBe(key);
  expect(fingerprint({ ...req, body: undefined }).key).not.toBe(key);
  expect(fingerprint({ ...req, body: JSON.stringify(req.body) }).key).not.toBe(key);
});

test("the stored identity never contains headers", () => {
  const { identity } = fingerprint({ ...req, headers: { authorization: "Bearer secret" } });
  expect(identity).not.toContain("secret");
});
