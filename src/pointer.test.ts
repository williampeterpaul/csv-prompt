import { test, expect } from "bun:test";
import { parsePointer, resolvePointer } from "./pointer";

const resolve = (doc: unknown, pointer: string) => resolvePointer(doc, parsePointer(pointer));

// RFC 6901 §5
const doc = {
  foo: ["bar", "baz"],
  "": 0,
  "a/b": 1,
  "c%d": 2,
  "e^f": 3,
  "g|h": 4,
  "i\\j": 5,
  'k"l': 6,
  " ": 7,
  "m~n": 8,
};

test.each([
  ["", doc],
  ["/foo", ["bar", "baz"]],
  ["/foo/0", "bar"],
  ["/", 0],
  ["/a~1b", 1],
  ["/c%d", 2],
  ["/e^f", 3],
  ["/g|h", 4],
  ["/i\\j", 5],
  ['/k"l', 6],
  ["/ ", 7],
  ["/m~0n", 8],
] as const)("RFC 6901 §5: %p", (pointer, expected) => {
  expect(resolve(doc, pointer)).toEqual(expected);
});

test("decodes ~01 as ~1, not /", () => {
  expect(parsePointer("/~01")).toEqual(["~1"]);
});

test.each(["/foo/2", "/foo/01", "/foo/-", "/missing", "/missing/deeper", "/foo/0/x", "/constructor", "/toString"])(
  "%p doesn't resolve",
  (pointer) => {
    expect(resolve(doc, pointer)).toBeUndefined();
  }
);

test("null is a value, not a miss", () => {
  expect(resolve({ a: null }, "/a")).toBeNull();
});

test.each(["foo", "/a~2b", "/a~"])("rejects malformed pointer %p", (pointer) => {
  expect(() => parsePointer(pointer)).toThrow(SyntaxError);
});
