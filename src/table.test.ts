import { test, expect } from "bun:test";
import fc from "fast-check";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as oracle } from "csv-parse/sync";
import { parseTable, formatTable, readTable, type Table } from "./table";
import { ConfigError } from "./errors";

// Fields built from the characters that make CSV hard.
const field = fc.string({ unit: fc.constantFrom("a", "Z", "1", " ", ",", '"', "\n", "\r", "é", "😀", "=") });
const table: fc.Arbitrary<Table> = fc
  .uniqueArray(field, { minLength: 1, maxLength: 4 })
  // A lone header with an empty name is indistinguishable from a blank line.
  .filter((headers) => !(headers.length === 1 && headers[0] === ""))
  .chain((headers) =>
    fc.record({
      headers: fc.constant(headers),
      rows: fc
        .array(fc.array(field, { minLength: headers.length, maxLength: headers.length }), { maxLength: 6 })
        .map((records) => records.map((fields) => Object.fromEntries(headers.map((h, i) => [h, fields[i]!])))),
      bom: fc.boolean(),
    })
  );

test("our writer's output reads back identically, by us and by an independent parser (csv-parse)", () => {
  fc.assert(
    fc.property(table, (t) => {
      const csv = formatTable(t);
      expect(parseTable(csv)).toEqual(t);
      const records: string[][] = oracle(csv, { bom: true, skip_empty_lines: true, relax_column_count: false });
      expect(records).toEqual([[...t.headers], ...t.rows.map((r) => t.headers.map((h) => r[h] ?? ""))]);
    }),
    { numRuns: 500 }
  );
});

test("the delimiter is never guessed: semicolons in a one-column file stay data", () => {
  expect(parseTable("notes\na; b; c\nd; e\n").rows).toEqual([{ notes: "a; b; c" }, { notes: "d; e" }]);
});

test("a blank line is an empty value in a one-column table and skipped in others", () => {
  expect(parseTable("a\r\nx\r\n\r\ny\r\n").rows).toEqual([{ a: "x" }, { a: "" }, { a: "y" }]);
  expect(parseTable("a,b\r\n1,2\r\n\r\n3,4\r\n\r\n").rows).toEqual([
    { a: "1", b: "2" },
    { a: "3", b: "4" },
  ]);
});

test("a final line break doesn't add a record, and leading blank lines aren't the header", () => {
  expect(parseTable("a\r\nx").rows).toEqual([{ a: "x" }]);
  expect(parseTable("a\r\nx\r\n").rows).toEqual([{ a: "x" }]);
  expect(parseTable("\n\na,b\n1,2\n").headers).toEqual(["a", "b"]);
});

test("keeps a UTF-8 byte order mark out of the first column name, and writes it back", () => {
  const t = parseTable("\u{feff}company,web\r\nA,b\r\n");
  expect(t.headers).toEqual(["company", "web"]);
  expect(t.bom).toBe(true);
  expect(formatTable(t)).toBe("\u{feff}company,web\r\nA,b\r\n");
  expect(formatTable({ ...t, bom: false })).toBe("company,web\r\nA,b\r\n");
});

test("pads short rows", () => {
  expect(parseTable("a,b,c\n1\n").rows).toEqual([{ a: "1", b: "", c: "" }]);
});

test.each([
  ["duplicate column names", "a,b,a\n1,2,3\n", 'more than one column named "a"'],
  ["records longer than the header", "a,b\n1,2,3\n", "record 2 has 3 fields"],
  ["an unterminated quote", 'a,b\n"1,2\n', "input: Quoted field unterminated"],
  ["an empty file", "", "no header row"],
  ["only blank lines", "\r\n\r\n", "no header row"],
])("rejects %s", (_, csv, message) => {
  expect(() => parseTable(csv)).toThrow(ConfigError);
  expect(() => parseTable(csv)).toThrow(message);
});

test("rejects bytes that aren't UTF-8 instead of replacing them", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "csv-prompt-")), "latin1.csv");
  await Bun.write(path, new Uint8Array([0x61, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a])); // "a\ncafé\n" in Latin-1
  expect(readTable(path)).rejects.toThrow("isn't UTF-8 text");
});
