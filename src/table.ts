import Papa from "papaparse";
import { rename } from "node:fs/promises";
import type { Row } from "./step";
import { ConfigError } from "./errors";

export interface Table {
  readonly headers: readonly string[];
  readonly rows: readonly Row[];
  /** The input started with a UTF-8 byte order mark. Kept on output: Excel needs it to read UTF-8. */
  readonly bom: boolean;
}

/** Read a CSV file, or stdin for "-". The bytes must be UTF-8. */
export async function readTable(path: string): Promise<Table> {
  const source = path === "-" ? "stdin" : path;
  const bytes = path === "-" ? await Bun.stdin.bytes() : await Bun.file(path).bytes();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigError(`${source} isn't UTF-8 text; save it as "CSV UTF-8"`);
  }
  return parseTable(text, source);
}

/**
 * Parse RFC 4180 CSV: comma-delimited (never guessed), header row first.
 * Columns are addressed by name, so header names must be unique; a record with
 * more fields than the header is an error rather than silently truncated.
 */
export function parseTable(text: string, source = "input"): Table {
  const bom = text.startsWith("\u{feff}");
  const { data, errors } = Papa.parse<string[]>(bom ? text.slice(1) : text, { delimiter: ",", skipEmptyLines: false });
  const [error] = errors;
  if (error) {
    const where = error.row === undefined ? "" : ` (record ${error.row + 1})`;
    throw new ConfigError(`${source}: ${error.message}${where}`);
  }

  // A final line break ends the last record rather than starting an empty one.
  const records = /[\r\n]$/.test(text) ? data.slice(0, -1) : data;
  const start = records.findIndex((fields) => !isBlank(fields));
  const headers = records[start];
  if (!headers) throw new ConfigError(`${source} has no header row`);
  const seen = new Set<string>();
  for (const h of headers) {
    if (seen.has(h)) throw new ConfigError(`${source} has more than one column named "${h}"`);
    seen.add(h);
  }

  const rows: Row[] = [];
  for (let i = start + 1; i < records.length; i++) {
    const fields = records[i]!;
    // A blank line is one empty field: a value in a one-column table, a stray line in any other.
    if (isBlank(fields) && headers.length > 1) continue;
    if (fields.length > headers.length) {
      throw new ConfigError(`${source}: record ${i + 1} has ${fields.length} fields, but the header has ${headers.length}`);
    }
    rows.push(Object.fromEntries(headers.map((h, j) => [h, fields[j] ?? ""])));
  }
  return { headers, rows, bom };
}

const isBlank = (fields: readonly string[]) => fields.length === 1 && fields[0] === "";

/** RFC 4180 text for a table, CRLF line endings. */
export function formatTable({ headers, rows, bom }: Table): string {
  // The header goes in as the first record: given `fields` and no data, Papa writes a phantom empty record.
  const csv = Papa.unparse([[...headers], ...rows.map((r) => headers.map((h) => r[h] ?? ""))], {
    // In a one-column table an unquoted empty value is a blank line, which most readers skip.
    quotes: headers.length === 1 ? (value: unknown) => value === "" : false,
    newline: "\r\n",
  });
  return `${bom ? "\u{feff}" : ""}${csv}\r\n`;
}

/**
 * Write a CSV to a file, or stdout for "-". Files are replaced atomically
 * (write a temporary file, then rename), so readers never see half a file.
 */
export async function writeTable(path: string, table: Table): Promise<void> {
  const csv = formatTable(table);
  if (path === "-") {
    await Bun.write(Bun.stdout, csv);
    return;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  await Bun.write(tmp, csv);
  await rename(tmp, path);
}
